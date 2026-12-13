/**
 * Pacing of stepped jobs: how many steps run at once adapts to the AI provider (more after clean runs, fewer and a
 * pause when it throttles), and the estimate before a job starts is worked out from recorded step times.
 */
import { test, before, after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { db, architectJobsTable, architectJobStepsTable } from "@workspace/db";
import "../src/lib/jobs/handlers";
import { setAiStub } from "../src/lib/ai";
import { startConversion } from "../src/lib/conversion";
import { waitForJob, forgetActiveJobs, jobSteps, estimateSteps } from "../src/lib/jobs/engine";
import { AdaptiveLimiter, calibrate, clearRateCache, isThrottled, resetAiLimiter, retryAfterMs, scheduleSeconds, stepSeconds } from "../src/lib/jobs/pace";
import { resetDb, closeDb } from "./fixtures";
import { generateLargeModel, seedLargeLogical, ensureTarget, physicalRow, conversionReply, conversionNames } from "./large-model";

before(resetDb);
afterEach(() => {
  setAiStub(null);
  resetAiLimiter();
  clearRateCache();
});
after(async () => {
  await forgetActiveJobs();
  await closeDb();
});

const throttle = (ms?: number) =>
  Object.assign(new Error("Too Many Requests: rate limit reached"), { statusCode: 429, responseHeaders: ms === undefined ? {} : { "retry-after-ms": String(ms) } });

describe("recognising throttling", () => {
  test("429, 529, overloaded and wrapped retry errors count; other errors do not", () => {
    assert.ok(isThrottled(throttle()));
    assert.ok(isThrottled({ statusCode: 529, message: "x" }));
    assert.ok(isThrottled({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
    assert.ok(isThrottled(Object.assign(new Error("Failed after 3 attempts"), { lastError: throttle(), errors: [throttle()] })));
    assert.ok(!isThrottled(Object.assign(new Error("Unauthorized"), { statusCode: 401 })));
    assert.ok(!isThrottled(new Error("socket hang up")));
    assert.equal(retryAfterMs(throttle(1500)), 1500);
    assert.equal(retryAfterMs({ responseHeaders: { "retry-after": "3" } }), 3000);
    assert.equal(retryAfterMs(new Error("x")), null);
  });
});

describe("the shared limit", () => {
  test("grows by one after a run of clean steps, halves when throttled, and never goes below one", async () => {
    const l = new AdaptiveLimiter({ initial: 4, max: 6, backoffMs: 1, maxBackoffMs: 5 });
    for (let i = 0; i < 4; i++) {
      await l.acquire();
      l.release("ok");
    }
    assert.equal(l.limit, 5);
    for (let i = 0; i < 20; i++) {
      await l.acquire();
      l.release("ok");
    }
    assert.equal(l.limit, 6, "capped at the maximum");
    await l.acquire();
    l.release("throttled", throttle());
    assert.equal(l.limit, 3);
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 10));
      await l.acquire();
      l.release("throttled", throttle());
    }
    assert.equal(l.limit, 1);
  });

  test("a throttle pauses new steps for the provider's Retry-After", async () => {
    const l = new AdaptiveLimiter({ initial: 2, max: 2, backoffMs: 1, maxBackoffMs: 5 });
    await l.acquire();
    l.release("throttled", throttle(150));
    const t = Date.now();
    await l.acquire();
    assert.ok(Date.now() - t >= 120, `waited ${Date.now() - t} ms`);
    l.release("ok");
  });

  test("waiting for a slot stops when the job is stopped", async () => {
    const l = new AdaptiveLimiter({ initial: 1, max: 1, backoffMs: 1, maxBackoffMs: 5 });
    await l.acquire();
    const ctl = new AbortController();
    const waiting = l.acquire(ctl.signal);
    ctl.abort(new Error("stopped"));
    await assert.rejects(waiting, /stopped/);
  });
});

describe("the estimate", () => {
  test("fits overhead and rate on recorded steps, and falls back to defaults without history", () => {
    const samples = [1000, 2000, 4000, 8000].map((w) => ({ weight: w, seconds: 10 + w / 50 }));
    const r = calibrate(samples);
    assert.ok(Math.abs(r.overhead - 10) < 0.01 && Math.abs(r.perWeight - 1 / 50) < 1e-6);
    const none = calibrate([]);
    assert.equal(none.samples, 0);
    assert.ok(stepSeconds(none, 11_000) > 60);
  });

  test("lays steps out the way the engine runs them: the first alone, then side by side", () => {
    assert.equal(scheduleSeconds([60, 100, 100, 100, 100], 2, true), 260);
    assert.equal(scheduleSeconds([60, 100, 100, 100, 100], 4, true), 160);
    assert.equal(scheduleSeconds([60, 100, 100], 4, false), 100);
  });

  test("the estimate before a job starts uses recorded step times of that kind of job", async () => {
    const [job] = await db.insert(architectJobsTable).values({ kind: "conversion", status: "done", modelId: null, diagramId: null }).returning();
    const t0 = Date.now() - 3_600_000;
    await db.insert(architectJobStepsTable).values(
      Array.from({ length: 60 }, (_, i) => {
        const weight = 5000 + (i % 6) * 2000;
        const secs = 20 + weight / 100;
        return { jobId: job!.id, ordinal: i, label: `s${i}`, fingerprint: `pace-${i}`, weight, status: "done", startedAt: new Date(t0), endedAt: new Date(t0 + secs * 1000) };
      }),
    );
    clearRateCache();
    resetAiLimiter({ initial: 4, max: 16 });
    // 13 steps of weight 10,000 (120 s each): 120 alone, then 12 on 4 at once = 3 x 120, plus finishing
    const est = await estimateSteps("conversion", Array.from({ length: 13 }, () => ({ weight: 10_000 })), 16);
    assert.equal(est.steps, 13);
    assert.ok(Math.abs(est.seconds - (120 + 360 + 5)) <= 2, `estimate ${est.seconds} s`);
  });
});

describe("a conversion the AI provider throttles", () => {
  test("backs off, runs fewer steps at once, and still finishes every step", { timeout: 300_000 }, async () => {
    const spec = generateLargeModel(300, 21);
    const seeded = await seedLargeLogical(spec);
    const target = await ensureTarget();
    const d = await physicalRow(seeded.modelId, seeded.logicalId);
    const limiter = resetAiLimiter({ initial: 6, max: 8, backoffMs: 20, maxBackoffMs: 100 });
    let inFlight = 0;
    let peak = 0;
    let calls = 0;
    let throttled = 0;
    setAiStub(async (req) => {
      calls++;
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 300));
        // the provider throttles while more than 2 requests are in flight
        if (conversionNames(req.prompt).length && inFlight > 2) {
          throttled++;
          throw throttle(25);
        }
        return { text: conversionReply(req.prompt) };
      } finally {
        inFlight--;
      }
    });
    const job = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: seeded.logicalId, target }))!;
    const steps0 = await jobSteps(job.id);
    assert.ok(steps0.length >= 8, `${steps0.length} steps`);
    assert.ok(JSON.stringify(steps0[0]!.input).split(",").length <= 12, "the first step (which runs alone) is small");
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    assert.equal(done.coverage?.covered, 300);
    const steps = await jobSteps(job.id);
    assert.ok(steps.every((s) => s.status === "done"), "no step failed");
    assert.ok(throttled > 0 && limiter.throttles > 0, "the provider throttled some steps");
    assert.ok(limiter.lowest <= 2, `limit came down to ${limiter.lowest}`);
    assert.ok(peak > 1, "steps ran side by side");
    assert.ok(calls > steps.length, "throttled steps were tried again");
  });

  test("without throttling, more steps run at once than the old fixed four", { timeout: 300_000 }, async () => {
    const spec = generateLargeModel(400, 21);
    const seeded = await seedLargeLogical(spec);
    const target = await ensureTarget();
    const d = await physicalRow(seeded.modelId, seeded.logicalId);
    const limiter = resetAiLimiter({ initial: 6, max: 10 });
    let inFlight = 0;
    let peak = 0;
    setAiStub(async (req) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 400));
      inFlight--;
      return { text: conversionReply(req.prompt) };
    });
    const job = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: seeded.logicalId, target }))!;
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    assert.ok(limiter.peak >= 6 && peak >= 5, `peak ${limiter.peak} steps and ${peak} AI requests at once`);
  });
});
