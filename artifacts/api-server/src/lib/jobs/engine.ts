/**
 * Durable, step-based architect jobs. A job is split into steps sized to the AI model's limits; each step's result is
 * saved when it finishes, so a job resumes from the last finished step after the user stops it or the server restarts.
 * A finished step whose dependency fingerprint matches an earlier finished step of the same kind of job is not redone:
 * its earlier result is reused.
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import {
  db,
  architectJobsTable,
  architectJobStepsTable,
  type ArchitectJobRow,
  type ArchitectJobStepRow,
  type JobCoverage,
} from "@workspace/db";
import { describeAiError } from "../ai";
import { logger } from "../logger";
import { aiLimiter, calibrate, expectedConcurrency, FINISH_SECONDS, isThrottled, recordedRate, scheduleSeconds, stepSeconds } from "./pace";

export type JobKind = "conversion" | "push" | "update" | "design" | "revision" | "proposal";

export type StepPlan = {
  label: string;
  input: Record<string, unknown>;
  /** Everything the step depends on; equal fingerprints mean equal work. */
  fingerprint: string;
  /** Rough output tokens the step produces, for the time estimate. */
  weight: number;
};

export type StepContext = {
  job: ArchitectJobRow;
  step: ArchitectJobStepRow;
  signal: AbortSignal;
  /** Record a short progress note on the job ("Drafting the customer tables"). */
  note: (message: string) => Promise<void>;
};

export type FinishOutcome = { coverage?: JobCoverage | null; result?: Record<string, unknown> | null; message?: string | null };

export type JobHandler = {
  /** Do the step's AI work. The result is saved before it is applied. Never writes to the model. */
  run(ctx: StepContext): Promise<Record<string, unknown>>;
  /** Write a finished step's result into the model. Must be safe to repeat (a crash may come between run and apply). */
  apply?(job: ArchitectJobRow, step: ArchitectJobStepRow, result: Record<string, unknown>): Promise<void>;
  /** Pull the finished work together (also after a stop, so what is done is kept). */
  finish(job: ArchitectJobRow, steps: ArchitectJobStepRow[], how: { stopped: boolean }): Promise<FinishOutcome>;
  /** Called when the job ends (done, stopped or failed), e.g. to clear a "busy" status on the diagram. */
  ended?(job: ArchitectJobRow, status: "done" | "stopped" | "failed", message: string | null): Promise<void>;
  /**
   * At most how many of this job's steps may run at once after the first one (the first runs alone so later steps
   * follow its choices). The shared limit in pace.ts decides how many actually run, by how the provider responds.
   */
  concurrency?: number;
};

const handlers = new Map<string, JobHandler>();
export function registerJobHandler(kind: JobKind, h: JobHandler) {
  handlers.set(kind, h);
}

/** Jobs running in this process, so a stop can abort the AI request in flight. */
const active = new Map<number, { ctl: AbortController; done: Promise<void> }>();

export class JobStopped extends Error {
  constructor() {
    super("stopped");
  }
}

export function fingerprint(...parts: unknown[]): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(typeof p === "string" ? p : JSON.stringify(p ?? null)).update("\u0001");
  return h.digest("hex").slice(0, 40);
}

/**
 * The time a job's steps are expected to take, from recorded step times of this kind of job (see pace.ts), with the
 * first step alone and the rest side by side up to the current shared limit.
 */
export async function estimateSteps(kind: JobKind, steps: { weight: number }[], jobCap = 1, firstAlone = true): Promise<{ steps: number; seconds: number }> {
  if (!steps.length) return { steps: 0, seconds: 0 };
  const rate = await recordedRate(kind);
  const secs = scheduleSeconds(steps.map((s) => stepSeconds(rate, s.weight)), expectedConcurrency(jobCap), firstAlone);
  return { steps: steps.length, seconds: Math.round(secs + FINISH_SECONDS) };
}

/**
 * Create a job and its steps. Steps whose fingerprint matches a finished step of an earlier job of the same kind on
 * the same diagram (or model) reuse that result instead of asking the AI again.
 */
export async function createJob(opts: {
  kind: JobKind;
  modelId: number | null;
  diagramId: number | null;
  input?: Record<string, unknown>;
  state?: Record<string, unknown>;
  steps: StepPlan[];
  /** Reuse finished steps from earlier jobs of this kind with these diagram ids (default: the job's own diagram). */
  reuseFrom?: { diagramIds?: number[]; modelId?: number | null };
}): Promise<ArchitectJobRow> {
  const h = handlers.get(opts.kind);
  const fps = opts.steps.map((s) => s.fingerprint);
  const reuse = new Map<string, Record<string, unknown>>();
  if (fps.length) {
    const diagramIds = opts.reuseFrom?.diagramIds ?? (opts.diagramId ? [opts.diagramId] : []);
    const scope = diagramIds.length
      ? inArray(architectJobsTable.diagramId, diagramIds)
      : opts.reuseFrom?.modelId ?? opts.modelId
        ? eq(architectJobsTable.modelId, (opts.reuseFrom?.modelId ?? opts.modelId)!)
        : null;
    if (scope) {
      const prior = await db
        .select({ fingerprint: architectJobStepsTable.fingerprint, result: architectJobStepsTable.result })
        .from(architectJobStepsTable)
        .innerJoin(architectJobsTable, eq(architectJobsTable.id, architectJobStepsTable.jobId))
        .where(and(eq(architectJobsTable.kind, opts.kind), scope, inArray(architectJobStepsTable.status, ["done", "reused"]), inArray(architectJobStepsTable.fingerprint, fps)))
        .orderBy(desc(architectJobStepsTable.id));
      for (const p of prior) if (p.result && !reuse.has(p.fingerprint)) reuse.set(p.fingerprint, p.result);
    }
  }
  const fresh = opts.steps.filter((s) => !reuse.has(s.fingerprint));
  const estimate = await estimateSteps(opts.kind, fresh, h?.concurrency ?? 1, fresh.length === opts.steps.length);
  const [job] = await db
    .insert(architectJobsTable)
    .values({ kind: opts.kind, modelId: opts.modelId, diagramId: opts.diagramId, input: opts.input ?? {}, state: opts.state ?? {}, estimate, status: "running", message: "Starting" })
    .returning();
  if (opts.steps.length) {
    await db.insert(architectJobStepsTable).values(
      opts.steps.map((s, i) => {
        const r = reuse.get(s.fingerprint);
        return { jobId: job!.id, ordinal: i, label: s.label, input: s.input, fingerprint: s.fingerprint, weight: s.weight, status: r ? "reused" : "pending", result: r ?? null };
      }),
    );
  }
  return job!;
}

export async function getJob(id: number): Promise<ArchitectJobRow | null> {
  const [j] = await db.select().from(architectJobsTable).where(eq(architectJobsTable.id, id));
  return j ?? null;
}

export async function jobSteps(id: number): Promise<ArchitectJobStepRow[]> {
  return db.select().from(architectJobStepsTable).where(eq(architectJobStepsTable.jobId, id)).orderBy(asc(architectJobStepsTable.ordinal));
}

export async function updateJob(id: number, set: Partial<typeof architectJobsTable.$inferInsert>) {
  await db.update(architectJobsTable).set(set).where(eq(architectJobsTable.id, id));
}

/** Start (or continue) running a job in the background. Returns at once. */
export function startJob(id: number): Promise<void> {
  const existing = active.get(id);
  if (existing) return existing.done;
  const ctl = new AbortController();
  const done = runJob(id, ctl)
    .catch((err) => logger.error({ err, jobId: id }, "job runner crashed"))
    .finally(() => {
      if (active.get(id)?.ctl === ctl) active.delete(id);
    });
  active.set(id, { ctl, done });
  return done;
}

/** Tests: wait for a running job to end. */
export async function waitForJob(id: number): Promise<ArchitectJobRow> {
  await active.get(id)?.done;
  return (await getJob(id))!;
}

/** Stop a job: the AI request in flight is aborted; finished steps are kept and pulled together. */
export async function stopJob(id: number, opts: { wait?: boolean } = {}): Promise<ArchitectJobRow | null> {
  const job = await getJob(id);
  if (!job) return null;
  if (job.status !== "running") return job;
  await updateJob(id, { stopRequested: true, message: "Stopping: keeping what is finished" });
  const a = active.get(id);
  let done: Promise<void>;
  if (a) {
    a.ctl.abort(new JobStopped());
    done = a.done;
  } else {
    // not running in this process (e.g. waiting for a restart): pull together what is done now
    done = startJob(id);
  }
  if (opts.wait === false) return getJob(id);
  await done;
  return getJob(id);
}

/** Continue a stopped or failed job from its last finished step. */
export async function resumeJob(id: number): Promise<ArchitectJobRow | null> {
  const job = await getJob(id);
  if (!job) return null;
  if (job.status === "running") return job;
  if (job.status === "done") throw new Error("This job already finished.");
  await db
    .update(architectJobStepsTable)
    .set({ status: "pending", error: null })
    .where(and(eq(architectJobStepsTable.jobId, id), inArray(architectJobStepsTable.status, ["failed", "running", "stopped"])));
  await updateJob(id, { status: "running", stopRequested: false, finished: false, endedAt: null, message: "Continuing from the last finished step" });
  void startJob(id);
  return getJob(id);
}

/** On server start: continue every job that was running when the server stopped. */
export async function resumeRunningJobs(): Promise<number> {
  const rows = await db.select({ id: architectJobsTable.id }).from(architectJobsTable).where(eq(architectJobsTable.status, "running"));
  for (const r of rows) {
    await db
      .update(architectJobStepsTable)
      .set({ status: "pending" })
      .where(and(eq(architectJobStepsTable.jobId, r.id), eq(architectJobStepsTable.status, "running")));
    void startJob(r.id);
  }
  return rows.length;
}

class ProcessGone extends Error {}

/** A step the AI provider throttled; it is pending again. */
class StepThrottled extends Error {
  constructor(readonly cause: unknown) {
    super("throttled");
  }
}

/** How often one step may be throttled before the job fails with the provider's error. */
const MAX_THROTTLE_RETRIES = 8;

/** Simulate a server restart in tests (or shut down): drop the running jobs without changing their saved state. */
export async function forgetActiveJobs() {
  const all = [...active.values()];
  for (const a of all) a.ctl.abort(new ProcessGone("restart"));
  await Promise.all(all.map((a) => a.done));
  active.clear();
}

async function runJob(id: number, ctl: AbortController): Promise<void> {
  let job = (await getJob(id))!;
  const h = handlers.get(job.kind);
  if (!h) throw new Error(`No handler for job kind ${job.kind}`);
  const log = logger.child({ jobId: id, kind: job.kind });
  const stopped = async () => ctl.signal.aborted || !!(await getJob(id))?.stopRequested;
  // apply results in step order, one at a time
  let applyChain: Promise<void> = Promise.resolve();
  const applyStep = (step: ArchitectJobStepRow, result: Record<string, unknown>) => {
    applyChain = applyChain.then(async () => {
      if (!h.apply) return;
      const fresh = (await getJob(id))!;
      await h.apply(fresh, step, result);
      await db.update(architectJobStepsTable).set({ applied: true }).where(eq(architectJobStepsTable.id, step.id));
    });
    return applyChain;
  };
  let failure: string | null = null;
  try {
    if (job.stopRequested) throw new JobStopped();
    // results saved before a crash but not yet written into the model
    for (const s of await jobSteps(id)) if ((s.status === "done" || s.status === "reused") && !s.applied && s.result) await applyStep(s, s.result);
    await applyChain;
    const pending = (await jobSteps(id)).filter((s) => s.status === "pending");
    const runOne = async (step: ArchitectJobStepRow) => {
      if (await stopped()) throw new JobStopped();
      await db.update(architectJobStepsTable).set({ status: "running", startedAt: new Date(), attempts: step.attempts + 1 }).where(eq(architectJobStepsTable.id, step.id));
      await updateJob(id, { message: step.label });
      job = (await getJob(id))!;
      const result = await h.run({
        job,
        step,
        signal: ctl.signal,
        note: async (m) => updateJob(id, { message: `${step.label}: ${m}` }),
      });
      if (ctl.signal.aborted) throw ctl.signal.reason instanceof Error ? ctl.signal.reason : new JobStopped();
      const usage = (result["usage"] ?? {}) as { inputTokens?: number; outputTokens?: number };
      await db
        .update(architectJobStepsTable)
        .set({ status: "done", result, endedAt: new Date(), inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null })
        .where(eq(architectJobStepsTable.id, step.id));
      await applyStep(step, result);
    };
    const throttledTimes = new Map<number, number>();
    /**
     * Run a step; a step that fails is marked failed (or back to pending when stopped), then the error goes on. A step
     * the AI provider throttled goes back to pending, to be tried again after the pause (up to a limit).
     */
    const runMarked = async (s: ArchitectJobStepRow) => {
      try {
        await runOne(s);
      } catch (err) {
        const throttled = isThrottled(err) && !ctl.signal.aborted && (throttledTimes.get(s.id) ?? 0) < MAX_THROTTLE_RETRIES;
        if (throttled) {
          throttledTimes.set(s.id, (throttledTimes.get(s.id) ?? 0) + 1);
          await db.update(architectJobStepsTable).set({ status: "pending", startedAt: null }).where(eq(architectJobStepsTable.id, s.id));
          throw new StepThrottled(err);
        }
        if (!(err instanceof JobStopped) && !ctl.signal.aborted) {
          await db.update(architectJobStepsTable).set({ status: "failed", error: describeAiError(err), endedAt: new Date() }).where(eq(architectJobStepsTable.id, s.id));
        } else {
          await db.update(architectJobStepsTable).set({ status: "pending" }).where(eq(architectJobStepsTable.id, s.id));
        }
        throw err;
      }
    };
    /** Run a step in a slot of the shared limit; "throttled" means it is pending again and should be retried. */
    const runPaced = async (s: ArchitectJobStepRow): Promise<"done" | "throttled"> => {
      await aiLimiter.acquire(ctl.signal);
      try {
        await runMarked(s);
        aiLimiter.release("ok");
        return "done";
      } catch (err) {
        if (err instanceof StepThrottled) {
          aiLimiter.release("throttled", err.cause);
          log.warn({ stepId: s.id, limit: aiLimiter.limit }, "AI provider throttled a step; fewer steps at once");
          await updateJob(id, { message: `The AI provider asked to slow down: running ${aiLimiter.limit} step${aiLimiter.limit === 1 ? "" : "s"} at once` });
          return "throttled";
        }
        aiLimiter.release(isThrottled(err) ? "throttled" : "other", err);
        throw err;
      }
    };
    const queue = [...pending];
    if (queue.length) {
      // the first step runs alone so later steps follow its naming and type choices
      if (!(await jobSteps(id)).some((s) => s.status === "done" || s.status === "reused")) {
        const first = queue.shift()!;
        while ((await runPaced(first)) === "throttled");
      }
      const workers = Math.max(1, Math.min(h.concurrency ?? 1, queue.length));
      let firstError: unknown = null;
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (queue.length && !firstError) {
            const s = queue.shift()!;
            try {
              if ((await runPaced(s)) === "throttled") queue.unshift(s);
            } catch (err) {
              if (!firstError) firstError = err;
              if (!ctl.signal.aborted) ctl.abort(err);
            }
          }
        }),
      );
      await applyChain;
      if (firstError) throw firstError;
      log.info({ limit: aiLimiter.limit, lowest: aiLimiter.lowest, peak: aiLimiter.peak, throttles: aiLimiter.throttles }, "steps finished");
    }
    if (await stopped()) throw new JobStopped();
    await updateJob(id, { message: "Pulling the steps together and checking consistency" });
    job = (await getJob(id))!;
    const out = await h.finish(job, await jobSteps(id), { stopped: false });
    await updateJob(id, { status: "done", finished: true, coverage: out.coverage ?? null, result: out.result ?? null, message: out.message ?? null, endedAt: new Date() });
    await h.ended?.((await getJob(id))!, "done", out.message ?? null);
    log.info({ coverage: out.coverage ? { total: out.coverage.total, covered: out.coverage.covered } : null }, "job done");
  } catch (err) {
    await applyChain.catch(() => {});
    if ((await getJob(id))?.stopRequested) {
      // the user stopped it: keep and pull together what is done
      await db.update(architectJobStepsTable).set({ status: "pending" }).where(and(eq(architectJobStepsTable.jobId, id), eq(architectJobStepsTable.status, "running")));
      try {
        job = (await getJob(id))!;
        const out = await h.finish(job, await jobSteps(id), { stopped: true });
        const msg = out.message ?? "You stopped the architect. What was finished is kept; continue to do the rest.";
        await updateJob(id, { status: "stopped", finished: true, coverage: out.coverage ?? null, result: out.result ?? null, message: msg, endedAt: new Date() });
        await h.ended?.((await getJob(id))!, "stopped", msg);
      } catch (e2) {
        log.error({ err: e2 }, "finishing a stopped job failed");
        await updateJob(id, { status: "stopped", message: "You stopped the architect.", endedAt: new Date() });
        await h.ended?.((await getJob(id))!, "stopped", "You stopped the architect.");
      }
      return;
    }
    // the process is going away (or a test simulated a restart): the job stays "running" and resumes on start
    if (ctl.signal.reason instanceof ProcessGone) return;
    failure = describeAiError(err);
    log.error({ err }, "job failed");
    await updateJob(id, { status: "failed", message: failure, endedAt: new Date() });
    await h.ended?.((await getJob(id))!, "failed", failure);
  }
}

/** The job for the API: counts and the time left, worked out from the steps. */
export async function serializeJob(job: ArchitectJobRow) {
  const steps = await jobSteps(job.id);
  const doneSteps = steps.filter((s) => s.status === "done" || s.status === "reused");
  const left = steps.filter((s) => s.status === "pending" || s.status === "running");
  const current = steps.find((s) => s.status === "running");
  const handler = handlers.get(job.kind);
  let secondsLeft: number | null = null;
  if (job.status === "running") {
    // this job's own step times once it has a few, otherwise the recorded times of this kind of job
    const own = doneSteps
      .filter((s) => s.status === "done" && s.startedAt && s.endedAt)
      .map((s) => ({ weight: s.weight, seconds: (s.endedAt!.getTime() - s.startedAt!.getTime()) / 1000 }));
    const rate = own.length >= 3 ? calibrate(own) : await recordedRate(job.kind);
    const now = Date.now();
    const order = [...left].sort((a, b) => (a.status === "running" ? 0 : 1) - (b.status === "running" ? 0 : 1) || a.ordinal - b.ordinal);
    const durations = order.map((s) => {
      const full = stepSeconds(rate, s.weight);
      return s.status === "running" && s.startedAt ? Math.max(5, full - (now - s.startedAt.getTime()) / 1000) : full;
    });
    secondsLeft = Math.round(scheduleSeconds(durations, expectedConcurrency(handler?.concurrency ?? 1), !doneSteps.length) + FINISH_SECONDS);
  }
  const plan = job.kind === "push" && job.result ? job.result : null;
  return {
    id: job.id,
    modelId: job.modelId,
    diagramId: job.diagramId,
    kind: job.kind,
    status: job.status,
    estimate: job.estimate,
    stepsTotal: steps.length,
    stepsDone: doneSteps.length,
    stepsFailed: steps.filter((s) => s.status === "failed").length,
    currentStep: current?.label ?? (job.status === "running" ? job.message : null),
    secondsLeft,
    message: job.message,
    coverage: job.coverage,
    plan,
    startedAt: job.startedAt.toISOString(),
    endedAt: job.endedAt ? job.endedAt.toISOString() : null,
  };
}

export async function latestJobs(where: { diagramId?: number; modelId?: number }, limit = 5) {
  const cond = where.diagramId ? eq(architectJobsTable.diagramId, where.diagramId) : eq(architectJobsTable.modelId, where.modelId!);
  return db.select().from(architectJobsTable).where(cond).orderBy(desc(architectJobsTable.id)).limit(limit);
}

/** The running job of a kind on a diagram or model, if any. */
export async function runningJob(kind: JobKind, where: { diagramId?: number; modelId?: number }) {
  const cond = where.diagramId ? eq(architectJobsTable.diagramId, where.diagramId) : eq(architectJobsTable.modelId, where.modelId!);
  const [j] = await db
    .select()
    .from(architectJobsTable)
    .where(and(cond, eq(architectJobsTable.kind, kind), eq(architectJobsTable.status, "running")))
    .orderBy(desc(architectJobsTable.id))
    .limit(1);
  return j ?? null;
}

/** Mark running jobs of a kind as stopped without finishing (used when the thing they work on is deleted or replaced). */
export async function abandonJobs(kind: JobKind, where: { diagramId?: number; modelId?: number }, exceptId?: number) {
  const cond = where.diagramId ? eq(architectJobsTable.diagramId, where.diagramId) : eq(architectJobsTable.modelId, where.modelId!);
  const rows = await db
    .select({ id: architectJobsTable.id })
    .from(architectJobsTable)
    .where(and(cond, eq(architectJobsTable.kind, kind), eq(architectJobsTable.status, "running"), exceptId ? ne(architectJobsTable.id, exceptId) : undefined));
  for (const r of rows) {
    active.get(r.id)?.ctl.abort(new JobStopped());
    await updateJob(r.id, { status: "stopped", stopRequested: true, message: "Replaced by a newer run.", endedAt: new Date() });
  }
}
