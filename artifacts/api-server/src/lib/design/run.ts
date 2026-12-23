import { applyManualLinks } from "./manualLinks";
/**
 * The architect designs the logical target from all sources and all demand, revises it when the user reverses an
 * assumption, and proposes (never applies) changes when sources or demand change later.
 */
import { and, eq, inArray } from "drizzle-orm";
import {
  db,
  diagramsTable,
  entitiesTable,
  attributesTable,
  designsTable,
  designAssumptionsTable,
  designProposalsTable,
  type DesignProcess,
  type AssumptionAffects,
  type DiagramRow,
} from "@workspace/db";
import { complete, extractJson, isConfigured, loadAiSettings, describeAiError } from "../ai";
import { applyOperations, addMessage, logicalArchitectSystem, saveDecisions, saveArchitectFindings, type AiOp, type AiDecision, type AiFinding } from "../architect";
import { loadDiagramGraph, deleteEntity, notManual } from "../modelStore";
import { manualPrompt, protectManual, replayManual } from "./manual";
import { autoLayout, setPositions } from "../persist";
import { runLint } from "../lint";
import { logger } from "../logger";
import { loadDesignInputs, dataBlock, Resolver, fieldHandleList, q, type AiTableLineage, type AiColumnLineage, type DesignInputs } from "./data";
import { syncLineageFindings, logicalDiagramOf } from "./problems";
import { DATA_RULE, designForPrompt } from "./context";
import { DEFAULT_STYLE, designTask, isDesignStyle, reviseSpec, styleDef, type DesignStyleDef, type DesignStyleId } from "./styles";
import { normalizeZone, zonesOf } from "./zones";

export { DesignError } from "./errors";
import { DesignError } from "./errors";
import { applyUpdate } from "./updates";
import { syncSourceSwaps, swapExtras } from "./swap";

// ---------------- result format ----------------

export type DesignColumn = { name: string; type: string; pk?: boolean; nullable?: boolean; unique?: boolean; definition?: string } & AiColumnLineage;
export type DesignKey = { name?: string; columns?: string[] };
export type DesignTable = {
  name: string;
  role?: string;
  /** OLTP: the subject area the entity belongs to. */
  subject_area?: string;
  /** OLTP: unique (alternate) keys, e.g. the natural key. */
  keys?: DesignKey[];
  definition?: string;
  grain?: string;
  history?: string;
  process?: string;
  /** Lakehouse (raw|cleaned|serving) and Data lake (raw|curated): the zone or layer of the table. */
  zone?: string;
  /** Data lake: file format of the dataset. */
  format?: string;
  /** Lakehouse and Data lake: partition columns. */
  partition_by?: string | string[];
  /** Data lake: how raw files are read and typed. */
  schema_on_read?: string;
  /** Lakehouse: the columns an upsert matches on. */
  merge_keys?: string | string[];
  /** Lakehouse serving tables: who reads them. */
  consumers?: string | string[];
  /** Time series: measurement | rollup | series. */
  kind?: string;
  /** Time series: the time column, series key, tag and field columns, retention, downsampling, rolled-up measurement and interval. */
  time_column?: string;
  series_key?: string | string[];
  tags?: string | string[];
  fields?: string | string[];
  retention?: string;
  downsampling?: string;
  rollup_of?: string;
  interval?: string;
  /** Document and Key-value: the reads and writes the table serves. */
  access_patterns?: string | string[];
  /** Document: what is embedded and what is referenced, and why. */
  embedding?: string;
  /** Key-value: the table the items live in, key formats and secondary indexes. */
  kv_table?: string;
  partition_key?: string;
  sort_key?: string;
  key_format?: string;
  secondary_indexes?: string | string[];
  lineage?: AiTableLineage;
  columns?: DesignColumn[];
};
export type DesignAssumption = { kind?: string; title?: string; reason?: string; tables?: string[]; columns?: string[]; items?: string[]; sources?: string[] };
export type DesignResult = {
  summary?: string;
  processes?: { name?: string; grain?: string; fact?: string; description?: string }[];
  /** OLTP: entities grouped by subject area. */
  subject_areas?: { name?: string; description?: string; entities?: string[] }[];
  tables?: DesignTable[];
  relationships?: { parent: string; child: string; columns?: [string, string][]; cardinality?: string; identifying?: boolean; parentOptional?: boolean }[];
  assumptions?: DesignAssumption[];
  left_out?: { item?: string; reason?: string }[];
  decisions?: AiDecision[];
  findings?: AiFinding[];
};

/** The logical architect of a design style (persona and practices editable in Settings) with the design task. */
export function system(style: DesignStyleDef = styleDef(DEFAULT_STYLE)) {
  return logicalArchitectSystem(designTask(style), style.architectId, style.persona);
}

/** The Star schema result format (the default style). Each style has its own in styles.ts. */
export const RESULT_SPEC = styleDef("star").resultSpec;

// ---------------- running state ----------------

export async function ensureDesign(modelId: number) {
  const d = await logicalDiagramOf(modelId);
  const diagram = d ?? (await db.insert(diagramsTable).values({ modelId, kind: "logical", name: "Logical Model" }).returning())[0]!;
  const [row] = await db.insert(designsTable).values({ modelId, diagramId: diagram.id }).onConflictDoNothing().returning();
  const design = row ?? (await db.select().from(designsTable).where(eq(designsTable.modelId, modelId)))[0]!;
  if (design.diagramId !== diagram.id) await db.update(designsTable).set({ diagramId: diagram.id }).where(eq(designsTable.id, design.id));
  return { design: { ...design, diagramId: diagram.id }, diagram };
}

export async function setStatus(modelId: number, status: string, statusMessage: string | null, onlyIf?: string) {
  const where = onlyIf ? and(eq(designsTable.modelId, modelId), eq(designsTable.status, onlyIf)) : eq(designsTable.modelId, modelId);
  const rows = await db.update(designsTable).set({ status, statusMessage }).where(where).returning({ id: designsTable.id });
  return rows.length > 0;
}

export const BUSY = ["designing", "revising", "proposing"];

/** Start a design in the background. A logical diagram that already has tables is only replaced when the user says so. */
export async function startDesign(modelId: number, opts: { instructions?: string; replace?: boolean; update?: boolean; style?: string } = {}) {
  if (opts.style !== undefined && !isDesignStyle(opts.style)) throw new DesignError(400, `Unknown design style "${opts.style}".`);
  if (!isConfigured(await loadAiSettings())) throw new DesignError(400, "The AI provider is not configured. Open Settings to set it up.");
  const { design, diagram } = await ensureDesign(modelId);
  if (BUSY.includes(design.status)) throw new DesignError(409, "The architect is already working on this design.");
  const inp = await loadDesignInputs(modelId);
  if (![...inp.idx.tables.values()].some((t) => t.active)) throw new DesignError(400, "Add at least one source or demand file before asking for a design.");
  const g = await loadDiagramGraph(diagram.id);
  const style: DesignStyleId = (opts.style as DesignStyleId | undefined) ?? (styleDef(design.style).id);
  // a different style is a different model: it is only made by designing from scratch
  if (opts.update && !opts.replace && design.designedAt && g.entities.length && style !== styleDef(design.style).id)
    throw new DesignError(409, `The logical model is a ${styleDef(design.style).label} design. Redesign it from scratch to change it to ${styleDef(style).label}.`);
  // Update: a design exists, so only what is new in the sources and demand is worked in (flagged for review).
  if (opts.update && !opts.replace && design.designedAt && g.entities.length) {
    const r = await proposeForChanges(modelId, { ai: true, manualLinks: true });
    if (!r.updates && !r.pendingAi) await setStatus(modelId, "ready", "The logical model is up to date: nothing in the sources or demand is new since it was designed.");
    else if (!r.pendingAi) await setStatus(modelId, "ready", `Worked in ${r.updates} update${r.updates === 1 ? "" : "s"} from the sources. Review them under Changes.`);
    return;
  }
  if (g.entities.length && !opts.replace) throw new DesignError(409, `The logical model already has ${g.entities.length} tables. Confirm that the design should replace them.`);
  await setStatus(modelId, "designing", "Reading the sources and demand");
  const { startDesignJob } = await import("./jobs");
  return startDesignJob(modelId, diagram.id, opts.instructions ?? "", style);
}

/** Stop the architect: finished steps are kept and pulled together. */
export async function cancelDesign(modelId: number): Promise<boolean> {
  const [row] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
  if (!row || !BUSY.includes(row.status)) return false;
  const { stopDesignJobs } = await import("./jobs");
  if (!(await stopDesignJobs(modelId))) await setStatus(modelId, row.designedAt ? "ready" : "cancelled", "You cancelled the architect.");
  return true;
}

// ---------------- applying a design ----------------

function tableOps(t: DesignTable, style: DesignStyleDef, areaOf: Map<string, string>): AiOp {
  // lake styles: whatever lands raw is a staging dataset (landed as-is, no key), and a staging dataset lands raw
  const zone = normalizeZone(style.id, t.zone) ?? (t.role === "staging" && zonesOf(style.id).length ? "raw" : null);
  let role = zone === "raw" ? "staging" : style.roles.includes(t.role ?? "") && t.role !== "staging" ? t.role! : "entity";
  // time series: a measurement or rollup without a usable role is a fact, a series table a reference
  if (style.id === "timeseries" && !style.roles.includes(t.role ?? "")) role = String(t.kind ?? "").trim().toLowerCase() === "series" ? "reference" : "fact";
  const options: Record<string, string> = {};
  for (const [field, key] of style.optionFields) {
    const raw = (t as Record<string, unknown>)[field];
    const v = Array.isArray(raw) ? raw.map(String).join(", ") : typeof raw === "string" ? raw.trim() : "";
    if (field === "zone") {
      if (zone) options[key] = zone;
    } else if (v) options[key] = style.id === "star" ? (raw as string) : v;
  }
  const area = t.subject_area?.trim() || areaOf.get(t.name.trim().toLowerCase());
  if (area) options.subjectArea = area;
  return {
    op: "add_table",
    table: t.name,
    role,
    definition: t.definition ?? "",
    options,
    lineage: t.lineage ?? {},
    columns: (t.columns ?? []).map((c) => ({ ...c, type: c.type || "String(255)", from: c.from ?? [], expression: c.expression ?? "", serves: c.serves ?? [] })),
  };
}

/** Unique keys a table declares (OLTP natural keys), added once its columns exist. */
function keyOps(t: DesignTable): AiOp[] {
  return (t.keys ?? [])
    .filter((k) => k?.columns?.length)
    .map((k) => ({ op: "add_key" as const, table: t.name, name: k.name || `ak_${t.name}_${k.columns!.join("_")}`, columns: k.columns! }));
}

function relOps(rels: DesignResult["relationships"]): AiOp[] {
  return (rels ?? []).map((r) => ({ op: "add_relationship" as const, parent: r.parent, child: r.child, columns: r.columns, cardinality: r.cardinality, identifying: r.identifying ?? false, parentOptional: r.parentOptional ?? false }));
}

/** Turn an assumption from the AI into ids, using the current diagram and handles. */
async function assumptionRows(modelId: number, diagramId: number, res: Resolver, list: DesignAssumption[], leftOut: DesignResult["left_out"]) {
  const g = await loadDiagramGraph(diagramId);
  const ent = (n: string) => g.entities.find((e) => e.name.toLowerCase() === n.trim().toLowerCase());
  const rows: (typeof designAssumptionsTable.$inferInsert)[] = [];
  for (const a of list) {
    if (!a.title) continue;
    const affects: AssumptionAffects = {
      entityIds: [...new Set((a.tables ?? []).map((n) => ent(n)?.id).filter((x): x is number => !!x))],
      attributeIds: (a.columns ?? []).map((c) => {
        const [tn, cn] = c.split(".");
        const e = tn ? ent(tn) : undefined;
        return e && cn ? g.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === cn.toLowerCase())?.id : undefined;
      }).filter((x): x is number => !!x),
      demandItemIds: (a.items ?? []).map((h) => res.item(h)).filter((x): x is number => !!x),
      sourceTableIds: (a.sources ?? []).map((h) => res.table(h)).filter((x): x is number => !!x),
    };
    for (const id of affects.attributeIds) {
      const eid = g.attributes.find((x) => x.id === id)?.entityId;
      if (eid && !affects.entityIds.includes(eid)) affects.entityIds.push(eid);
    }
    const kind = ["merge", "interpretation", "other"].includes(a.kind ?? "") ? a.kind! : "other";
    rows.push({ modelId, kind, title: a.title, reason: a.reason ?? "", affects });
  }
  for (const l of leftOut ?? []) {
    const id = res.item(l.item);
    if (!id) continue;
    const it = res.inp.items.find((i) => i.id === id)!;
    rows.push({ modelId, kind: "left_out", title: `Left out: ${it.kind} ${it.name}`, reason: l.reason ?? "", affects: { entityIds: [], attributeIds: [], demandItemIds: [id], sourceTableIds: [] } });
  }
  return rows;
}

/** Demand items no table or column serves and no assumption leaves out: listed as left out so none goes unseen. */
async function coverGaps(modelId: number, diagramId: number, inp: DesignInputs) {
  const served = await servedItems(diagramId);
  const out = await db.select().from(designAssumptionsTable).where(and(eq(designAssumptionsTable.modelId, modelId), eq(designAssumptionsTable.kind, "left_out"), eq(designAssumptionsTable.status, "active")));
  const listed = new Set(out.flatMap((a) => a.affects.demandItemIds));
  const rows = inp.items
    .filter((i) => !served.has(i.id) && !listed.has(i.id))
    .map((i) => ({
      modelId,
      kind: "left_out",
      title: `Left out: ${i.kind} ${i.name}`,
      reason: "No table or column in the design says it serves this item. Tell the architect where it belongs, or leave it out.",
      affects: { entityIds: [], attributeIds: [], demandItemIds: [i.id], sourceTableIds: [] },
    }));
  if (rows.length) await db.insert(designAssumptionsTable).values(rows);
}

export async function servedItems(diagramId: number) {
  const ents = await db.select({ id: entitiesTable.id, lineage: entitiesTable.lineage }).from(entitiesTable).where(eq(entitiesTable.diagramId, diagramId));
  const attrs = ents.length ? await db.select({ lineage: attributesTable.lineage }).from(attributesTable).where(inArray(attributesTable.entityId, ents.map((e) => e.id))) : [];
  return new Set([...ents.flatMap((e) => e.lineage?.demandItemIds ?? []), ...attrs.flatMap((a) => a.lineage?.demandItemIds ?? [])]);
}

async function markKnown(modelId: number, inp: DesignInputs) {
  const fields = [...inp.idx.fields.values()].filter((f) => f.active).map((f) => f.id);
  await db.update(designsTable).set({ knownFieldIds: fields, knownItemIds: inp.items.map((i) => i.id) }).where(eq(designsTable.modelId, modelId));
}

/** Lay the design out: dimensions around their facts, left to right. Positions are not part of the change log. */
async function layout(diagramId: number) {
  const g = await loadDiagramGraph(diagramId);
  const specs = g.entities.map((e) => ({ name: e.name, schemaName: e.schemaName, definition: "", columns: g.attributes.filter((a) => a.entityId === e.id).map(() => ({ name: "", dataType: "", nullable: true, isPrimaryKey: false, isUnique: false, defaultValue: null, definition: "" })) }));
  const byId = new Map(g.entities.map((e) => [e.id, e.name]));
  const rels = g.relationships.map((r) => ({ name: null, parentTable: byId.get(r.parentEntityId)!, childTable: byId.get(r.childEntityId)!, parentColumns: [], childColumns: [] }));
  const pos = autoLayout(specs, rels);
  await setPositions(g.entities.map((e, i) => ({ id: e.id, ...pos[i]! })));
}

/**
 * Write a design into the model's logical diagram through the change log (so it can be edited, reviewed and undone)
 * and record processes, assumptions and what it was made from. Used by the AI run and by tests with a fixed design.
 */
export async function applyDesign(modelId: number, result: DesignResult, opts: { replace: boolean; style?: DesignStyleId }) {
  const { design: current, diagram } = await ensureDesign(modelId);
  const style = styleDef(opts.style ?? current.style);
  const inp = await loadDesignInputs(modelId);
  const res = new Resolver(inp);
  if (opts.replace) {
    const g = await loadDiagramGraph(diagram.id);
    for (const e of g.entities) await deleteEntity(e.id, "architect");
    await db.delete(designAssumptionsTable).where(eq(designAssumptionsTable.modelId, modelId));
    await db.delete(designProposalsTable).where(and(eq(designProposalsTable.modelId, modelId), eq(designProposalsTable.status, "pending")));
  }
  const areaOf = new Map<string, string>();
  for (const a of result.subject_areas ?? []) for (const n of a.entities ?? []) if (a.name && n) areaOf.set(String(n).trim().toLowerCase(), a.name);
  const tables = result.tables ?? [];
  const ops: AiOp[] = [...tables.map((t) => tableOps(t, style, areaOf)), ...tables.flatMap(keyOps), ...relOps(result.relationships)];
  const { changes, errors } = await notManual(() => applyOperations(diagram.id, ops, { design: res, actor: "architect" }));
  if (opts.replace) await replayManual(modelId, diagram.id);
  await layout(diagram.id);
  const rows = await assumptionRows(modelId, diagram.id, res, result.assumptions ?? [], result.left_out);
  if (rows.length) await db.insert(designAssumptionsTable).values(rows);
  await coverGaps(modelId, diagram.id, inp);
  const processes: DesignProcess[] = style.id !== "star" ? [] : (result.processes ?? [])
    .filter((p) => p.name)
    .map((p) => ({ name: p.name!, grain: p.grain ?? "", factTable: p.fact ?? "", description: p.description ?? "" }));
  await db
    .update(designsTable)
    .set({ status: "ready", statusMessage: null, style: style.id, summary: result.summary ?? "", processes, designedAt: new Date(), diagramId: diagram.id })
    .where(eq(designsTable.modelId, modelId));
  await markKnown(modelId, inp);
  const g = await loadDiagramGraph(diagram.id);
  await saveDecisions(diagram.id, g, result.decisions);
  await saveArchitectFindings(diagram.id, g, result.findings);
  const notes = [...new Set([...errors, ...res.errors])];
  await addMessage(
    diagram.id,
    "assistant",
    (result.summary ?? "I designed the target from the sources and demand.") + (notes.length ? `\n\n_Notes: ${notes.slice(0, 6).join("; ")}_` : ""),
    [`Designed ${result.tables?.length ?? 0} tables from ${[...inp.idx.tables.values()].filter((t) => t.active).length} source tables and ${inp.items.length} demand items`, `Recorded ${rows.length} assumptions`],
  );
  await syncLineageFindings(modelId);
  await runLint((await db.select().from(diagramsTable).where(eq(diagramsTable.id, diagram.id)))[0]!, null);
  return { changes: changes.length, errors: notes };
}

// ---------------- the design as the architect sees it later ----------------

/** The Star schema revision format (the default style). */
export const REVISE_SPEC = reviseSpec(styleDef("star"));

/** The user reversed an assumption or said what to assume instead: the architect changes the target to match. */
export async function reviseAssumption(assumptionId: number, instead: string | null) {
  const [a] = await db.select().from(designAssumptionsTable).where(eq(designAssumptionsTable.id, assumptionId));
  if (!a) throw new DesignError(404, "Assumption not found");
  if (a.status !== "active") throw new DesignError(400, "This assumption was already reversed or replaced.");
  const { design, diagram } = await ensureDesign(a.modelId);
  if (BUSY.includes(design.status)) throw new DesignError(409, "The architect is already working on this design.");
  if (a.kind === "left_out" && !instead) {
    // reversing "left out" = put it in: same as telling the architect to place it
    instead = "Serve this demand item in the target after all.";
  }
  await setStatus(a.modelId, "revising", "Working out what the change affects");
  return {
    modelId: a.modelId,
    diagram,
    run: async () => {
      const { startRevisionJob } = await import("./jobs");
      await startRevisionJob(a.modelId, diagram.id, a.id, instead);
    },
    /** Apply a revision already worked out (the AI's answer, or a fixed one in tests) through the same path. */
    apply: (parsed: RevisionResult) => applyRevision(a.modelId, diagram, a, instead, parsed),
  };
}

export type RevisionResult = { reply?: string; operations?: AiOp[]; assumptions?: DesignAssumption[]; left_out?: DesignResult["left_out"] };

/** Write a revision into the model: the architect's operations, then the user's locked changes win where they disagree. */
export async function applyRevision(modelId: number, diagram: DiagramRow, a: typeof designAssumptionsTable.$inferSelect, instead: string | null, parsed: RevisionResult) {
  const inp = await loadDesignInputs(modelId);
  const res = new Resolver(inp);
  const { changes, errors } = await notManual(() => applyOperations(diagram.id, parsed.operations ?? [], { design: res, actor: "architect" }));
  const prot = await protectManual(modelId, diagram.id, changes, { title: instead ? `Assume instead: ${a.title}` : `Reversed: ${a.title}`, reason: "Revising an assumption." });
  await db.update(designAssumptionsTable).set({ status: instead ? "replaced" : "reversed", instead }).where(eq(designAssumptionsTable.id, a.id));
  const rows = (await assumptionRows(modelId, diagram.id, res, parsed.assumptions ?? [], parsed.left_out)).map((r) => ({ ...r, replacesId: a.id }));
  if (rows.length) await db.insert(designAssumptionsTable).values(rows);
  await coverGaps(modelId, diagram.id, inp);
  await placeNew(diagram.id);
  const notes = [...new Set([...errors, ...res.errors])];
  await addMessage(
    diagram.id,
    "assistant",
    `${instead ? "You told me to assume instead" : "You reversed my assumption"}: _${a.title}_\n\n${parsed.reply ?? "I changed the target to match."}${notes.length ? `\n\n_Some changes could not be applied: ${notes.slice(0, 6).join("; ")}_` : ""}${prot.conflictIds.length ? `\n\n_Your locked manual changes won ${prot.conflictIds.length} disagreement(s); see Conflicts under Changes on the design page._` : ""}`,
    changes.map((c) => c.summary),
  );
  await setStatus(modelId, "ready", null);
  await syncLineageFindings(modelId);
  await runLint((await db.select().from(diagramsTable).where(eq(diagramsTable.id, diagram.id)))[0]!, null);
}

/** Put tables the architect added later next to the rest instead of on top of them. */
async function placeNew(diagramId: number) {
  const g = await loadDiagramGraph(diagramId);
  const maxX = Math.max(0, ...g.entities.map((e) => e.x));
  const seen = new Set<string>();
  let y = 60;
  for (const e of g.entities) {
    const k = `${e.x}:${e.y}`;
    if (!seen.has(k)) {
      seen.add(k);
      continue;
    }
    await db.update(entitiesTable).set({ x: maxX + 370, y }).where(eq(entitiesTable.id, e.id));
    y += 320;
  }
}

// ---------------- changes after the design exists ----------------

/**
 * Sources or demand changed after the design was made: the model is updated at once. A new field of a source table a
 * target table is built from is added to that table; other new fields and new demand items go to the architect (when
 * asked). Every update flags what it touched so the user can accept or undo it.
 */
export async function proposeForChanges(modelId: number, opts: { ai?: boolean; manualLinks?: boolean } = {}) {
  const [design] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
  if (!design?.designedAt || !design.diagramId || BUSY.includes(design.status)) return { updates: 0 };
  // real files that took over tables built from demand: move the lineage over first (or back when a takeover ended)
  let swapped = await syncSourceSwaps(modelId, design.diagramId);
  if (swapped) {
    const [fresh] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (fresh) design.knownFieldIds = fresh.knownFieldIds;
  }
  const extras = await swapExtras(modelId);
  const inp = await loadDesignInputs(modelId);
  if (opts.manualLinks) swapped += await applyManualLinks(inp, design.diagramId);
  const knownF = new Set(design.knownFieldIds);
  const knownI = new Set(design.knownItemIds);
  const newFields = [...inp.idx.fields.values()].filter((f) => f.active && !knownF.has(f.id));
  const newItems = inp.items.filter((i) => !knownI.has(i.id));
  if (!newFields.length && !newItems.length) return { updates: swapped };
  const g = await loadDiagramGraph(design.diagramId);
  const usedFields = new Set(g.attributes.flatMap((a) => a.lineage?.fieldIds ?? []));
  let count = swapped;
  const rest: typeof newFields = [];
  // a new field in a source table a target table is built from: propose adding it there
  const byTarget = new Map<number, typeof newFields>();
  for (const f of newFields) {
    if (usedFields.has(f.id)) continue;
    // real fields that came with a file taking over a table built from demand: the architect decides about them
    if (extras.has(f.id)) {
      rest.push(f);
      continue;
    }
    const owners = g.entities.filter((e) => e.lineage?.sourceTableIds.includes(f.sourceTableId));
    if (!owners.length) {
      rest.push(f);
      continue;
    }
    // the table that takes most of its columns from that source table
    const score = (eid: number) => g.attributes.filter((a) => a.entityId === eid && a.lineage?.fieldIds.some((x) => inp.idx.fields.get(x)?.sourceTableId === f.sourceTableId)).length;
    const best = owners.sort((x, y) => score(y.id) - score(x.id) || (x.role === "dimension" ? -1 : 1))[0]!;
    byTarget.set(best.id, [...(byTarget.get(best.id) ?? []), f]);
  }
  for (const [eid, fs] of byTarget) {
    const e = g.entities.find((x) => x.id === eid)!;
    const taken = new Set(g.attributes.filter((a) => a.entityId === eid).map((a) => a.name.toLowerCase()));
    const ops: AiOp[] = fs.map((f) => {
      let name = f.name.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "new_column";
      while (taken.has(name)) name = `${name}_new`;
      taken.add(name);
      return { op: "add_column", table: e.name, column: { name, type: f.logicalType, nullable: true, definition: f.definition || "", from: [`F${f.id}`], expression: "", serves: [] } };
    });
    const t = inp.idx.tables.get(fs[0]!.sourceTableId)!;
    const row = await applyUpdate(modelId, design.diagramId, {
      title: `Add ${fs.map((f) => f.name).join(", ")} to ${e.name}`,
      reason: `${t.file.fileName} now has ${fs.length === 1 ? "a new field" : "new fields"} in ${t.name}, which ${e.name} is built from.`,
      operations: ops,
      trigger: { fieldIds: fs.map((f) => f.id), itemIds: [] },
    });
    if (row) count++;
  }
  await db
    .update(designsTable)
    .set({ knownFieldIds: [...new Set([...design.knownFieldIds, ...[...byTarget.values()].flat().map((f) => f.id)])] })
    .where(eq(designsTable.modelId, modelId));
  if (opts.ai && (rest.length || newItems.length) && isConfigured(await loadAiSettings())) {
    await setStatus(modelId, "proposing", "Updating the model for what changed in the sources and demand");
    const { startProposalJob } = await import("./jobs");
    await startProposalJob(modelId, design.diagramId, rest.map((f) => f.id), newItems.map((i) => i.id)).catch(async (err) => {
      logger.error({ err, modelId }, "proposal could not start");
      await setStatus(modelId, "ready", `Could not update the model: ${describeAiError(err)}`, "proposing");
    });
  }
  return { updates: count, pendingAi: rest.length + newItems.length };
}

export async function applyProposal(id: number) {
  const [p] = await db.select().from(designProposalsTable).where(eq(designProposalsTable.id, id));
  if (!p) throw new DesignError(404, "Proposal not found");
  if (p.status !== "pending") throw new DesignError(400, "This proposal was already applied or dismissed.");
  const { diagram } = await ensureDesign(p.modelId);
  const res = new Resolver(await loadDesignInputs(p.modelId));
  const { changes, errors } = await notManual(() => applyOperations(diagram.id, p.operations as AiOp[], { design: res, actor: "architect" }));
  await protectManual(p.modelId, diagram.id, changes, { title: p.title, reason: p.reason });
  const result = errors.length ? `Applied ${changes.length} change(s); could not apply: ${errors.join("; ")}` : `Applied ${changes.length} change(s)`;
  await db.update(designProposalsTable).set({ status: "applied", result }).where(eq(designProposalsTable.id, id));
  await addMessage(diagram.id, "event", `You applied the architect's proposal: ${p.title}`, changes.map((c) => c.summary));
  await syncLineageFindings(p.modelId);
  return { modelId: p.modelId, changes: changes.length, errors };
}

export async function dismissProposal(id: number) {
  const [p] = await db.update(designProposalsTable).set({ status: "dismissed" }).where(and(eq(designProposalsTable.id, id), eq(designProposalsTable.status, "pending"))).returning();
  if (!p) throw new DesignError(404, "No pending proposal with that id");
  return p.modelId;
}

