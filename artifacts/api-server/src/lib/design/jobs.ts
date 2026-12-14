/**
 * The Kimball logical architect's long runs as durable, stepped jobs:
 * - design: the sources are split into groups of linked source tables sized to the AI model's limits; each step designs
 *   from one group (with the demand those tables can serve, the tables earlier steps designed, every decision and the
 *   user's locked changes), and the steps are merged into one design at the end;
 * - revision: one step, with the affected part of the target in full and the rest as a summary plus lookup;
 * - proposal: new fields and demand items in chunks, each step's updates applied as it finishes.
 */
import { and, eq } from "drizzle-orm";
import { db, designsTable, designAssumptionsTable, type ArchitectJobRow, type ArchitectJobStepRow, type CoverageGap } from "@workspace/db";
import { askJson, estimateTokens, IncompleteReplyError, requestLimits, type AiUsage } from "../ai";
import { loadDiagramGraph, getDiagramRow } from "../modelStore";
import { createJob, registerJobHandler, startJob, stopJob, runningJob, fingerprint, updateJob, type StepPlan } from "../jobs/engine";
import { batchBy, splitRun } from "../jobs/split";
import { GraphIndex, decisionDigest, modelSummary } from "../jobs/context";
import { checkConsistency } from "../consistency";
import { dataBlock, designTables, fieldHandleList, loadDesignInputs, q, type DesignInputs } from "./data";
import { designForPrompt } from "./context";
import { manualPrompt } from "./manual";
import { applyUpdate } from "./updates";
import { applyDesign, applyRevision, ensureDesign, setStatus, system, type DesignResult, type DesignTable, type RevisionResult } from "./run";
import { reviseSpec, styleDef, styleOfModel, type DesignStyleDef, type DesignStyleId } from "./styles";

/** Table fields of the Time series, Document and Key-value styles, merged like the others when steps design the same table. */
const NOSQL_TABLE_FIELDS = ["kind", "time_column", "series_key", "tags", "fields", "retention", "downsampling", "rollup_of", "interval", "access_patterns", "embedding", "kv_table", "partition_key", "sort_key", "key_format", "secondary_indexes"];

const CONCURRENCY = Math.max(1, Number(process.env["ARCHITECT_STEP_CONCURRENCY"]) || 3);
const usageOf = (list: { usage: AiUsage }[]): AiUsage => list.reduce<AiUsage>((a, r) => ({ inputTokens: (a.inputTokens ?? 0) + (r.usage.inputTokens ?? 0), outputTokens: (a.outputTokens ?? 0) + (r.usage.outputTokens ?? 0) }), { inputTokens: 0, outputTokens: 0 });

// ---------------- grouping the sources ----------------

/** Source tables grouped by links and shared demand items (union-find), in file order. */
export function sourceGroups(inp: DesignInputs): number[][] {
  const tables = designTables(inp.idx);
  const ids = tables.map((t) => t.id);
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const join = (a: number, b: number) => {
    if (!parent.has(a) || !parent.has(b)) return;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const l of inp.links) if (l.status !== "rejected") join(l.childTableId, l.parentTableId);
  for (const i of inp.items) {
    const ts = [...new Set(i.bindings.filter((b) => !b.problem).map((b) => b.tableId).filter((t): t is number => t != null))];
    for (let k = 1; k < ts.length; k++) join(ts[0]!, ts[k]!);
  }
  const groups = new Map<number, number[]>();
  for (const id of ids) {
    const r = find(id);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r)!.push(id);
  }
  return [...groups.values()];
}

/** Demand items a set of source tables can serve (and, for the first step, items bound to no table). */
function itemsFor(inp: DesignInputs, tableIds: Set<number>, withUnbound: boolean): number[] {
  return inp.items
    .filter((i) => {
      const ts = i.bindings.filter((b) => !b.problem).map((b) => b.tableId).filter((t): t is number => t != null);
      return ts.length ? ts.some((t) => tableIds.has(t)) : withUnbound;
    })
    .map((i) => i.id);
}

// ---------------- carry-forward ----------------

type Designed = { role: string; grain?: string; from: string[]; cols: string[] };
type DesignState = { tables?: Record<string, Designed>; processes?: string[] };

function carriedDesign(state: DesignState, budget: number): string {
  const entries = Object.entries(state.tables ?? {});
  if (!entries.length) return "";
  const full = entries.map(([n, t]) => `${n} [${t.role}${t.grain ? `; grain=${t.grain}` : ""}] from ${t.from.join(",") || "-"}: ${t.cols.join(", ")}`).join("\n");
  const head = `TABLES EARLIER STEPS ALREADY DESIGNED (${entries.length}). Reuse them by exact name: a conformed dimension is ONE table shared by every fact. To add columns or sources to one, return it with the same name, the same role and only the new columns. Never design the same thing again under another name.`;
  if (estimateTokens(full) <= budget) return `${head}\n${full}`;
  const short = entries.map(([n, t]) => `${n} [${t.role}]`).join(", ");
  return `${head}\n${short}`;
}

function sourceIndexList(inp: DesignInputs, budget: number): string {
  const all = designTables(inp.idx);
  const line = all.map((t) => `T${t.id} ${t.name}`).join(", ");
  if (estimateTokens(line) <= budget) return `ALL SOURCE TABLES (other steps design from the ones not shown in detail here): ${line}`;
  return `There are ${all.length} source tables in all; other steps design from the ones not shown here.`;
}

/** Answer a lookup for source tables by handle, name or field search. */
function sourceLookup(inp: DesignInputs, req: { tables?: unknown; search?: unknown }, budget: number): string {
  const all = designTables(inp.idx);
  const ids = new Set<number>();
  for (const n of Array.isArray(req.tables) ? req.tables : []) {
    const s = String(n).trim();
    const m = /^T(\d+)$/i.exec(s);
    const t = m ? all.find((x) => x.id === Number(m[1])) : all.find((x) => x.name.toLowerCase() === s.toLowerCase() || `${x.schemaName}.${x.name}`.toLowerCase() === s.toLowerCase());
    if (t) ids.add(t.id);
  }
  const term = typeof req.search === "string" ? req.search.trim().toLowerCase() : "";
  if (term) {
    for (const t of all) {
      if (ids.size >= 30) break;
      const hay = [t.name, ...inp.idx.fieldsOf(t.id).map((f) => f.name)].join(" ").toLowerCase();
      if (hay.includes(term)) ids.add(t.id);
    }
  }
  let text = dataBlock(inp, { tables: ids, items: new Set() });
  while (estimateTokens(text) > budget && ids.size > 1) {
    ids.delete([...ids].pop()!);
    text = dataBlock(inp, { tables: ids, items: new Set() });
  }
  return ids.size ? text : "(no source tables matched)";
}

/** Ask with lookups for source tables (the design data uses its own handles). */
async function askDesign<T>(style: DesignStyleDef, prompt: string, maxOutputTokens: number, signal: AbortSignal, inp: DesignInputs, lookupBudget: number): Promise<{ value: T; usage: AiUsage }> {
  const usage: AiUsage = { inputTokens: 0, outputTokens: 0 };
  let p = prompt;
  const sys = await system(style);
  for (let round = 0; ; round++) {
    const { value, reply } = await askJson<T & { lookup?: { tables?: unknown; search?: unknown } }>({ system: sys, prompt: p, maxOutputTokens, abortSignal: signal });
    usage.inputTokens = (usage.inputTokens ?? 0) + (reply.usage.inputTokens ?? 0);
    usage.outputTokens = (usage.outputTokens ?? 0) + (reply.usage.outputTokens ?? 0);
    const lk = (value as { lookup?: { tables?: unknown; search?: unknown } }).lookup;
    if (lk && Object.keys(value as object).length === 1) {
      // a reply that is still only a lookup after the last round is not a design: never treat it as one
      if (round > 3) throw new IncompleteReplyError("unparseable", reply);
      p += round === 3 ? `\n\nYou have used every lookup. Do the original request now with what you have.` : `\n\nLOOKUP RESULT:\n<<<DATA\n${sourceLookup(inp, lk, lookupBudget)}\nDATA>>>\nNow do the original request.`;
      continue;
    }
    return { value: value as T, usage };
  }
}

const LOOKUP_DESIGN = `LOOKUP: you see only part of the sources in detail. If you must see other source tables before deciding (for example to check a key), reply with ONLY {"lookup":{"tables":["T12","customers"],"search":"optional field name"}} and the app sends their detail; then do the original request.`;

// ---------------- design ----------------

type DesignStepResult = { replies: DesignResult[]; left: CoverageGap[]; splits: number; usage: AiUsage; tableIds: number[] };

export async function startDesignJob(modelId: number, diagramId: number, instructions: string, style: DesignStyleId = "star") {
  const inp = await loadDesignInputs(modelId);
  const limits = await requestLimits();
  const outBudget = Math.max(1000, Math.min(Math.round(limits.output * 0.45), 24000));
  const inBudget = Math.max(1500, Math.round(limits.input * 0.3));
  const fieldsOf = (id: number) => inp.idx.fieldsOf(id).filter((f) => f.active).length;
  const detail = (id: number) => estimateTokens(dataBlock(inp, { tables: new Set([id]), items: new Set() })) - 60;
  const weight = (id: number) => Math.max(160 + fieldsOf(id) * 45, Math.round((detail(id) * outBudget) / inBudget));
  const batches = sourceGroups(inp).flatMap((g) => batchBy(g, weight, outBudget, 30));
  const manual = await manualPrompt(modelId);
  const digest = fingerprint(await decisionDigest(diagramId, 1_000_000));
  const steps: StepPlan[] = [];
  batches.forEach((b, i) => {
    const set = new Set(b);
    const items = itemsFor(inp, set, i === 0);
    // the star schema fingerprint is unchanged so finished steps of earlier designs are still reused
    const own = style === "star" ? fingerprint("design", instructions, manual, digest, dataBlock(inp, { tables: set, items: new Set(items) })) : fingerprint("design", style, instructions, manual, digest, dataBlock(inp, { tables: set, items: new Set(items) }));
    const names = b.map((id) => inp.idx.tables.get(id)!.name);
    steps.push({
      label: `Designing from ${names[0]}${b.length > 1 ? ` and ${b.length - 1} linked source table${b.length === 2 ? "" : "s"}` : ""} (step ${i + 1} of ${batches.length})`,
      input: { tableIds: b, itemIds: items },
      fingerprint: i === 0 ? own : fingerprint(own, steps[0]!.fingerprint),
      weight: b.reduce((a, id) => a + 160 + fieldsOf(id) * 45, 0),
    });
  });
  const job = await createJob({ kind: "design", modelId, diagramId, input: { instructions, style }, steps, reuseFrom: { modelId } });
  await setStatus(modelId, "designing", `Designing from ${designTables(inp.idx).length} source tables in ${steps.length} step${steps.length === 1 ? "" : "s"} (about ${Math.max(1, Math.round(job.estimate.seconds / 60))} min)`);
  void startJob(job.id);
  return job;
}

async function runDesignStep(job: ArchitectJobRow, step: ArchitectJobStepRow, signal: AbortSignal, note: (m: string) => Promise<void>): Promise<DesignStepResult> {
  const modelId = job.modelId!;
  const inp = await loadDesignInputs(modelId);
  const limits = await requestLimits();
  const { tableIds, itemIds } = step.input as { tableIds: number[]; itemIds: number[] };
  const live = tableIds.filter((id) => inp.idx.tables.get(id)?.active);
  const instructions = String((job.input as { instructions?: string }).instructions ?? "");
  const style = styleDef((job.input as { style?: string }).style);
  const first = step.ordinal === 0;
  const digest = await decisionDigest(job.diagramId!, Math.round(limits.input * 0.08));
  const carried = carriedDesign(job.state as DesignState, Math.round(limits.input * 0.15));
  const index = sourceIndexList(inp, Math.round(limits.input * 0.05));
  const manual = await manualPrompt(modelId);
  const attempt = async (part: number[]) => {
    const set = new Set(part);
    const items = new Set(itemIds.filter((id) => itemsFor(inp, set, first && part.includes(live[0]!)).includes(id)));
    const prompt = `Design the logical target model. The sources are many, so the design is made in steps: this step designs from ONLY the ${part.length} source table${part.length === 1 ? "" : "s"} shown in detail below and the demand they can serve. Other steps cover the other source tables with the same rules, and the steps are merged into one model.
${instructions ? `\nThe user adds (their own words, follow them where they concern the design):\n${q(instructions, 2000)}\n` : ""}
${manual}
${digest}
${carried}

${index}

<<<DATA
${dataBlock(inp, { tables: set, items })}
DATA>>>

${LOOKUP_DESIGN}

${style.resultSpec}
- For this step: ${style.stepAsk}. Serve the demand items shown where these sources can; list an item in "left_out" only if no source could serve it. "summary" describes only this step.`;
    return askDesign<DesignResult>(style, prompt, limits.output, signal, inp, Math.round(limits.input * 0.2));
  };
  const out = await splitRun(live, (id) => inp.idx.tables.get(id)?.name ?? `T${id}`, attempt, { onSplit: (n) => void note(`the reply was too long; retrying in smaller steps of ${n} source tables`) });
  return { replies: out.results.map((r) => r.value), left: out.left, splits: out.splits, usage: usageOf(out.results), tableIds: live };
}

/** Merge step designs: tables with the same name become one (columns, sources and demand added up). */
export function mergeDesigns(list: DesignResult[]): DesignResult {
  const tables = new Map<string, DesignTable>();
  const rels = new Map<string, NonNullable<DesignResult["relationships"]>[number]>();
  const processes = new Map<string, NonNullable<DesignResult["processes"]>[number]>();
  const areas = new Map<string, { name?: string; description?: string; entities?: string[] }>();
  const out: DesignResult = { summary: "", processes: [], subject_areas: [], tables: [], relationships: [], assumptions: [], left_out: [], decisions: [], findings: [] };
  const summaries: string[] = [];
  for (const r of list) {
    if (r.summary) summaries.push(r.summary.trim());
    for (const p of r.processes ?? []) if (p?.name && !processes.has(p.name.toLowerCase())) processes.set(p.name.toLowerCase(), p);
    for (const a of r.subject_areas ?? []) {
      if (!a?.name) continue;
      const k = a.name.trim().toLowerCase();
      const have = areas.get(k);
      if (!have) areas.set(k, { ...a, entities: [...(a.entities ?? [])] });
      else {
        have.entities = [...new Set([...(have.entities ?? []), ...(a.entities ?? [])])];
        have.description ||= a.description;
      }
    }
    for (const t of r.tables ?? []) {
      if (!t?.name) continue;
      const k = t.name.trim().toLowerCase();
      const have = tables.get(k);
      if (!have) {
        tables.set(k, { ...t, columns: [...(t.columns ?? [])], lineage: t.lineage ? { ...t.lineage } : undefined });
        continue;
      }
      const cols = new Set((have.columns ?? []).map((c) => c.name.toLowerCase()));
      for (const c of t.columns ?? []) {
        if (!c?.name) continue;
        if (cols.has(c.name.toLowerCase())) {
          const hc = have.columns!.find((x) => x.name.toLowerCase() === c.name.toLowerCase())!;
          hc.from = [...new Set([...(hc.from ?? []), ...(c.from ?? [])])];
          hc.serves = [...new Set([...(hc.serves ?? []), ...(c.serves ?? [])])];
          continue;
        }
        cols.add(c.name.toLowerCase());
        have.columns!.push(c);
      }
      const hl = (have.lineage ??= {});
      const tl = t.lineage ?? {};
      hl.from = [...new Set([...(hl.from ?? []), ...(tl.from ?? [])])];
      hl.joins = [...(hl.joins ?? []), ...(tl.joins ?? [])];
      hl.filters = [...(hl.filters ?? []), ...(tl.filters ?? [])];
      hl.serves = [...new Set([...(hl.serves ?? []), ...(tl.serves ?? [])])];
      if (tl.notes && !(hl.notes ?? "").includes(tl.notes)) hl.notes = [hl.notes, tl.notes].filter(Boolean).join(" ");
      have.grain ??= t.grain;
      have.history ??= t.history;
      have.zone ??= t.zone;
      have.format ??= t.format;
      have.partition_by ??= t.partition_by;
      have.schema_on_read ??= t.schema_on_read;
      have.merge_keys ??= t.merge_keys;
      have.consumers ??= t.consumers;
      for (const k of NOSQL_TABLE_FIELDS) (have as Record<string, unknown>)[k] ??= (t as Record<string, unknown>)[k];
      have.subject_area ??= t.subject_area;
      if (t.keys?.length) {
        const sig = (k: { columns?: string[] }) => (k.columns ?? []).map((c) => c.toLowerCase()).join(",");
        const seen = new Set((have.keys ?? []).map(sig));
        have.keys = [...(have.keys ?? []), ...t.keys.filter((k) => !seen.has(sig(k)))];
      }
      have.definition ||= t.definition;
    }
    for (const r2 of r.relationships ?? []) {
      if (!r2?.parent || !r2.child) continue;
      const k = `${r2.parent.toLowerCase()}>${r2.child.toLowerCase()}>${JSON.stringify(r2.columns ?? [])}`;
      if (!rels.has(k)) rels.set(k, r2);
    }
    out.assumptions!.push(...(r.assumptions ?? []));
    out.left_out!.push(...(r.left_out ?? []));
    out.decisions!.push(...(r.decisions ?? []));
    out.findings!.push(...(r.findings ?? []));
  }
  out.tables = [...tables.values()];
  out.relationships = [...rels.values()];
  out.processes = [...processes.values()];
  out.subject_areas = [...areas.values()];
  // an item one step could not serve but another step serves is not left out
  const served = new Set(out.tables.flatMap((t) => [...(t.lineage?.serves ?? []), ...(t.columns ?? []).flatMap((c) => c.serves ?? [])]).map((s) => String(s).toUpperCase()));
  const seenLeft = new Set<string>();
  out.left_out = out.left_out!.filter((l) => {
    const k = String(l.item ?? "").toUpperCase();
    if (!k || served.has(k) || seenLeft.has(k)) return false;
    seenLeft.add(k);
    return true;
  });
  out.summary = summaries.length <= 1 ? summaries[0] ?? "" : `${summaries[0]}\n\n_Designed in ${list.length} steps; the later steps added: ${out.tables.length} tables in all._`;
  return out;
}

registerJobHandler("design", {
  concurrency: CONCURRENCY,
  async run(ctx) {
    await setStatus(ctx.job.modelId!, "designing", ctx.step.label);
    return (await runDesignStep(ctx.job, ctx.step, ctx.signal, ctx.note)) as unknown as Record<string, unknown>;
  },
  async apply(job, _step, raw) {
    const r = raw as unknown as DesignStepResult;
    const state = (job.state ?? {}) as DesignState;
    const tables = { ...(state.tables ?? {}) };
    for (const t of mergeDesigns(r.replies).tables ?? []) {
      const prev = tables[t.name];
      const cols = (t.columns ?? []).map((c) => `${c.name}${c.pk ? " PK" : ""}`);
      tables[t.name] = { role: t.role ?? prev?.role ?? "entity", grain: t.grain ?? prev?.grain, from: [...new Set([...(prev?.from ?? []), ...(t.lineage?.from ?? [])])], cols: [...new Set([...(prev?.cols ?? []), ...cols])].slice(0, 14) };
    }
    await updateJob(job.id, { state: { ...state, tables } });
  },
  async finish(job, steps, how) {
    const modelId = job.modelId!;
    const results = steps.filter((s) => (s.status === "done" || s.status === "reused") && s.result).map((s) => s.result as unknown as DesignStepResult);
    const merged = mergeDesigns(results.flatMap((r) => r.replies));
    const inp = await loadDesignInputs(modelId);
    const all = designTables(inp.idx);
    if (!merged.tables?.length) {
      if (how.stopped) return { message: "You stopped the architect before any step finished; the model was not changed.", coverage: { unit: "source tables", total: all.length, covered: 0, left: [] } };
      throw new Error("The architect did not return a usable design. Try again.");
    }
    const [row] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (row?.status !== "designing") return { message: "The design was replaced or cancelled meanwhile." };
    await applyDesign(modelId, merged, { replace: true, style: styleDef((job.input as { style?: string }).style).id });
    const { diagram } = await ensureDesign(modelId);
    const consistency = await checkConsistency(diagram.id);
    const g = await loadDiagramGraph(diagram.id);
    const used = new Set(g.entities.flatMap((e) => e.lineage?.sourceTableIds ?? []));
    const left: CoverageGap[] = [];
    const leftNames = new Set<string>();
    for (const r of results) for (const l of r.left) if (!leftNames.has(l.name)) (leftNames.add(l.name), left.push(l));
    const notRun = new Set(steps.filter((s) => s.status !== "done" && s.status !== "reused").flatMap((s) => (s.input as { tableIds?: number[] }).tableIds ?? []));
    for (const t of all) {
      if (used.has(t.id) || leftNames.has(t.name)) continue;
      left.push({ name: t.name, reason: notRun.has(t.id) ? "Not designed yet: the architect was stopped before its step" : "No table in the design is built from it" });
    }
    const outItems = await db.select().from(designAssumptionsTable).where(and(eq(designAssumptionsTable.modelId, modelId), eq(designAssumptionsTable.kind, "left_out"), eq(designAssumptionsTable.status, "active")));
    const coverage = {
      unit: "source tables",
      total: all.length,
      covered: all.filter((t) => used.has(t.id)).length,
      left,
      counts: { "logical tables": g.entities.length, relationships: g.relationships.length, "demand items": inp.items.length, "demand items left out": outItems.length, steps: steps.length, "consistency findings": consistency },
    };
    const message = how.stopped
      ? `Stopped: designed from ${coverage.covered} of ${coverage.total} source tables. Continue to design from the rest.`
      : `Designed ${g.entities.length} tables from ${coverage.covered} of ${coverage.total} source tables${left.length ? `; ${left.length} not used (see coverage)` : ""}.`;
    await setStatus(modelId, "ready", how.stopped || left.length || consistency ? message : null);
    return { coverage, message };
  },
  async ended(job, status, message) {
    const modelId = job.modelId!;
    if (status === "failed") await setStatus(modelId, "failed", message, "designing");
    if (status === "stopped") {
      const [row] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
      if (row?.status === "designing") await setStatus(modelId, row.designedAt ? "ready" : "cancelled", message ?? "You cancelled the architect.");
    }
  },
});

// ---------------- revision ----------------

type RevisionInput = { assumptionId: number; instead: string | null };

export async function startRevisionJob(modelId: number, diagramId: number, assumptionId: number, instead: string | null) {
  const job = await createJob({
    kind: "revision",
    modelId,
    diagramId,
    input: { assumptionId, instead } satisfies RevisionInput,
    // a revision depends on the whole target as it is now, so it is never reused
    steps: [{ label: "Working out what the change affects", input: {}, fingerprint: fingerprint("revision", assumptionId, instead, Date.now()), weight: 3000 }],
  });
  void startJob(job.id);
  return job;
}

async function revisionPrompt(modelId: number, diagramId: number, a: typeof designAssumptionsTable.$inferSelect, instead: string | null, focused: boolean, budget: number) {
  const inp = await loadDesignInputs(modelId);
  const style = await styleOfModel(modelId);
  const g = await loadDiagramGraph(diagramId);
  const shaped = g.entities.filter((e) => a.affects.entityIds.includes(e.id)).map((e) => e.name);
  let target: string;
  let data: string;
  if (!focused) {
    target = await designForPrompt(diagramId);
    data = dataBlock(inp);
  } else {
    const ix = new GraphIndex(g);
    const concerned = new Set(a.affects.sourceTableIds);
    const ids = new Set(a.affects.entityIds);
    for (const e of g.entities) if ((e.lineage?.sourceTableIds ?? []).some((t) => concerned.has(t))) ids.add(e.id);
    for (const id of [...ids]) for (const r of ix.relsOf.get(id) ?? []) (ids.add(r.parentEntityId), ids.add(r.childEntityId));
    const tables = new Set([...concerned, ...g.entities.filter((e) => ids.has(e.id)).flatMap((e) => e.lineage?.sourceTableIds ?? [])]);
    const items = new Set([...a.affects.demandItemIds, ...g.entities.filter((e) => ids.has(e.id)).flatMap((e) => e.lineage?.demandItemIds ?? [])]);
    target = `${await modelSummary(diagramId, g, Math.round(budget * 0.15), ix)}\n\nTHE PART OF THE TARGET THIS CHANGE CONCERNS (full detail):\n${await designForPrompt(diagramId, ids)}`;
    data = dataBlock(inp, { tables, items });
  }
  return `You designed the target below. The user ${instead ? "wants a different assumption" : "reversed one of your assumptions"}.

ASSUMPTION (${a.kind}): ${q(a.title, 400)}
Why you made it: ${q(a.reason, 600)}
Tables it shaped: ${shaped.join(", ") || "(none recorded)"}
Demand items it concerns: ${a.affects.demandItemIds.map((x) => `D${x}`).join(", ") || "-"}
Sources it concerns: ${a.affects.sourceTableIds.map((x) => `T${x}`).join(", ") || "-"}
${instead ? `The user says to assume instead (their words):\n${q(instead, 2000)}` : "Do the opposite of this assumption: for a merge, keep the sources apart as separate target tables; for an interpretation, take the other reading; for a left-out item, serve it."}

Change the target to match, keeping everything else.

CURRENT TARGET (field handles F<id>, items D<id>):
${target}
${await manualPrompt(modelId)}
${await decisionDigest(diagramId, Math.round(budget * 0.08))}
<<<DATA
${data}
DATA>>>
${focused ? `\n${LOOKUP_DESIGN}\n` : ""}
${reviseSpec(style)}`;
}

registerJobHandler("revision", {
  async run(ctx) {
    const modelId = ctx.job.modelId!;
    const { assumptionId, instead } = ctx.job.input as RevisionInput;
    const [a] = await db.select().from(designAssumptionsTable).where(eq(designAssumptionsTable.id, assumptionId));
    if (!a) throw new Error("The assumption no longer exists.");
    await setStatus(modelId, "revising", "Working out what the change affects");
    const limits = await requestLimits();
    const inp = await loadDesignInputs(modelId);
    const style = await styleOfModel(modelId);
    const full = await revisionPrompt(modelId, ctx.job.diagramId!, a, instead, false, limits.input);
    const tooBig = estimateTokens(full) > limits.input * 0.6;
    try {
      const r = await askDesign<RevisionResult>(style, tooBig ? await revisionPrompt(modelId, ctx.job.diagramId!, a, instead, true, limits.input) : full, limits.output, ctx.signal, inp, Math.round(limits.input * 0.2));
      return { revision: r.value, usage: r.usage };
    } catch (err) {
      if (!(err instanceof IncompleteReplyError) || tooBig) throw err;
      await ctx.note("the reply was cut off; retrying with only the part of the model the change concerns");
      const r = await askDesign<RevisionResult>(style, await revisionPrompt(modelId, ctx.job.diagramId!, a, instead, true, limits.input), limits.output, ctx.signal, inp, Math.round(limits.input * 0.2));
      return { revision: r.value, usage: r.usage };
    }
  },
  async finish(job, steps, how) {
    const modelId = job.modelId!;
    const step = steps[0];
    if (!step || step.status !== "done" || !step.result) return { message: how.stopped ? "You cancelled the architect." : "The change did not finish." };
    const { assumptionId, instead } = job.input as RevisionInput;
    const [a] = await db.select().from(designAssumptionsTable).where(eq(designAssumptionsTable.id, assumptionId));
    const [row] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (!a || row?.status !== "revising") return { message: "The design changed meanwhile; the revision was not applied." };
    const d = (await getDiagramRow(job.diagramId!))!;
    await applyRevision(modelId, d, a, instead, (step.result as { revision: RevisionResult }).revision);
    const g = await loadDiagramGraph(d.id);
    return { message: "Revised.", coverage: { unit: "logical tables", total: g.entities.length, covered: g.entities.length, left: [] } };
  },
  async ended(job, status, message) {
    if (status === "failed") await setStatus(job.modelId!, "ready", `The change failed: ${message}`, "revising");
    if (status === "stopped") await setStatus(job.modelId!, "ready", "You cancelled the architect.", "revising");
  },
});

// ---------------- proposals ----------------

type ProposalStepResult = { proposals: { title?: string; reason?: string; operations?: unknown[] }[]; left: CoverageGap[]; leftHandles?: string[]; usage: AiUsage; fieldIds: number[]; itemIds: number[] };

export async function startProposalJob(modelId: number, diagramId: number, fieldIds: number[], itemIds: number[]) {
  const limits = await requestLimits();
  const handles = [...fieldIds.map((id) => ({ kind: "F" as const, id })), ...itemIds.map((id) => ({ kind: "D" as const, id }))];
  const perStep = Math.max(5, Math.round((limits.output * 0.45) / 250));
  const batches = batchBy(handles, () => 1, perStep);
  const steps: StepPlan[] = batches.map((b, i) => ({
    label: `Working in ${b.length} new field${b.length === 1 ? "" : "s"} or demand item${b.length === 1 ? "" : "s"} (step ${i + 1} of ${batches.length})`,
    input: { fieldIds: b.filter((h) => h.kind === "F").map((h) => h.id), itemIds: b.filter((h) => h.kind === "D").map((h) => h.id) },
    fingerprint: fingerprint("proposal", diagramId, b, Date.now()),
    weight: b.length * 250,
  }));
  const job = await createJob({ kind: "proposal", modelId, diagramId, steps });
  void startJob(job.id);
  return job;
}

async function proposalPrompt(modelId: number, diagramId: number, inp: DesignInputs, fieldIds: number[], itemIds: number[], budget: number) {
  const g = await loadDiagramGraph(diagramId);
  const style = await styleOfModel(modelId);
  const items = inp.items.filter((i) => itemIds.includes(i.id));
  const fullTarget = await designForPrompt(diagramId);
  const fullData = dataBlock(inp);
  let target = fullTarget;
  let data = fullData;
  let lookup = "";
  if (estimateTokens(fullTarget + fullData) > budget * 0.5) {
    const srcTables = new Set([...fieldIds.map((id) => inp.idx.fields.get(id)?.sourceTableId).filter((x): x is number => !!x), ...items.flatMap((i) => i.bindings.map((b) => b.tableId)).filter((t): t is number => t != null)]);
    for (const l of inp.links) if (srcTables.has(l.childTableId) || srcTables.has(l.parentTableId)) (srcTables.add(l.childTableId), srcTables.add(l.parentTableId));
    const ids = new Set(g.entities.filter((e) => (e.lineage?.sourceTableIds ?? []).some((t) => srcTables.has(t))).map((e) => e.id));
    const ix = new GraphIndex(g);
    for (const id of [...ids]) for (const r of ix.relsOf.get(id) ?? []) (ids.add(r.parentEntityId), ids.add(r.childEntityId));
    target = `${await modelSummary(diagramId, g, Math.round(budget * 0.15), ix)}\n\nTARGET TABLES BUILT FROM THE SOURCES CONCERNED (full detail):\n${await designForPrompt(diagramId, ids)}`;
    data = dataBlock(inp, { tables: srcTables, items: new Set(itemIds) });
    lookup = LOOKUP_DESIGN;
  }
  return `Sources or demand changed after you designed the target below. Update the target for what is new. Each update you return is applied at once and flagged for the user, who accepts or undoes it, so make each one a coherent change with a clear title (e.g. ${style.updateExamples}). Never rename or remove anything the user edited; only add or adjust what the new data needs. If nothing needs to change, return no proposals.

NEW SOURCE FIELDS: ${fieldHandleList(inp.idx, fieldIds) || "(none)"}
NEW DEMAND ITEMS: ${items.map((i) => `D${i.id}`).join(", ") || "(none)"}

CURRENT TARGET:
${target}
${await manualPrompt(modelId)}
${await decisionDigest(diagramId, Math.round(budget * 0.08))}
<<<DATA
${data}
DATA>>>
${lookup}
Return JSON: {"proposals":[{"title":"short","reason":"why","operations":[...]}]}
${reviseSpec(style).split("\n").slice(5).join("\n")}`;
}

registerJobHandler("proposal", {
  async run(ctx) {
    const modelId = ctx.job.modelId!;
    await setStatus(modelId, "proposing", ctx.step.label);
    const limits = await requestLimits();
    const inp = await loadDesignInputs(modelId);
    const { fieldIds, itemIds } = ctx.step.input as { fieldIds: number[]; itemIds: number[] };
    const handles = [...fieldIds.map((id) => `F${id}`), ...itemIds.map((id) => `D${id}`)];
    const out = await splitRun(
      handles,
      (h) => (h.startsWith("F") ? `field ${inp.idx.fields.get(Number(h.slice(1)))?.name ?? h}` : `demand item ${inp.items.find((i) => i.id === Number(h.slice(1)))?.name ?? h}`),
      async (part) => {
        const f = part.filter((h) => h.startsWith("F")).map((h) => Number(h.slice(1)));
        const it = part.filter((h) => h.startsWith("D")).map((h) => Number(h.slice(1)));
        return askDesign<{ proposals?: ProposalStepResult["proposals"] }>(await styleOfModel(modelId), await proposalPrompt(modelId, ctx.job.diagramId!, inp, f, it, limits.input), limits.output, ctx.signal, inp, Math.round(limits.input * 0.2));
      },
    );
    return { proposals: out.results.flatMap((r) => r.value.proposals ?? []), left: out.left, leftHandles: out.leftItems, usage: usageOf(out.results), fieldIds, itemIds } satisfies ProposalStepResult as unknown as Record<string, unknown>;
  },
  async apply(job, _step, raw) {
    const r = raw as unknown as ProposalStepResult;
    const modelId = job.modelId!;
    for (const p of r.proposals.filter((x) => x.title && x.operations?.length)) {
      await applyUpdate(modelId, job.diagramId!, { title: p.title!, reason: p.reason ?? "", operations: p.operations as never, trigger: { fieldIds: r.fieldIds, itemIds: r.itemIds } });
    }
    // what could not be worked in stays new, so the next update tries it again
    const notDone = new Set(r.leftHandles ?? []);
    const fieldIds = r.fieldIds.filter((id) => !notDone.has(`F${id}`));
    const itemIds = r.itemIds.filter((id) => !notDone.has(`D${id}`));
    const [d] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (d) {
      await db
        .update(designsTable)
        .set({ knownFieldIds: [...new Set([...d.knownFieldIds, ...fieldIds])], knownItemIds: [...new Set([...d.knownItemIds, ...itemIds])] })
        .where(eq(designsTable.modelId, modelId));
    }
  },
  async finish(job, steps, how) {
    const results = steps.filter((s) => (s.status === "done" || s.status === "reused") && s.result).map((s) => s.result as unknown as ProposalStepResult);
    const total = steps.reduce((a, s) => a + ((s.input as { fieldIds: number[] }).fieldIds.length + (s.input as { itemIds: number[] }).itemIds.length), 0);
    const covered = results.reduce((a, r) => a + r.fieldIds.length + r.itemIds.length, 0) - results.reduce((a, r) => a + r.left.length, 0);
    const left = results.flatMap((r) => r.left);
    const n = results.reduce((a, r) => a + r.proposals.length, 0);
    const message = how.stopped ? `Stopped after ${n} update${n === 1 ? "" : "s"}; ${total - covered} new field(s) or item(s) not worked in yet.` : left.length ? `${left.length} new field(s) or item(s) could not be worked in (see coverage).` : null;
    await setStatus(job.modelId!, "ready", message, "proposing");
    return { message, coverage: { unit: "new fields and demand items", total, covered, left, counts: { updates: n } } };
  },
  async ended(job, status, message) {
    if (status === "failed") await setStatus(job.modelId!, "ready", `Could not update the model: ${message}`, "proposing");
    if (status === "stopped") await setStatus(job.modelId!, "ready", message ?? "You cancelled the architect.", "proposing");
  },
});

/** Stop whichever design job is running on the model. */
export async function stopDesignJobs(modelId: number): Promise<boolean> {
  let any = false;
  for (const kind of ["design", "revision", "proposal"] as const) {
    const j = await runningJob(kind, { modelId });
    if (j) {
      any = true;
      await stopJob(j.id, { wait: false });
    }
  }
  return any;
}
