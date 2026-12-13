/**
 * One run of the REAL architect (the AI chosen in Settings) on the generated 1,000-table model, through the running
 * API server, so the run shows in the app. Not part of the automated suite (it costs AI usage and takes a while).
 *
 *   pnpm --filter @workspace/api-server exec tsx test/real-architect-large.ts [tables] [targetId]
 *
 * Seeds a new model in the development database, converts it to physical, asks chat about the last table, makes a
 * one-field change for live review, and plans + applies a push of 50 logical changes. Prints a report at the end,
 * including how far the estimate given before the conversion started was from the real time.
 * CONVERSION_ONLY=1 stops after the conversion.
 */
import { pool } from "@workspace/db";
import { generateLargeModel, seedLargeLogical } from "./large-model";

const API = process.env["API_URL"] ?? "http://localhost:8080/api";
const tables = Number(process.argv[2] ?? 1000);
const targetId = process.argv[3] ?? "postgres";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${API}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : null) as T;
}

type Job = { id: number; kind: string; status: string; message: string | null; stepsTotal: number; stepsDone: number; estimate: { steps: number; seconds: number }; coverage: { unit: string; total: number; covered: number; left: { name: string; reason: string }[]; counts?: Record<string, number> } | null; plan?: unknown };

async function waitJob(id: number, label: string): Promise<Job> {
  let last = "";
  for (;;) {
    const j = await call<Job>("GET", `/jobs/${id}`);
    const line = `${label}: ${j.status} ${j.stepsDone}/${j.stepsTotal} ${j.message ?? ""}`;
    if (line !== last) console.log(new Date().toISOString().slice(11, 19), line.slice(0, 200));
    last = line;
    if (j.status !== "running") return j;
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

const t0 = Date.now();
const mins = () => `${((Date.now() - t0) / 60000).toFixed(1)} min`;
const report: string[] = [];
const spec = generateLargeModel(tables, 21);
// REUSE="modelId,logicalId,physicalId" skips seeding and conversion (to rerun the later parts on an earlier model)
const reuse = process.env["REUSE"]?.split(",").map(Number);
const seeded = reuse ? { modelId: reuse[0]!, logicalId: reuse[1]!, entities: [] } : await seedLargeLogical(spec);
await call("PATCH", `/models/${seeded.modelId}`, { name: `Large test model (${tables} tables, generated)` }).catch(() => {});
report.push(`Model ${seeded.modelId}: ${tables} tables, ${spec.reduce((a, t) => a + t.columns.length, 0)} fields`);

// 1. conversion
const created = reuse ? { id: reuse[2]! } : await call<{ id: number }>("POST", `/models/${seeded.modelId}/physical`, { targetId, name: "Physical (real architect run)" });
const jobs = await call<Job[]>("GET", `/diagrams/${created.id}/jobs`);
const conv = jobs.find((j) => j.kind === "conversion")!;
report.push(`Conversion estimate before start: ${conv.estimate.steps} steps, about ${Math.round(conv.estimate.seconds / 60)} min`);
const tc = Date.now();
const convDone = await waitJob(conv.id, "conversion");
const convSecs = (Date.now() - tc) / 1000;
report.push(`Conversion ${convDone.status} after ${mins()}: ${convDone.message}`);
report.push(`Estimate ${Math.round(conv.estimate.seconds / 60)} min vs real ${(convSecs / 60).toFixed(1)} min: ${Math.round(((conv.estimate.seconds - convSecs) / convSecs) * 100)}% off`);
report.push(`Coverage: ${convDone.coverage?.covered}/${convDone.coverage?.total} ${convDone.coverage?.unit}; counts ${JSON.stringify(convDone.coverage?.counts)}`);
for (const l of convDone.coverage?.left.slice(0, 20) ?? []) report.push(`  left out: ${l.name} — ${l.reason}`);

if (process.env["CONVERSION_ONLY"]) {
  console.log("\n==== REPORT ====\n" + report.join("\n"));
  await pool.end();
  process.exit(0);
}

// 2. chat about the last table
const last = spec[spec.length - 1]!;
const t1 = Date.now();
const chat = await call<{ messages: { role: string; content: string }[]; error?: string | null }>("POST", `/diagrams/${seeded.logicalId}/messages`, { content: `List every field of ${last.name} with its type. Do not change anything.` });
const answer = chat.messages.find((m) => m.role === "assistant")?.content ?? "";
const named = last.columns.filter((c) => answer.includes(c.name)).length;
report.push(`Chat about ${last.name} (${((Date.now() - t1) / 1000).toFixed(0)} s): ${chat.error ? `ERROR ${chat.error}` : `named ${named} of ${last.columns.length} real fields`}`);

// 3. one-field change and live review
const diagram = await call<{ entities: { id: number; name: string; attributes: { id: number; name: string; dataType: string; isPrimaryKey: boolean }[] }[] }>("GET", `/diagrams/${seeded.logicalId}`);
const e = diagram.entities.find((x) => x.name === last.name)!;
const a = e.attributes.find((x) => /amount|price|cost|balance/.test(x.name) && !x.isPrimaryKey) ?? e.attributes.find((x) => !x.isPrimaryKey)!;
await call("PATCH", `/attributes/${a.id}`, { dataType: "varchar(3)" });
const t2 = Date.now();
const rev = await call<{ messages: { role: string; content: string }[]; error?: string | null }>("POST", `/diagrams/${seeded.logicalId}/review`, {});
report.push(`Live review of ${e.name}.${a.name} ${a.dataType} -> varchar(3) (${((Date.now() - t2) / 1000).toFixed(0)} s): ${rev.error ? `ERROR ${rev.error}` : rev.messages.at(-1)?.content.slice(0, 300).replace(/\s+/g, " ") ?? "(no comment)"}`);

// 4. push 50 logical changes (skip when REUSE already did it)
const picks = diagram.entities.filter((x) => x.name !== last.name).slice(100, 150);
for (const p of picks) {
  const col = p.attributes.find((x) => x.name.endsWith("_02"))!;
  await call("PATCH", `/attributes/${col.id}`, { name: `${col.name}_renamed` });
}
const cmp = await call<{ items: { key: string; kind: string; status: string; logical?: { name: string } | null; expected?: boolean; ignored?: boolean }[] }>("GET", `/diagrams/${created.id}/compare`);
const keys = cmp.items.filter((i) => i.kind === "attribute" && i.logical?.name.endsWith("_renamed") && !i.expected && !i.ignored).map((i) => i.key);
const plan = await call<{ id: number }>("POST", `/diagrams/${created.id}/compare/push-plan`, { keys });
const planDone = await waitJob(plan.id, "push plan");
const result = planDone.plan as { operations: { op: unknown }[]; keys: string[]; reply: string; decisions: unknown[]; findings: unknown[] } | null;
report.push(`Push plan of ${keys.length} changes ${planDone.status}: ${planDone.coverage?.covered}/${planDone.coverage?.total} planned, ${result?.operations.length ?? 0} operations`);
if (result) {
  const applied = await call<{ changes?: unknown[]; appliedChanges?: unknown[] }>("POST", `/diagrams/${created.id}/compare/push-apply`, { keys: result.keys, operations: result.operations, decisions: result.decisions, findings: result.findings, reply: result.reply });
  const after = await call<{ items: { kind: string; status: string; logical?: { name: string } | null; expected?: boolean; ignored?: boolean }[] }>("GET", `/diagrams/${created.id}/compare`);
  const still = after.items.filter((i) => i.kind === "attribute" && i.logical?.name.endsWith("_renamed") && !i.expected && !i.ignored).length;
  report.push(`Push applied: ${applied.changes?.length ?? applied.appliedChanges?.length ?? "?"} changes; ${still} of the 50 still differ afterwards`);
}
report.push(`Total time ${mins()}`);
console.log("\n==== REPORT ====\n" + report.join("\n"));
await pool.end();
