/**
 * Pushing logical changes to the physical model, in steps: the selected differences are grouped by the table they
 * belong to and sized to the AI model's limits. Each step sees the whole physical model as a summary, the tables its
 * differences touch in full (logical and physical), every decision, and a lookup for other tables.
 * - "push": a plan the user reviews (nothing is applied); its result is the PushPreview.
 * - "update": the same plan, applied at the end (also when stopped: what was planned is applied, the rest stays flagged).
 */
import { and, eq, inArray } from "drizzle-orm";
import { db, diagramsTable, architectJobStepsTable, type ArchitectJobRow, type ArchitectJobStepRow, type CoverageGap } from "@workspace/db";
import { estimateTokens, requestLimits, type AiUsage } from "./ai";
import { architectSystem, knowledgePack, loadTarget, describeGraph, opsSpecFor, transformationContext, type AiOp, type AiDecision, type AiFinding } from "./architect";
import { compareDiagrams, CompareError, type CompareResult, type DiffItem } from "./compare";
import { getDiagramRow, loadDiagramGraph } from "./modelStore";
import { createJob, registerJobHandler, startJob, waitForJob, runningJob, fingerprint, getJob, updateJob, type StepPlan } from "./jobs/engine";
import { batchBy, splitRun } from "./jobs/split";
import { GraphIndex, LOOKUP_SPEC, answerLookup, askWithLookup, decisionDigest, modelSummary } from "./jobs/context";
import { describeItem, describeOp, isDomainOnly, pushApply, UpdateBusyError, logicalChanges, clearStatus, type PushPreview } from "./sync";
import { checkConsistency } from "./consistency";

const CONCURRENCY = Math.max(1, Number(process.env["ARCHITECT_STEP_CONCURRENCY"]) || 4);

type PlanInput = { keys: string[] };
type PlanReply = { reply?: string; operations?: AiOp[]; decisions?: AiDecision[]; findings?: AiFinding[] };
type PlanStepResult = { replies: PlanReply[]; left: CoverageGap[]; usage: AiUsage; keys: string[]; splits: number };

/** The comparison is worked out once per job run (nothing is written while planning). */
const compareCache = new Map<number, { at: number; p: Promise<CompareResult> }>();
function compareFor(jobId: number, diagramId: number) {
  const c = compareCache.get(jobId);
  if (c && Date.now() - c.at < 10 * 60_000) return c.p;
  const p = compareDiagrams(diagramId);
  compareCache.set(jobId, { at: Date.now(), p });
  p.catch(() => compareCache.delete(jobId));
  return p;
}

const itemLabel = (it: DiffItem) => {
  const s = it.logical ?? it.physical;
  return s ? (s.entityName ? `${s.entityName}.${s.name}` : s.name) : it.key;
};
const tableOf = (it: DiffItem) => (it.logical?.entityName ?? (it.kind === "entity" ? it.logical?.name : null) ?? it.physical?.entityName ?? it.physical?.name ?? "").toLowerCase();

/** Plan the steps for a set of differences. Domain-only bindings need no architect and are left out of the steps. */
async function planSteps(physicalDiagramId: number, keys: string[]) {
  const cmp = await compareDiagrams(physicalDiagramId);
  const set = new Set(keys);
  const items = cmp.items.filter((i) => set.has(i.key));
  if (!items.length) throw new CompareError("None of the selected differences exist any more. Refresh the comparison.");
  const limits = await requestLimits();
  const outBudget = Math.max(800, Math.min(Math.round(limits.output * 0.4), 16000));
  const rest = items.filter((i) => !isDomainOnly(i));
  // keep a table's differences together, in table order
  const byTable = new Map<string, DiffItem[]>();
  for (const it of rest) {
    const k = tableOf(it);
    if (!byTable.has(k)) byTable.set(k, []);
    byTable.get(k)!.push(it);
  }
  const groups = [...byTable.values()];
  const weight = (g: DiffItem[]) => g.reduce((a, it) => a + (it.kind === "entity" && it.status === "only_logical" ? 900 : 180), 0);
  const batches = batchBy(groups, weight, outBudget, 25).map((b) => b.flat());
  const digest = fingerprint(await decisionDigest(physicalDiagramId, 1_000_000));
  const steps: StepPlan[] = batches.map((b, i) => ({
    label: `Planning ${b.length} change${b.length === 1 ? "" : "s"} to ${[...new Set(b.map(tableOf))].slice(0, 3).join(", ")}${new Set(b.map(tableOf)).size > 3 ? "…" : ""} (step ${i + 1} of ${batches.length})`,
    input: { keys: b.map((x) => x.key) },
    fingerprint: fingerprint("push", physicalDiagramId, b.map(describeItem), digest),
    weight: weight(b),
  }));
  return { steps, items };
}

async function startPlanJob(kind: "push" | "update", physicalDiagramId: number, keys: string[]) {
  const d = await getDiagramRow(physicalDiagramId);
  if (!d) throw new CompareError("Diagram not found");
  const { steps } = await planSteps(physicalDiagramId, keys);
  const job = await createJob({ kind, modelId: d.modelId, diagramId: d.id, input: { keys } satisfies PlanInput, steps, reuseFrom: { diagramIds: [d.id] } });
  void startJob(job.id);
  return job;
}

/** Start planning a push in steps; the user polls the job and reviews its plan. */
export async function startPushPlan(physicalDiagramId: number, keys: string[]) {
  return startPlanJob("push", physicalDiagramId, keys);
}

/** The push plan, worked out in steps, waited for (the older one-request endpoint). */
export async function pushPreviewStepped(physicalDiagramId: number, keys: string[]): Promise<PushPreview> {
  const job = await startPushPlan(physicalDiagramId, keys);
  const done = await waitForJob(job.id);
  if (done.status !== "done" || !done.result) throw new Error(done.message ?? "The architect could not plan the push.");
  return done.result as unknown as PushPreview;
}

async function runPlanStep(job: ArchitectJobRow, step: ArchitectJobStepRow, signal: AbortSignal, note: (m: string) => Promise<void>): Promise<PlanStepResult> {
  const cmp = await compareFor(job.id, job.diagramId!);
  const { ctx } = cmp;
  const want = new Set((step.input as PlanInput).keys);
  const items = cmp.items.filter((i) => want.has(i.key));
  const target = ctx.physicalRow.targetId ? await loadTarget(ctx.physicalRow.targetId) : null;
  if (!target) throw new CompareError("The physical model's target no longer exists.");
  const limits = await requestLimits();
  const medallion = ctx.physicalRow.architecture === "medallion";
  const P = medallion ? await loadDiagramGraph(ctx.physicalRow.id) : ctx.P;
  const pix = new GraphIndex(P);
  const lix = new GraphIndex(ctx.L);
  const system = architectSystem(target, await knowledgePack(target), ctx.physicalRow);
  const summary = await modelSummary(ctx.physicalRow.id, P, Math.round(limits.input * 0.12), pix);
  const digest = await decisionDigest(ctx.physicalRow.id, Math.round(limits.input * 0.08));
  const transforms = medallion ? await transformationContext(ctx.physicalRow, P) : "";
  const transformText = estimateTokens(transforms) < limits.input * 0.1 ? transforms : "(transformations: ask with a lookup for the tables you need)";
  const attempt = async (part: DiffItem[]) => {
    // the tables these differences touch, on both sides (physical tables found by lineage or name)
    const lIds = new Set<number>();
    const pIds = new Set<number>();
    for (const it of part) {
      if (it.logicalEntityId) lIds.add(it.logicalEntityId);
      if (it.physicalEntityId) pIds.add(it.physicalEntityId);
      const lName = it.logical?.entityName ?? (it.kind === "entity" ? it.logical?.name : null);
      const pName = it.physical?.entityName ?? (it.kind === "entity" ? it.physical?.name : null);
      if (lName) { const e = lix.find(lName); if (e) lIds.add(e.id); }
      if (pName) { const e = pix.find(pName); if (e) pIds.add(e.id); }
    }
    for (const e of P.entities) if (e.sourceEntityId && lIds.has(e.sourceEntityId)) pIds.add(e.id);
    for (const id of lIds) for (const e of P.entities) if (e.name.toLowerCase() === lix.byId.get(id)?.name.toLowerCase()) pIds.add(e.id);
    const prompt = `The user changed the LOGICAL model after you converted it and wants to bring these differences into the PHYSICAL model you own. The differences are planned in steps; this step plans ONLY the ${part.length} listed below.

${summary}

${digest}

LOGICAL TABLES THESE DIFFERENCES COME FROM (source of truth):
${lIds.size ? describeGraph(lix.sub(lIds)) : "(none: the differences only remove physical objects)"}

PHYSICAL TABLES THEY TOUCH NOW:
${pIds.size ? describeGraph(pix.sub(pIds)) : "(none yet)"}
${medallion ? `${transformText}
This is a medallion design. The differences were found against the ${(ctx.mirrorLayer ?? "silver").toUpperCase()} layer, which implements the logical model. Apply them to the ${ctx.mirrorLayer ?? "silver"} tables, then carry them through: add or adjust the upstream columns and tables that supply them (bronze${ctx.mirrorLayer === "gold" ? ", silver" : ""}), ${ctx.mirrorLayer === "gold" ? "" : "the gold tables that consume them, "}and the transformations between the layers.
` : ""}
SELECTED DIFFERENCES TO PUSH IN THIS STEP:
${part.map(describeItem).join("\n")}

Apply each difference the way you would have at conversion: physical naming, mapped types for ${target.name}, your earlier modeling approach (dimensional or normalized), and the target's best practices. If a difference should not be carried over as-is (for example the platform does not support it), adapt it and explain why in a decision. Only touch what the selected differences need.
On add_table, add_column columns and add_key/add_index/add_check set "source" to the logical object it comes from ("LogicalEntity", "LogicalEntity.LogicalAttribute" or "LogicalEntity.LogicalKeyName") so lineage is kept.

${LOOKUP_SPEC}

${opsSpecFor(ctx.physicalRow)}

Return JSON:
{"reply":"short Markdown summary for the user of what you will change and why","operations":[...],"decisions":[{"object":"table.column","title":"...","rationale":"...","practice":"... or null"}],"findings":[{"object":"...","severity":"info|warning|critical","message":"...","suggestion":"..."}]}`;
    const r = await askWithLookup<PlanReply>({ system, prompt, maxOutputTokens: limits.output, abortSignal: signal, lookup: (req) => answerLookup(pix, describeGraph, req, Math.round(limits.input * 0.2)) });
    return { reply: r.value, usage: r.usage };
  };
  const out = await splitRun(items, itemLabel, attempt, { onSplit: (n) => void note(`the reply was too long; retrying in smaller steps of ${n} changes`) });
  const missing = [...want].filter((k) => !items.some((i) => i.key === k));
  return {
    replies: out.results.map((r) => r.reply),
    left: [...out.left, ...missing.map((k) => ({ name: k, reason: "This difference no longer exists" }))],
    usage: out.results.reduce<AiUsage>((a, r) => ({ inputTokens: (a.inputTokens ?? 0) + (r.usage.inputTokens ?? 0), outputTokens: (a.outputTokens ?? 0) + (r.usage.outputTokens ?? 0) }), { inputTokens: 0, outputTokens: 0 }),
    keys: items.filter((i) => !out.left.some((l) => l.name === itemLabel(i))).map((i) => i.key),
    splits: out.splits,
  };
}

/** Put the finished steps' plans together into one plan (domain bindings first, needing no architect). */
async function combine(job: ArchitectJobRow, steps: ArchitectJobStepRow[], opts: { onlyUnapplied?: boolean; skipDomain?: boolean } = {}): Promise<{ plan: PushPreview; keys: string[]; total: number; left: CoverageGap[] }> {
  const cmp = await compareFor(job.id, job.diagramId!);
  const all = new Set((job.input as PlanInput).keys);
  const items = cmp.items.filter((i) => all.has(i.key));
  const pEnt = new Map(cmp.ctx.P.entities.map((e) => [e.id, e]));
  const pAttr = new Map(cmp.ctx.P.attributes.map((a) => [a.id, a]));
  const ops: AiOp[] = [];
  const keys: string[] = [];
  for (const it of opts.skipDomain ? [] : items.filter(isDomainOnly)) {
    const a = pAttr.get(it.physical!.id)!;
    ops.push({ op: "bind_domain", table: pEnt.get(a.entityId)!.name, column: a.name, domain: it.props.find((p) => p.prop === "domainId")!.logical as string | null });
    keys.push(it.key);
  }
  const results = steps.filter((s) => (s.status === "done" || s.status === "reused") && s.result && !(opts.onlyUnapplied && s.applied)).map((s) => s.result as unknown as PlanStepResult);
  const replies = results.flatMap((r) => r.replies);
  for (const r of results) keys.push(...r.keys);
  for (const r of replies) ops.push(...(r.operations ?? []).filter((o) => o && typeof o === "object" && typeof o.op === "string"));
  const left: CoverageGap[] = results.flatMap((r) => r.left);
  const planned = new Set(keys);
  for (const s of steps.filter((x) => x.status !== "done" && x.status !== "reused")) {
    for (const k of (s.input as PlanInput).keys) {
      const it = items.find((i) => i.key === k);
      if (it && !planned.has(k)) left.push({ name: itemLabel(it), reason: "Not planned: the architect was stopped before its step" });
    }
  }
  const texts = replies.map((r) => (r.reply ?? "").trim()).filter(Boolean);
  const plan: PushPreview = {
    reply: !texts.length && !replies.length ? "These are domain bindings only, so they are applied directly without the architect." : texts.length > 1 ? texts.map((t, i) => `**Part ${i + 1}.** ${t}`).join("\n\n") : texts[0] ?? "",
    operations: ops.map((op) => ({ op, summary: describeOp(op) })),
    decisions: replies.flatMap((r) => r.decisions ?? []).filter((d) => d && d.title && d.rationale).map((d) => ({ object: String(d.object ?? ""), title: String(d.title), rationale: String(d.rationale), practice: d.practice ?? null })),
    findings: replies
      .flatMap((r) => r.findings ?? [])
      .filter((f) => f && f.message)
      .map((f) => ({ object: String(f.object ?? ""), severity: ["info", "warning", "critical"].includes(f.severity ?? "") ? f.severity! : "info", message: String(f.message), suggestion: f.suggestion ?? null })),
  };
  return { plan, keys, total: items.length, left };
}

registerJobHandler("push", {
  concurrency: CONCURRENCY,
  async run(ctx) {
    return (await runPlanStep(ctx.job, ctx.step, ctx.signal, ctx.note)) as unknown as Record<string, unknown>;
  },
  async finish(job, steps, how) {
    const { plan, keys, total, left } = await combine(job, steps);
    compareCache.delete(job.id);
    const coverage = { unit: "differences", total, covered: keys.length, left, counts: { operations: plan.operations.length, steps: steps.length } };
    return {
      result: { ...plan, keys } as unknown as Record<string, unknown>,
      coverage,
      message: how.stopped ? `Stopped: planned ${keys.length} of ${total} differences. Review and apply what is planned, or continue.` : left.length ? `Planned ${keys.length} of ${total} differences; ${left.length} could not be planned (see coverage).` : `Planned all ${total} differences.`,
    };
  },
  async ended(job) {
    compareCache.delete(job.id);
  },
});

// ---------------- update from the logical model ----------------

/**
 * "Generate physical" for a platform that already has a physical model: plan every logical change it does not have
 * yet in steps, then apply the plan. The diagram is "updating" meanwhile.
 */
export async function startUpdateFromLogical(physicalDiagramId: number): Promise<{ started: boolean; message: string; changes: number }> {
  const row = await getDiagramRow(physicalDiagramId);
  if (!row) throw new CompareError("Diagram not found");
  if (row.status === "updating" || row.status === "converting" || (await runningJob("update", { diagramId: row.id }))) throw new UpdateBusyError("The architect is already working on this physical model.");
  if (row.status !== "ready") throw new CompareError("This physical model did not finish. Delete it and generate it again.");
  const cmp = await compareDiagrams(physicalDiagramId);
  const items = logicalChanges(cmp.items);
  if (!items.length) return { started: false, message: "This physical model already has every change from the logical model.", changes: 0 };
  const keys = items.map((i) => i.key);
  await db.update(diagramsTable).set({ status: "updating", statusMessage: `Bringing in ${keys.length} change${keys.length === 1 ? "" : "s"} from the logical model` }).where(eq(diagramsTable.id, row.id));
  clearStatus(row.id);
  try {
    await startPlanJob("update", physicalDiagramId, keys);
  } catch (err) {
    await db.update(diagramsTable).set({ status: "ready", statusMessage: null }).where(and(eq(diagramsTable.id, row.id), eq(diagramsTable.status, "updating")));
    throw err;
  }
  return { started: true, message: `The architect is bringing ${keys.length} logical change${keys.length === 1 ? "" : "s"} into this physical model.`, changes: keys.length };
}

registerJobHandler("update", {
  concurrency: CONCURRENCY,
  async run(ctx) {
    await db.update(diagramsTable).set({ status: "updating", statusMessage: ctx.step.label }).where(and(eq(diagramsTable.id, ctx.job.diagramId!), eq(diagramsTable.status, "ready")));
    return (await runPlanStep(ctx.job, ctx.step, ctx.signal, ctx.note)) as unknown as Record<string, unknown>;
  },
  async finish(job, steps, how) {
    // a stopped update that is continued applies only the steps not applied before (and the domain bindings once)
    const state = (job.state ?? {}) as { domainApplied?: boolean };
    const { keys, total, left, plan: all } = await combine(job, steps);
    const { plan, keys: fresh } = await combine(job, steps, { onlyUnapplied: true, skipDomain: !!state.domainApplied });
    compareCache.delete(job.id);
    let errors: string[] = [];
    if (fresh.length || plan.operations.length) {
      const r = await pushApply(job.diagramId!, { keys: fresh, operations: plan.operations.map((o) => o.op), decisions: plan.decisions, findings: plan.findings, reply: plan.reply });
      errors = r.errors;
    }
    const done = steps.filter((s) => (s.status === "done" || s.status === "reused") && !s.applied).map((s) => s.id);
    if (done.length) await db.update(architectJobStepsTable).set({ applied: true }).where(inArray(architectJobStepsTable.id, done));
    await updateJob(job.id, { state: { ...state, domainApplied: true } });
    const consistency = steps.length > 1 ? await checkConsistency(job.diagramId!) : 0;
    const coverage = { unit: "logical changes", total, covered: keys.length, left, counts: { operations: all.operations.length, "could not apply": errors.length, steps: steps.length, "consistency findings": consistency } };
    const message = how.stopped
      ? `Stopped: brought in ${keys.length} of ${total} logical changes; the rest stay flagged as out of sync.`
      : errors.length
        ? `Updated from the logical model; some changes could not be applied: ${errors.slice(0, 5).join("; ")}`
        : left.length
          ? `Brought in ${keys.length} of ${total} logical changes; ${left.length} could not be planned (see coverage).`
          : null;
    return { coverage, message };
  },
  async ended(job, status, message) {
    compareCache.delete(job.id);
    const msg = status === "failed" ? `The update from the logical model failed: ${message}` : message;
    await db.update(diagramsTable).set({ status: "ready", statusMessage: msg }).where(and(eq(diagramsTable.id, job.diagramId!), eq(diagramsTable.status, "updating")));
    clearStatus(job.diagramId!);
  },
});

export { getJob };
