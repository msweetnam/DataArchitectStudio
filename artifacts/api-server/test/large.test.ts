/**
 * Large models, part 1 ("any size"): every architect job works at any model size. A stand-in architect answers from
 * what each prompt shows, so these tests prove the prompts carried the right detail and that cut-off replies, stops
 * and restarts are handled; no real AI is called.
 */
import { test, before, after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, decisionsTable, entitiesTable, findingsTable, architectMessagesTable, diagramsTable } from "@workspace/db";
import "../src/lib/jobs/handlers";
import { setAiStub, setRequestSizeOverride, IncompleteReplyError, type AiRequest } from "../src/lib/ai";
import { startConversion } from "../src/lib/conversion";
import { startPushPlan, startUpdateFromLogical } from "../src/lib/pushJob";
import { waitForJob, forgetActiveJobs, resumeRunningJobs, stopJob, resumeJob, jobSteps, getJob } from "../src/lib/jobs/engine";
import { chat, review } from "../src/lib/architect";
import { compareDiagrams } from "../src/lib/compare";
import { pushApply } from "../src/lib/sync";
import { checkConsistency } from "../src/lib/consistency";
import { loadDiagramGraph, updateAttribute, unreviewedUserChanges } from "../src/lib/modelStore";
import { splitRun } from "../src/lib/jobs/split";
import { startDesignJob } from "../src/lib/design/jobs";
import { ensureDesign } from "../src/lib/design/run";
import { createSourcesSample } from "../src/lib/design/sample";
import { getDesign } from "../src/lib/design/store";
import { readDemandWithAi } from "../src/lib/demand/ai-read";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetDb, closeDb, seedPair } from "./fixtures";
import {
  generateLargeModel,
  seedLargeLogical,
  seedWwiLogical,
  ensureTarget,
  physicalRow,
  conversionReply,
  conversionNames,
  tablesIn,
  section,
} from "./large-model";

before(resetDb);
afterEach(() => {
  setAiStub(null);
  setRequestSizeOverride(null);
});
after(async () => {
  await forgetActiveJobs();
  await closeDb();
});

const CUT = { text: '{"tables":[{"name":"should_never_exist","columns":[["x","int","P"]]}]}', finishReason: "length" };

/**
 * Simulates a server restart once exactly two steps of a job have finished, whatever the timing: call `gate()` in the
 * AI stub before answering. After the first step, one call answers at once; the others wait until two steps are done
 * and then the server "goes away" (their answers are dropped). Needs a job of three or more steps, one AI call each.
 */
function restartAfterTwoSteps() {
  const s = { jobId: 0, restart: null as Promise<void> | null };
  let freeTaken = false;
  const doneCount = async () => (await jobSteps(s.jobId)).filter((x) => x.status === "done").length;
  const gate = async () => {
    if (s.restart || !s.jobId) return;
    const done = await doneCount();
    if (done === 0) return;
    if (done === 1 && !freeTaken) {
      freeTaken = true;
      return;
    }
    while (!s.restart && (await doneCount()) < 2) await new Promise((r) => setTimeout(r, 5));
    // not awaited: awaiting would wait on this very call
    s.restart ??= forgetActiveJobs();
  };
  /** Wait for the restart; fails if the job ended first. */
  const restarted = async () => {
    for (;;) {
      if (s.restart) return s.restart;
      const j = await getJob(s.jobId);
      assert.ok(j && j.status === "running", `the job ended (${j?.status}) before the restart`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return Object.assign(s, { gate, restarted });
}

/** Names of physical tables made from each logical table, to check nothing is duplicated. */
async function physicalBySource(diagramId: number) {
  const ents = await db.select().from(entitiesTable).where(eq(entitiesTable.diagramId, diagramId));
  const by = new Map<number, string[]>();
  for (const e of ents) if (e.sourceEntityId) by.set(e.sourceEntityId, [...(by.get(e.sourceEntityId) ?? []), e.name]);
  return { ents, by };
}

describe("a model of 1,000 tables and 21,000 fields", () => {
  const spec = generateLargeModel(1000, 21);
  let seeded: Awaited<ReturnType<typeof seedLargeLogical>>;
  let physicalId = 0;
  const prompts: AiRequest[] = [];

  before(async () => {
    await ensureTarget();
    seeded = await seedLargeLogical(spec);
    // decisions recorded on the model: every job must see all of them, with the rationale
    await db.insert(decisionsTable).values(
      Array.from({ length: 120 }, (_, i) => ({ diagramId: seeded.logicalId, objectName: spec[i * 8]!.name, title: `Decision number ${i + 1}`, rationale: `Rationale ${i + 1}: keep ${spec[i * 8]!.name} because the business reports on it monthly.` })),
    );
  });

  test("the generator is deterministic and big enough", async () => {
    assert.deepEqual(generateLargeModel(1000, 21), spec);
    const g = await loadDiagramGraph(seeded.logicalId);
    assert.equal(g.entities.length, 1000);
    assert.ok(g.attributes.length >= 20000, `${g.attributes.length} fields`);
  });

  test("converts to physical in steps; one table whose reply is always cut off is listed with the reason, never half-kept", { timeout: 600_000 }, async () => {
    const poison = spec[700]!.name;
    setAiStub((req) => {
      prompts.push(req);
      const names = conversionNames(req.prompt);
      if (names.includes(poison)) return CUT;
      return { text: conversionReply(req.prompt) };
    });
    const target = await ensureTarget();
    const d = await physicalRow(seeded.modelId, seeded.logicalId);
    physicalId = d.id;
    const job = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: seeded.logicalId, target }))!;
    assert.ok(job.estimate.steps > 1 && job.estimate.seconds > 0, "an estimate is given before it starts");
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    const cov = done.coverage!;
    assert.equal(cov.total, 1000);
    assert.equal(cov.covered, 999);
    assert.deepEqual(cov.left.map((l) => l.name), [poison]);
    assert.match(cov.left[0]!.reason, /cut off/);
    assert.ok((cov.counts?.["steps split after a cut-off reply"] ?? 0) > 0);
    // every logical table is in the physical model (once) or in the coverage report
    const { ents, by } = await physicalBySource(d.id);
    for (const e of seeded.entities) {
      if (e.name === poison) assert.ok(!by.has(e.id));
      else assert.equal(by.get(e.id)?.length, 1, `${e.name} converted once`);
    }
    assert.ok(!ents.some((e) => e.name === "should_never_exist"), "a cut-off reply is never applied");
    const g = await loadDiagramGraph(d.id);
    assert.ok(g.attributes.length >= 20000 - 21);
    assert.ok(g.relationships.length >= 890, `relationships carried over: ${g.relationships.length}`);
    const [row] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, d.id));
    assert.equal(row!.status, "ready");
    // every prompt carried every decision with its rationale, and stayed inside the model's request size
    const steps = prompts.filter((p) => conversionNames(p.prompt).length);
    assert.ok(steps.length > 10);
    for (const p of steps) {
      assert.match(p.prompt, /DECISIONS RECORDED ON THIS MODEL \(120, all of them/);
      assert.ok(p.prompt.includes("Rationale 1: keep") && p.prompt.includes("Rationale 120: keep"));
      assert.ok(p.prompt.length / 3.5 < 200_000, "prompt fits the model");
    }
  });

  test("the same conversion again reuses every finished step (no AI call) when nothing changed", { timeout: 300_000 }, async () => {
    let calls = 0;
    const poison = spec[700]!.name;
    setAiStub((req) => {
      calls++;
      return conversionNames(req.prompt).includes(poison) ? CUT : { text: conversionReply(req.prompt) };
    });
    const target = await ensureTarget();
    const d = await physicalRow(seeded.modelId, seeded.logicalId, "Physical again");
    const job = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: seeded.logicalId, target }))!;
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done");
    const steps = await jobSteps(job.id);
    assert.ok(steps.every((s) => s.status === "reused"), steps.map((s) => s.status).join(","));
    assert.equal(calls, 0);
    assert.equal(done.coverage!.covered, 999);
    await db.delete(diagramsTable).where(eq(diagramsTable.id, d.id));
  });

  test("chat answers about the last table using its real fields", { timeout: 120_000 }, async () => {
    const last = spec[spec.length - 1]!;
    let seen = "";
    setAiStub((req) => {
      seen = req.prompt;
      const t = tablesIn(section(req.prompt, "TABLES IN FOCUS", "\nCONVERSATION SO FAR")).find((x) => x.name === last.name);
      return { text: JSON.stringify({ reply: t ? `${t.name} has ${t.columns.map((c) => c.name).join(", ")}` : "I don't know", operations: [] }) };
    });
    const r = await chat(seeded.logicalId, `What fields does ${last.name} have?`, []);
    assert.equal(r.error, null);
    const reply = r.messages[1]!.content;
    for (const c of last.columns) assert.ok(reply.includes(c.name), `reply names ${c.name}`);
    assert.match(seen, /ALL 1000 TABLES/);
    assert.match(seen, /Decision number 120/);
  });

  test("chat looks up a table it has not seen instead of guessing", { timeout: 120_000 }, async () => {
    let round = 0;
    setAiStub((req) => {
      round++;
      if (!req.prompt.includes("LOOKUP RESULT")) return { text: JSON.stringify({ lookup: { search: "rare_lookup_marker" } }) };
      const found = tablesIn(section(req.prompt, "LOOKUP RESULT", "\n\nNow do")).filter((t) => t.columns.some((c) => c.name === "rare_lookup_marker"));
      return { text: JSON.stringify({ reply: `It is in ${found.map((t) => t.name).join(", ")}.`, operations: [] }) };
    });
    const r = await chat(seeded.logicalId, "Which table holds the rare lookup marker column?", []);
    assert.equal(round, 2);
    assert.match(r.messages[1]!.content, new RegExp(spec[499]!.name));
  });

  test("an architect that only ever asks to look things up is stopped after a few rounds and the user is told", { timeout: 120_000 }, async () => {
    let calls = 0;
    setAiStub(() => {
      calls++;
      return { text: JSON.stringify({ lookup: { search: "anything" } }) };
    });
    const r = await chat(seeded.logicalId, "Look everything up", []);
    assert.ok(r.error, "the user is told");
    assert.equal(r.changes.length, 0);
    assert.ok(calls <= 12, `${calls} calls`);
  });

  test("a chat reply cut off every time changes nothing and says so; one that fits when shorter is applied", { timeout: 120_000 }, async () => {
    const before = (await loadDiagramGraph(seeded.logicalId)).entities.length;
    setAiStub(() => ({ text: JSON.stringify({ reply: "Added", operations: [{ op: "add_table", table: "half_done", columns: [{ name: "id", type: "int", pk: true }] }] }), finishReason: "length" }));
    const r = await chat(seeded.logicalId, "Add a table half_done", []);
    assert.ok(r.error);
    assert.equal(r.changes.length, 0);
    assert.match(r.messages[1]!.content, /could not finish/);
    assert.equal((await loadDiagramGraph(seeded.logicalId)).entities.length, before);
    // cut off at full size, fine when asked to keep it short
    setAiStub((req) =>
      /too long and was cut off/.test(req.prompt)
        ? { text: JSON.stringify({ reply: "Added it.", operations: [{ op: "add_table", table: "chat_added", columns: [{ name: "chat_added_id", type: "integer", pk: true }] }] }) }
        : { text: "{\"reply\":\"Adding", finishReason: "length" },
    );
    const r2 = await chat(seeded.logicalId, "Add a table chat_added", []);
    assert.equal(r2.error, null);
    assert.ok(r2.changes.length >= 1);
    assert.equal((await loadDiagramGraph(seeded.logicalId)).entities.length, before + 1);
  });

  test("live review comments on a one-field change, and reports a failure instead of saying nothing", { timeout: 120_000 }, async () => {
    const g = await loadDiagramGraph(seeded.logicalId);
    const t = g.entities.find((e) => e.name === spec[999]!.name)!;
    const a = g.attributes.find((x) => x.entityId === t.id && !x.isPrimaryKey && x.dataType === "date") ?? g.attributes.find((x) => x.entityId === t.id && !x.isPrimaryKey)!;
    await db.delete(architectMessagesTable).where(eq(architectMessagesTable.diagramId, seeded.logicalId));
    await updateAttribute(a.id, { dataType: "varchar(3)" }, "user");
    // failure first: the edit stays unreviewed and the user is told
    setAiStub(() => CUT);
    const bad = await review(seeded.logicalId);
    assert.match(bad.error ?? "", /could not review/);
    assert.ok((await unreviewedUserChanges(seeded.logicalId)).length >= 1);
    let prompt = "";
    setAiStub((req) => {
      prompt = req.prompt;
      return { text: JSON.stringify({ reply: `${t.name}.${a.name} as varchar(3) loses data.`, findings: [{ object: `${t.name}.${a.name}`, severity: "warning", message: "Lossy type", suggestion: "Use the old type" }] }) };
    });
    const ok = await review(seeded.logicalId);
    assert.ok(!ok.error);
    assert.match(ok.messages.at(-1)!.content, /varchar\(3\) loses data/);
    const touched = tablesIn(section(prompt, "TABLES THE EDITS TOUCHED", "\nDECISIONS")).find((x) => x.name === t.name);
    assert.ok(touched?.columns.some((c) => c.name === a.name && c.type === "varchar(3)"), "the edited table is shown in full");
    assert.equal((await unreviewedUserChanges(seeded.logicalId)).length, 0);
    const f = await db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, seeded.logicalId), eq(findingsTable.message, "Lossy type")));
    assert.equal(f.length, 1);
  });

  test("compare is fast and pushing 50 logical changes plans and applies all of them", { timeout: 600_000 }, async () => {
    assert.ok(physicalId);
    const g = await loadDiagramGraph(seeded.logicalId);
    const targets = g.entities.filter((e) => e.name !== spec[700]!.name && spec.some((s) => s.name === e.name)).slice(100, 150);
    for (const e of targets) {
      const a = g.attributes.find((x) => x.entityId === e.id && x.name.endsWith("_02"))!;
      await updateAttribute(a.id, { name: `${a.name}_renamed` }, "user");
    }
    const t0 = Date.now();
    const cmp = await compareDiagrams(physicalId);
    const ms = Date.now() - t0;
    assert.ok(ms < 20_000, `compare took ${ms} ms`);
    const items = cmp.items.filter((i) => i.kind === "attribute" && i.status === "changed" && i.logical?.name.endsWith("_renamed"));
    assert.equal(items.length, 50);
    let calls = 0;
    setRequestSizeOverride({ output: 4000 });
    setAiStub((req) => {
      calls++;
      const lines = section(req.prompt, "SELECTED DIFFERENCES TO PUSH IN THIS STEP:", "\n\n").split("\n").filter((l) => l.startsWith("- ["));
      const ops = lines.map((l) => {
        const m = l.match(/physical (\S+)\.(\S+):/)!;
        return { op: "update_column", table: m[1], column: m[2], set: { name: `${m[2]}_renamed` } };
      });
      return { text: JSON.stringify({ reply: `Renaming ${ops.length} columns.`, operations: ops }) };
    });
    const job = await startPushPlan(physicalId, items.map((i) => i.key));
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    assert.ok(calls > 1, "the push ran in steps");
    assert.equal(done.coverage!.covered, 50);
    const plan = done.result as { operations: { op: unknown }[]; keys: string[]; reply: string; decisions: never[]; findings: never[] };
    assert.equal(plan.operations.length, 50);
    const res = await pushApply(physicalId, { keys: plan.keys, operations: plan.operations.map((o) => o.op) as never, decisions: [], findings: [], reply: plan.reply });
    assert.ok(res);
    const after = await compareDiagrams(physicalId);
    assert.equal(after.items.filter((i) => i.kind === "attribute" && !i.expected && !i.ignored && i.logical?.name.endsWith("_renamed")).length, 0);
  });
});

describe("stopping and restarting a conversion", () => {
  const spec = generateLargeModel(60, 8);
  let seeded: Awaited<ReturnType<typeof seedLargeLogical>>;
  before(async () => {
    await ensureTarget();
    seeded = await seedLargeLogical(spec);
  });

  test("a server restart part way resumes from the last finished step and does not redo finished steps", { timeout: 300_000 }, async () => {
    setRequestSizeOverride({ output: 2000 });
    const asked = new Map<string, number>();
    let calls = 0;
    let restart: Promise<void> | null = null;
    setAiStub(async (req) => {
      const names = conversionNames(req.prompt);
      for (const n of names) asked.set(n, (asked.get(n) ?? 0) + 1);
      calls++;
      if (calls === 4 && !restart) restart = forgetActiveJobs();
      await new Promise((r) => setTimeout(r, 5));
      return { text: conversionReply(req.prompt) };
    });
    const target = await ensureTarget();
    const d = await physicalRow(seeded.modelId, seeded.logicalId);
    const job = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: seeded.logicalId, target }))!;
    while (!restart) await new Promise((r) => setTimeout(r, 10));
    await restart;
    const mid = await getJob(job.id);
    assert.equal(mid!.status, "running", "the job stays running across the restart");
    const doneBefore = (await jobSteps(job.id)).filter((s) => s.status === "done");
    assert.ok(doneBefore.length >= 1 && doneBefore.length < (await jobSteps(job.id)).length);
    const doneNames = new Set(doneBefore.flatMap((s) => ((s.input as { entityIds: number[] }).entityIds ?? []).map((id) => seeded.entities.find((e) => e.id === id)!.name)));
    const before = new Map(asked);
    // the server comes back
    assert.equal(await resumeRunningJobs(), 1);
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    for (const n of doneNames) assert.equal(asked.get(n), before.get(n), `${n} was not converted again`);
    assert.equal(done.coverage!.covered, 60);
    const { by } = await physicalBySource(d.id);
    for (const e of seeded.entities) assert.equal(by.get(e.id)?.length, 1, `${e.name} once`);
  });

  test("the user stops a conversion: finished work is kept, the rest is listed, and continuing finishes it", { timeout: 300_000 }, async () => {
    setRequestSizeOverride({ output: 2000 });
    const asked = new Map<string, number>();
    let calls = 0;
    let jobId = 0;
    let stop: Promise<unknown> | null = null;
    setAiStub(async (req) => {
      for (const n of conversionNames(req.prompt)) asked.set(n, (asked.get(n) ?? 0) + 1);
      calls++;
      if (calls === 3 && !stop) stop = stopJob(jobId, { wait: false });
      await new Promise((r) => setTimeout(r, 5));
      return { text: conversionReply(req.prompt) };
    });
    const target = await ensureTarget();
    const d = await physicalRow(seeded.modelId, seeded.logicalId, "Stopped physical");
    // a different instruction so nothing is reused from the earlier test
    const job = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: seeded.logicalId, target, instructions: "stop test" }))!;
    jobId = job.id;
    const stopped = await waitForJob(job.id);
    assert.equal(stopped.status, "stopped", stopped.message ?? "");
    const cov = stopped.coverage!;
    assert.ok(cov.covered > 0 && cov.covered < 60, `kept ${cov.covered}`);
    assert.equal(cov.covered + cov.left.length, 60);
    assert.ok(cov.left.every((l) => /stopped/.test(l.reason)));
    assert.equal((await physicalBySource(d.id)).by.size, cov.covered, "what was finished is in the model");
    const [row] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, d.id));
    assert.equal(row!.status, "ready");
    const keptNames = new Set((await physicalBySource(d.id)).ents.map((e) => e.name));
    const before = new Map(asked);
    await resumeJob(job.id);
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done");
    assert.equal(done.coverage!.covered, 60);
    for (const n of spec.map((s) => s.name).filter((n) => keptNames.has(n.toLowerCase()))) assert.equal(asked.get(n), before.get(n), `${n} not redone`);
  });

  test("an update from the logical model that is stopped and continued applies each change once", { timeout: 300_000 }, async () => {
    setRequestSizeOverride({ output: 2000 });
    const target = await ensureTarget();
    setAiStub((req) => ({ text: conversionReply(req.prompt) }));
    const d = await physicalRow(seeded.modelId, seeded.logicalId, "Update stop");
    const j0 = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: seeded.logicalId, target, instructions: "update stop" }))!;
    assert.equal((await waitForJob(j0.id)).status, "done");
    const g = await loadDiagramGraph(seeded.logicalId);
    for (const e of g.entities.filter((x) => spec.some((s) => s.name === x.name)).slice(0, 30)) {
      const a = g.attributes.find((x) => x.entityId === e.id && x.name.endsWith("_03"))!;
      await updateAttribute(a.id, { name: `${a.name}_upd` }, "user");
    }
    let calls = 0;
    let jobId = 0;
    let stop: Promise<unknown> | null = null;
    setAiStub(async (req) => {
      calls++;
      if (calls === 2 && !stop) stop = stopJob(jobId, { wait: false });
      await new Promise((r) => setTimeout(r, 5));
      const lines = section(req.prompt, "SELECTED DIFFERENCES TO PUSH IN THIS STEP:", "\n\n").split("\n").filter((l) => l.startsWith("- ["));
      const ops = lines.map((l) => {
        const m = l.match(/physical (\S+)\.(\S+):/)!;
        return { op: "update_column", table: m[1], column: m[2], set: { name: `${m[2]}_upd` } };
      });
      return { text: JSON.stringify({ reply: `Renaming ${ops.length} columns.`, operations: ops }) };
    });
    setRequestSizeOverride({ output: 1200 });
    const started = await startUpdateFromLogical(d.id);
    assert.ok(started.started);
    const { runningJob } = await import("../src/lib/jobs/engine");
    for (let i = 0; i < 200 && !jobId; i++) {
      jobId = (await runningJob("update", { diagramId: d.id }))?.id ?? 0;
      if (!jobId) await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(jobId);
    const stopped = await waitForJob(jobId);
    assert.equal(stopped.status, "stopped", stopped.message ?? "");
    assert.ok(stopped.coverage!.covered > 0 && stopped.coverage!.covered < 30, `kept ${stopped.coverage!.covered}`);
    await resumeJob(jobId);
    const done = await waitForJob(jobId);
    assert.equal(done.status, "done", done.message ?? "");
    assert.equal(done.coverage!.covered, 30);
    assert.equal(done.coverage!.counts?.["could not apply"], 0, done.message ?? "");
    const after = await compareDiagrams(d.id);
    assert.equal(after.items.filter((i) => i.kind === "attribute" && !i.expected && !i.ignored && i.logical?.name.endsWith("_upd")).length, 0);
  });

  test("a server restart part way through planning a push resumes without replanning finished steps; the plan has each change once", { timeout: 300_000 }, async () => {
    setRequestSizeOverride({ output: 2000 });
    const target = await ensureTarget();
    setAiStub((req) => ({ text: conversionReply(req.prompt) }));
    const d = await physicalRow(seeded.modelId, seeded.logicalId, "Push restart");
    const j0 = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: seeded.logicalId, target, instructions: "push restart" }))!;
    assert.equal((await waitForJob(j0.id)).status, "done");
    const g = await loadDiagramGraph(seeded.logicalId);
    for (const e of g.entities.filter((x) => spec.some((s) => s.name === x.name)).slice(20, 50)) {
      const a = g.attributes.find((x) => x.entityId === e.id && x.name.endsWith("_04"))!;
      await updateAttribute(a.id, { name: `${a.name}_push` }, "user");
    }
    const cmp = await compareDiagrams(d.id);
    const items = cmp.items.filter((i) => i.kind === "attribute" && i.status === "changed" && i.logical?.name.endsWith("_push"));
    assert.equal(items.length, 30);
    const columnOf = new Map(items.map((i) => [i.key, `${i.physical!.entityName}.${i.physical!.name}`]));
    const asked = new Map<string, number>();
    const rs = restartAfterTwoSteps();
    setAiStub(async (req) => {
      const lines = section(req.prompt, "SELECTED DIFFERENCES TO PUSH IN THIS STEP:", "\n\n").split("\n").filter((l) => l.startsWith("- ["));
      const cols = lines.map((l) => l.match(/physical (\S+)\.(\S+):/)!).map((m) => ({ table: m[1]!, column: m[2]! }));
      for (const c of cols) asked.set(`${c.table}.${c.column}`, (asked.get(`${c.table}.${c.column}`) ?? 0) + 1);
      await rs.gate();
      await new Promise((r) => setTimeout(r, 5));
      const ops = cols.map((c) => ({ op: "update_column", table: c.table, column: c.column, set: { name: `${c.column}_push` } }));
      return { text: JSON.stringify({ reply: `Renaming ${ops.length} columns.`, operations: ops }) };
    });
    setRequestSizeOverride({ output: 1200 });
    const job = await startPushPlan(d.id, items.map((i) => i.key));
    rs.jobId = job.id;
    assert.ok((await jobSteps(job.id)).length >= 3, "enough steps to restart part way");
    await rs.restarted();
    assert.equal((await getJob(job.id))!.status, "running", "the job stays running across the restart");
    const all = await jobSteps(job.id);
    const doneBefore = all.filter((s) => s.status === "done");
    assert.ok(doneBefore.length >= 2 && doneBefore.length < all.length, `${doneBefore.length} of ${all.length} steps done before the restart`);
    const doneCols = doneBefore.flatMap((s) => (s.input as { keys: string[] }).keys.map((k) => columnOf.get(k)!));
    const before = new Map(asked);
    // the server comes back
    assert.equal(await resumeRunningJobs(), 1);
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    for (const c of doneCols) assert.equal(asked.get(c), before.get(c), `${c} was not planned again`);
    const after = await jobSteps(job.id);
    for (const s of doneBefore) assert.equal(after.find((x) => x.id === s.id)!.attempts, s.attempts, `step ${s.ordinal + 1} ran once`);
    assert.equal(done.coverage!.covered, 30);
    const plan = done.result as { operations: { op: { table: string; column: string } }[]; keys: string[]; reply: string };
    assert.equal(new Set(plan.keys).size, plan.keys.length, "each difference is planned once");
    assert.deepEqual([...plan.keys].sort(), items.map((i) => i.key).sort());
    const opCols = plan.operations.map((o) => `${o.op.table}.${o.op.column}`);
    assert.equal(opCols.length, 30);
    assert.equal(new Set(opCols).size, 30, "no change is in the plan twice");
    const res = await pushApply(d.id, { keys: plan.keys, operations: plan.operations.map((o) => o.op) as never, decisions: [], findings: [], reply: plan.reply });
    assert.equal(res.errors.length, 0, res.errors.join("; "));
    const end = await compareDiagrams(d.id);
    assert.equal(end.items.filter((i) => i.kind === "attribute" && !i.expected && !i.ignored && i.logical?.name.endsWith("_push")).length, 0);
  });

  test("changing one table redoes only the step that holds it", { timeout: 300_000 }, async () => {
    setRequestSizeOverride({ output: 2000 });
    const target = await ensureTarget();
    setAiStub((req) => ({ text: conversionReply(req.prompt) }));
    const d1 = await physicalRow(seeded.modelId, seeded.logicalId, "Fingerprint 1");
    const j1 = (await startConversion({ physicalDiagramId: d1.id, logicalDiagramId: seeded.logicalId, target, instructions: "fp" }))!;
    assert.equal((await waitForJob(j1.id)).status, "done");
    const g = await loadDiagramGraph(seeded.logicalId);
    const t = g.entities.find((e) => e.name === spec[30]!.name)!;
    const a = g.attributes.find((x) => x.entityId === t.id && !x.isPrimaryKey)!;
    await updateAttribute(a.id, { definition: "Changed for the fingerprint test" }, "user");
    const asked: string[][] = [];
    setAiStub((req) => {
      asked.push(conversionNames(req.prompt));
      return { text: conversionReply(req.prompt) };
    });
    const d2 = await physicalRow(seeded.modelId, seeded.logicalId, "Fingerprint 2");
    const j2 = (await startConversion({ physicalDiagramId: d2.id, logicalDiagramId: seeded.logicalId, target, instructions: "fp" }))!;
    assert.equal((await waitForJob(j2.id)).status, "done");
    const steps = await jobSteps(j2.id);
    // the changed table's step, and any step that shows it as a related table, run again; the rest are reused
    assert.ok(steps.filter((s) => s.status === "reused").length >= steps.length - 3, steps.map((s) => s.status).join(","));
    assert.ok(asked.flat().includes(t.name));
    assert.ok(asked.length <= 3);
  });
});

describe("WideWorldImporters (Microsoft's public sample) with a small per-request size", () => {
  test("runs in many steps, with no duplicates and every table accounted for; a shared table is created once", { timeout: 300_000 }, async () => {
    const target = await ensureTarget();
    const w = await seedWwiLogical();
    assert.equal(w.tables, 49);
    setRequestSizeOverride({ input: 8000, output: 2200 });
    let calls = 0;
    setAiStub((req) => {
      calls++;
      return { text: conversionReply(req.prompt, { shared: true }) };
    });
    const d = await physicalRow(w.modelId, w.logicalId);
    const job = (await startConversion({ physicalDiagramId: d.id, logicalDiagramId: w.logicalId, target }))!;
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    assert.ok(calls >= 5, `${calls} steps`);
    assert.equal(done.coverage!.total, 49);
    assert.equal(done.coverage!.covered + done.coverage!.left.length, 49);
    assert.equal(done.coverage!.covered, 49);
    const { ents, by } = await physicalBySource(d.id);
    for (const [, names] of by) assert.equal(names.length, 1, `converted once: ${names.join(", ")}`);
    const lower = ents.map((e) => `${e.schemaName ?? ""}.${e.name}`.toLowerCase());
    assert.equal(new Set(lower).size, lower.length, "no table designed twice");
    assert.equal(ents.filter((e) => e.name === "shared_calendar").length, 1);
    const g = await loadDiagramGraph(d.id);
    assert.ok(g.relationships.length > 50, `${g.relationships.length} relationships carried over`);
  });
});

describe("the Kimball design in steps", () => {
  test("designs from the sample sources in several steps, splits a cut-off step, shares one date dimension and covers every source table", { timeout: 300_000 }, async () => {
    const modelId = await createSourcesSample("stepped design");
    const { diagram } = await ensureDesign(modelId);
    setRequestSizeOverride({ input: 6000, output: 1400 });
    let calls = 0;
    let cut = 0;
    setAiStub((req) => {
      calls++;
      const data = section(req.prompt, "<<<DATA", "DATA>>>");
      const lines = data.split("\n");
      const tables: { id: string; name: string; fields: { id: string; name: string; pk: boolean }[] }[] = [];
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i]!.match(/^T(\d+) "([^"]+)"/);
        if (!m) continue;
        const fields = [...(lines[i + 1] ?? "").matchAll(/F(\d+) "([^"]+)" \S+( PK)?/g)].map((f) => ({ id: f[1]!, name: f[2]!, pk: !!f[3] }));
        tables.push({ id: m[1]!, name: m[2]!.split(".").pop()!, fields });
      }
      if (tables.length > 1 && tables.some((t) => t.name === "web_orders")) {
        cut++;
        return CUT;
      }
      return {
        text: JSON.stringify({
          summary: `Step with ${tables.map((t) => t.name).join(", ")}`,
          tables: [
            ...tables.map((t) => ({ name: `dim_${t.name.toLowerCase().replace(/\W+/g, "_")}`, role: "dimension", definition: `From ${t.name}`, lineage: { from: [`T${t.id}`] }, columns: t.fields.map((f) => ({ name: f.name.toLowerCase().replace(/\W+/g, "_"), type: "String(50)", pk: f.pk, from: [`F${f.id}`] })) })),
            { name: "dim_date", role: "dimension", definition: "Calendar", lineage: { from: [`T${tables[0]!.id}`] }, columns: [{ name: "date_key", type: "Integer", pk: true }] },
          ],
        }),
      };
    });
    const job = await startDesignJob(modelId, diagram.id, "");
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    const steps = await jobSteps(job.id);
    assert.ok(steps.length > 1, `${steps.length} steps`);
    assert.ok(cut >= 1, "a cut-off step was split");
    const cov = done.coverage!;
    assert.equal(cov.unit, "source tables");
    assert.equal(cov.covered, cov.total, JSON.stringify(cov.left));
    const g = await loadDiagramGraph(diagram.id);
    assert.equal(g.entities.filter((e) => e.name === "dim_date").length, 1, "a shared table is designed once");
    assert.ok(!g.entities.some((e) => e.name === "should_never_exist"));
    assert.equal((await getDesign(modelId)).status, "ready");
    assert.ok(calls >= steps.length);
  });

  test("a server restart part way through a design resumes without redoing finished steps or designing a table twice", { timeout: 300_000 }, async () => {
    const modelId = await createSourcesSample("restarted design");
    const { diagram } = await ensureDesign(modelId);
    setRequestSizeOverride({ input: 6000, output: 1400 });
    const asked = new Map<number, number>();
    const rs = restartAfterTwoSteps();
    setAiStub(async (req) => {
      const tables = promptSourceTables(req.prompt);
      for (const t of tables) asked.set(Number(t.id), (asked.get(Number(t.id)) ?? 0) + 1);
      await rs.gate();
      await new Promise((r) => setTimeout(r, 5));
      return { text: designReply(tables) };
    });
    // a different instruction so nothing is reused from the earlier design test
    const job = await startDesignJob(modelId, diagram.id, "restart test");
    rs.jobId = job.id;
    assert.ok((await jobSteps(job.id)).length >= 3, "enough steps to restart part way");
    await rs.restarted();
    assert.equal((await getJob(job.id))!.status, "running", "the job stays running across the restart");
    assert.equal((await getDesign(modelId)).status, "designing");
    const all = await jobSteps(job.id);
    const doneBefore = all.filter((s) => s.status === "done");
    assert.ok(doneBefore.length >= 2 && doneBefore.length < all.length, `${doneBefore.length} of ${all.length} steps done before the restart`);
    const doneIds = doneBefore.flatMap((s) => (s.input as { tableIds: number[] }).tableIds);
    const before = new Map(asked);
    // the server comes back
    assert.equal(await resumeRunningJobs(), 1);
    const done = await waitForJob(job.id);
    assert.equal(done.status, "done", done.message ?? "");
    for (const id of doneIds) assert.equal(asked.get(id), before.get(id), `source table T${id} was not designed again`);
    const after = await jobSteps(job.id);
    assert.ok(after.every((s) => s.status === "done"), after.map((s) => s.status).join(","));
    for (const s of doneBefore) assert.equal(after.find((x) => x.id === s.id)!.attempts, s.attempts, `step ${s.ordinal + 1} ran once`);
    const cov = done.coverage!;
    assert.equal(cov.covered, cov.total, JSON.stringify(cov.left));
    const g = await loadDiagramGraph(diagram.id);
    const names = g.entities.map((e) => e.name.toLowerCase());
    assert.equal(new Set(names).size, names.length, `no table designed twice: ${names.join(", ")}`);
    assert.equal(names.filter((n) => n === "dim_date").length, 1);
    for (const e of g.entities) {
      const cols = g.attributes.filter((a) => a.entityId === e.id).map((a) => a.name.toLowerCase());
      assert.equal(new Set(cols).size, cols.length, `no field added twice to ${e.name}`);
    }
    assert.equal((await getDesign(modelId)).status, "ready");
  });
});

/** The source tables a design step shows in detail. */
function promptSourceTables(prompt: string) {
  const lines = section(prompt, "<<<DATA", "DATA>>>").split("\n");
  const tables: { id: string; name: string; fields: { id: string; name: string; pk: boolean }[] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^T(\d+) "([^"]+)"/);
    if (!m) continue;
    const fields = [...(lines[i + 1] ?? "").matchAll(/F(\d+) "([^"]+)" \S+( PK)?/g)].map((f) => ({ id: f[1]!, name: f[2]!, pk: !!f[3] }));
    tables.push({ id: m[1]!, name: m[2]!.split(".").pop()!, fields });
  }
  return tables;
}

/** A stand-in design: one dimension per source table shown, plus a shared date dimension every step returns. */
function designReply(tables: ReturnType<typeof promptSourceTables>) {
  return JSON.stringify({
    summary: `Step with ${tables.map((t) => t.name).join(", ")}`,
    tables: [
      ...tables.map((t) => ({ name: `dim_${t.name.toLowerCase().replace(/\W+/g, "_")}`, role: "dimension", definition: `From ${t.name}`, lineage: { from: [`T${t.id}`] }, columns: t.fields.map((f) => ({ name: f.name.toLowerCase().replace(/\W+/g, "_"), type: "String(50)", pk: f.pk, from: [`F${f.id}`] })) })),
      { name: "dim_date", role: "dimension", definition: "Calendar", lineage: { from: [`T${tables[0]!.id}`] }, columns: [{ name: "date_key", type: "Integer", pk: true }] },
    ],
  });
}

describe("cross-step consistency check", () => {
  test("raises a finding for a table designed twice, a field mapped two ways, and naming or type drift", async () => {
    const s = await seedPair({
      logical: [{ name: "Customer", columns: [{ name: "CustomerId", type: "int", pk: true }, { name: "Region", type: "varchar(20)" }, { name: "Score", type: "int" }] }],
      physical: [
        { name: "customer", source: "Customer", columns: [{ name: "customer_id", type: "integer", pk: true, source: "Customer.CustomerId" }, { name: "region", type: "varchar(20)", source: "Customer.Region" }, { name: "score", type: "integer", source: "Customer.Score" }] },
        { name: "client", source: "Customer", columns: [{ name: "client_id", type: "integer", pk: true, source: "Customer.CustomerId" }, { name: "region", type: "integer", source: "Customer.Region" }, { name: "rating", type: "integer", source: "Customer.Score" }] },
        { name: "order_line", columns: [{ name: "order_line_id", type: "integer", pk: true }, { name: "region_code", type: "varchar(5)" }] },
        { name: "shipment", columns: [{ name: "shipment_id", type: "integer", pk: true }, { name: "region_code", type: "integer" }] },
        { name: "OrderHeader", columns: [{ name: "order_header_id", type: "integer", pk: true }] },
      ],
    });
    const n = await checkConsistency(s.physicalId);
    const f = await db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, s.physicalId), eq(findingsTable.source, "consistency")));
    assert.equal(f.length, n);
    const rules = new Set(f.map((x) => x.ruleId));
    for (const r of ["consistency.duplicate", "consistency.mapped-two-ways", "consistency.naming", "consistency.types"]) assert.ok(rules.has(r), `${r} in ${[...rules].join(", ")}`);
    assert.ok(f.some((x) => x.ruleId === "consistency.duplicate" && /client/.test(x.message) && /customer/.test(x.message)));
    assert.ok(f.some((x) => x.ruleId === "consistency.naming" && /OrderHeader/.test(x.message)));
    // running it again replaces the open findings instead of adding more
    assert.equal(await checkConsistency(s.physicalId), n);
    assert.equal((await db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, s.physicalId), eq(findingsTable.source, "consistency")))).length, n);
  });
});

describe("unchanged files are not read again", () => {
  test("the same report file is sent to the AI once; a changed file is read again; a cut-off reading is not kept", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // a copy no other test has read (the reading cache is kept across tests)
    const buf = Buffer.concat([readFileSync(path.join(here, "demand", "sales_report.pdf")), Buffer.from(`\n% large-model test ${Date.now()}`)]);
    let calls = 0;
    setAiStub(() => {
      calls++;
      return { text: JSON.stringify({ summary: "Sales by region", items: [{ kind: "measure", name: "Net sales", aggregation: "sum", fields: [] }] }) };
    });
    const a = await readDemandWithAi(buf, "unchanged_report.pdf", []);
    const first = calls;
    assert.ok(first >= 1);
    const b = await readDemandWithAi(buf, "unchanged_report.pdf", []);
    assert.equal(calls, first, "not sent to the AI again");
    assert.deepEqual(b.items, a.items);
    await readDemandWithAi(Buffer.concat([buf, Buffer.from("\n% changed")]), "unchanged_report.pdf", []);
    assert.ok(calls > first, "a changed file is read again");
    // cut off: nothing kept, so the next reading asks again
    setAiStub(() => {
      calls++;
      return { text: '{"summary":"half', finishReason: "length" };
    });
    const other = Buffer.concat([buf, Buffer.from("\n% another")]);
    const c1 = calls;
    const r = await readDemandWithAi(other, "unchanged_report.pdf", []);
    assert.equal(r.items.length, 0);
    assert.ok(r.problemCount > 0);
    await readDemandWithAi(other, "unchanged_report.pdf", []);
    assert.ok(calls > c1 + 1, "a cut-off reading is not cached");
  });
});

describe("splitting work after a cut-off reply", () => {
  test("a cut-off batch is halved until it fits; one item that never fits is left out with the reason", async () => {
    const tried: string[][] = [];
    const out = await splitRun(["a", "b", "c", "d", "e"], (x) => x, async (part) => {
      tried.push(part);
      if (part.includes("d") || part.length > 2) throw new IncompleteReplyError("cut_off", { text: "", finishReason: "length", usage: { inputTokens: null, outputTokens: null } });
      return part;
    });
    assert.deepEqual(out.results.flat().sort(), ["a", "b", "c", "e"]);
    assert.deepEqual(out.left.map((l) => l.name), ["d"]);
    assert.ok(out.splits >= 2);
    // nothing is ever kept from a cut-off attempt
    assert.ok(!out.results.some((r) => r.includes("d")));
  });
});

