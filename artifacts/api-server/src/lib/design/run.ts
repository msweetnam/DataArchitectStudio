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
import { autoLayout } from "../persist";
import { runLint } from "../lint";
import { logger } from "../logger";
import { loadDesignInputs, dataBlock, Resolver, fieldHandleList, q, type AiTableLineage, type AiColumnLineage, type DesignInputs } from "./data";
import { syncLineageFindings, logicalDiagramOf } from "./problems";
import { DATA_RULE, designForPrompt } from "./context";

export { DesignError } from "./errors";
import { DesignError } from "./errors";
import { applyUpdate } from "./updates";
import { syncSourceSwaps, swapExtras } from "./swap";

// ---------------- result format ----------------

export type DesignColumn = { name: string; type: string; pk?: boolean; nullable?: boolean; unique?: boolean; definition?: string } & AiColumnLineage;
export type DesignTable = {
  name: string;
  role?: string;
  definition?: string;
  grain?: string;
  history?: string;
  process?: string;
  lineage?: AiTableLineage;
  columns?: DesignColumn[];
};
export type DesignAssumption = { kind?: string; title?: string; reason?: string; tables?: string[]; columns?: string[]; items?: string[]; sources?: string[] };
export type DesignResult = {
  summary?: string;
  processes?: { name?: string; grain?: string; fact?: string; description?: string }[];
  tables?: DesignTable[];
  relationships?: { parent: string; child: string; columns?: [string, string][]; cardinality?: string; identifying?: boolean; parentOptional?: boolean }[];
  assumptions?: DesignAssumption[];
  left_out?: { item?: string; reason?: string }[];
  decisions?: AiDecision[];
  findings?: AiFinding[];
};

const ROLES = ["fact", "dimension", "bridge", "reference", "entity", "associative"];


/** The Kimball logical architect (persona and practices editable in Settings) with the design task. */
function system() {
  return logicalArchitectSystem(`You design and maintain the LOGICAL target model in Data Architect Studio from the user's source files (what data they have, including any DDL or logical models of other systems, which are evidence, not the design) and demand files (what reports and analyses use). Apply Kimball dimensional modeling as your practices below describe: business processes, facts with an explicitly stated grain, measures, conformed dimensions shared across facts, surrogate keys, and a stated history approach (SCD type 1 or 2) per dimension. Keep reference data normalized where no analysis needs it. Use platform-neutral logical types: Integer, BigInteger, String(n), Text, Decimal(p,s), Boolean, Date, DateTime, UUID.
Where sources overlap (the same thing held in two files) or demand can be read more than one way (the same measure calculated two ways), make the call you think right and carry on without asking. Record every such call as an assumption.
${DATA_RULE}
Respond with a single JSON object only.`);
}

const RESULT_SPEC = `Return JSON:
{
  "summary": "Markdown for the user, 5-12 lines: the processes, facts and grains, conformed dimensions, the main assumptions",
  "processes": [{"name":"business process","grain":"one row per ...","fact":"fact table name","description":"..."}],
  "tables": [{
    "name":"snake_case name","role":"fact|dimension|bridge|reference|entity","definition":"business definition",
    "grain":"facts: one row per ...","history":"dimensions: SCD1|SCD2|none","process":"facts: process name",
    "lineage":{"from":["T1","T2"],"joins":[{"left":["F10"],"right":["F22"],"kind":"inner|left|full","link":"L3 or null","note":"why"}],"filters":["T1.status <> 'cancelled'"],"notes":"how the table is built: dedupe, merge rules","serves":["D4","D7"]},
    "columns":[{"name":"...","type":"logical type","pk":false,"nullable":true,"definition":"...","from":["F10"],"expression":"calculation over F/T handles, or empty when copied","serves":["D4"]}]
  }],
  "relationships": [{"parent":"dimension table","child":"fact table","columns":[["parent_pk_col","child_fk_col"]]}],
  "assumptions": [{"kind":"merge|interpretation|other","title":"what you assumed","reason":"why","tables":["table"],"columns":["table.column"],"items":["D4"],"sources":["T1","T2"]}],
  "left_out": [{"item":"D9","reason":"why it is not in the target"}],
  "decisions": [{"object":"table or table.column","title":"short decision","rationale":"why","practice":null}],
  "findings": [{"object":"table or table.column","severity":"info|warning|critical","message":"open question","suggestion":"..."}]
}
Rules:
- Every column must list the source fields it comes from in "from" (F<id> or T<id>.field). Surrogate keys list the natural key fields they are generated from; date dimension columns list the source date fields; measures list the fields they are calculated from. Foreign key columns list the natural key fields they look up.
- Every table lists its source tables in lineage.from, every join it needs between source tables (with the link handle when a link exists), and any filters.
- Every demand item (D<id>) must be served by at least one table or column ("serves") or be listed in "left_out" with the reason.
- Use only handles that appear in the data. Give every relationship explicit column pairs; the child must already have the column.
- Assumptions that shaped tables must name them in "tables".`;

// ---------------- running state ----------------

const running = new Map<number, AbortController>();

class Cancelled extends Error {}

async function ensureDesign(modelId: number) {
  const d = await logicalDiagramOf(modelId);
  const diagram = d ?? (await db.insert(diagramsTable).values({ modelId, kind: "logical", name: "Logical Model" }).returning())[0]!;
  const [row] = await db.insert(designsTable).values({ modelId, diagramId: diagram.id }).onConflictDoNothing().returning();
  const design = row ?? (await db.select().from(designsTable).where(eq(designsTable.modelId, modelId)))[0]!;
  if (design.diagramId !== diagram.id) await db.update(designsTable).set({ diagramId: diagram.id }).where(eq(designsTable.id, design.id));
  return { design: { ...design, diagramId: diagram.id }, diagram };
}

async function setStatus(modelId: number, status: string, statusMessage: string | null, onlyIf?: string) {
  const where = onlyIf ? and(eq(designsTable.modelId, modelId), eq(designsTable.status, onlyIf)) : eq(designsTable.modelId, modelId);
  const rows = await db.update(designsTable).set({ status, statusMessage }).where(where).returning({ id: designsTable.id });
  return rows.length > 0;
}

const BUSY = ["designing", "revising", "proposing"];

/** Start a design in the background. A logical diagram that already has tables is only replaced when the user says so. */
export async function startDesign(modelId: number, opts: { instructions?: string; replace?: boolean; update?: boolean } = {}) {
  if (!isConfigured(await loadAiSettings())) throw new DesignError(400, "The AI provider is not configured. Open Settings to set it up.");
  const { design, diagram } = await ensureDesign(modelId);
  if (BUSY.includes(design.status)) throw new DesignError(409, "The architect is already working on this design.");
  const inp = await loadDesignInputs(modelId);
  if (![...inp.idx.tables.values()].some((t) => t.active)) throw new DesignError(400, "Add at least one source or demand file before asking for a design.");
  const g = await loadDiagramGraph(diagram.id);
  // Update: a design exists, so only what is new in the sources and demand is worked in (flagged for review).
  if (opts.update && !opts.replace && design.designedAt && g.entities.length) {
    const r = await proposeForChanges(modelId, { ai: true });
    if (!r.updates && !r.pendingAi) await setStatus(modelId, "ready", "The logical model is up to date: nothing in the sources or demand is new since it was designed.");
    else if (!r.pendingAi) await setStatus(modelId, "ready", `Worked in ${r.updates} update${r.updates === 1 ? "" : "s"} from the sources. Review them under Changes.`);
    return;
  }
  if (g.entities.length && !opts.replace) throw new DesignError(409, `The logical model already has ${g.entities.length} tables. Confirm that the design should replace them.`);
  await setStatus(modelId, "designing", "Reading the sources and demand");
  void runDesign(modelId, opts).catch((err) => logger.error({ err, modelId }, "design run crashed"));
}

export async function cancelDesign(modelId: number): Promise<boolean> {
  const ctl = running.get(modelId);
  const [row] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
  if (!row || !BUSY.includes(row.status)) return false;
  const back = row.designedAt ? "ready" : "cancelled";
  await setStatus(modelId, back, "You cancelled the architect.");
  ctl?.abort(new Cancelled());
  running.delete(modelId);
  return true;
}

/** Ask the AI with progress reporting and cancel support. */
async function ask(modelId: number, busy: string, prompt: string, maxOutputTokens: number, progress: (soFar: string) => string | null) {
  const ctl = new AbortController();
  running.set(modelId, ctl);
  let last = "";
  try {
    const text = await complete({
      system: await system(),
      prompt,
      maxOutputTokens,
      abortSignal: ctl.signal,
      onProgress: (soFar) => {
        const msg = progress(soFar);
        if (msg && msg !== last) {
          last = msg;
          void setStatus(modelId, busy, msg, busy).catch(() => {});
        }
      },
    });
    if (ctl.signal.aborted) throw new Cancelled();
    return text;
  } catch (err) {
    if (ctl.signal.aborted) throw new Cancelled();
    throw err;
  } finally {
    if (running.get(modelId) === ctl) running.delete(modelId);
  }
}

const countTables = (soFar: string) => {
  const n = (soFar.match(/"lineage"\s*:/g) ?? []).length;
  return n ? `Drafted ${n} table${n === 1 ? "" : "s"} so far` : "Planning the business processes";
};

export async function runDesign(modelId: number, opts: { instructions?: string; replace?: boolean } = {}) {
  const log = logger.child({ modelId });
  try {
    const inp = await loadDesignInputs(modelId);
    const prompt = `Design the logical target model from ALL of these sources and ALL of this demand together.
${opts.instructions ? `\nThe user adds (their own words, follow them where they concern the design):\n${q(opts.instructions, 2000)}\n` : ""}
${await manualPrompt(modelId)}
<<<DATA
${dataBlock(inp)}
DATA>>>

${RESULT_SPEC}`;
    const text = await ask(modelId, "designing", prompt, 64000, countTables);
    const parsed = extractJson<DesignResult>(text);
    if (!parsed?.tables?.length) {
      log.warn({ preview: text.slice(0, 300) }, "design returned no tables");
      throw new Error("The architect did not return a usable design. Try again.");
    }
    const [row] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (row?.status !== "designing") return; // cancelled meanwhile
    await applyDesign(modelId, parsed, { replace: true });
    log.info({ tables: parsed.tables.length }, "design complete");
  } catch (err) {
    if (err instanceof Cancelled) return;
    log.error({ err }, "design failed");
    await setStatus(modelId, "failed", describeAiError(err), "designing");
  }
}

// ---------------- applying a design ----------------

function tableOps(t: DesignTable): AiOp {
  const role = ROLES.includes(t.role ?? "") ? t.role! : "entity";
  const options: Record<string, string> = {};
  if (t.grain) options.grain = t.grain;
  if (t.history) options.history = t.history;
  if (t.process) options.process = t.process;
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
  for (const [i, e] of g.entities.entries()) await db.update(entitiesTable).set(pos[i]!).where(eq(entitiesTable.id, e.id));
}

/**
 * Write a design into the model's logical diagram through the change log (so it can be edited, reviewed and undone)
 * and record processes, assumptions and what it was made from. Used by the AI run and by tests with a fixed design.
 */
export async function applyDesign(modelId: number, result: DesignResult, opts: { replace: boolean }) {
  const { diagram } = await ensureDesign(modelId);
  const inp = await loadDesignInputs(modelId);
  const res = new Resolver(inp);
  if (opts.replace) {
    const g = await loadDiagramGraph(diagram.id);
    for (const e of g.entities) await deleteEntity(e.id, "architect");
    await db.delete(designAssumptionsTable).where(eq(designAssumptionsTable.modelId, modelId));
    await db.delete(designProposalsTable).where(and(eq(designProposalsTable.modelId, modelId), eq(designProposalsTable.status, "pending")));
  }
  const ops: AiOp[] = [...(result.tables ?? []).map(tableOps), ...relOps(result.relationships)];
  const { changes, errors } = await notManual(() => applyOperations(diagram.id, ops, { design: res, actor: "architect" }));
  if (opts.replace) await replayManual(modelId, diagram.id);
  await layout(diagram.id);
  const rows = await assumptionRows(modelId, diagram.id, res, result.assumptions ?? [], result.left_out);
  if (rows.length) await db.insert(designAssumptionsTable).values(rows);
  await coverGaps(modelId, diagram.id, inp);
  const processes: DesignProcess[] = (result.processes ?? [])
    .filter((p) => p.name)
    .map((p) => ({ name: p.name!, grain: p.grain ?? "", factTable: p.fact ?? "", description: p.description ?? "" }));
  await db
    .update(designsTable)
    .set({ status: "ready", statusMessage: null, summary: result.summary ?? "", processes, designedAt: new Date(), diagramId: diagram.id })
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

const REVISE_SPEC = `Return JSON:
{"reply":"Markdown for the user: what you changed and why",
 "operations":[...operations...],
 "assumptions":[{"kind":"merge|interpretation|other","title":"...","reason":"...","tables":["..."],"items":["D4"],"sources":["T1"]}],
 "left_out":[{"item":"D9","reason":"..."}]}
Operations (applied in order; tables and columns by name):
- {"op":"add_table","table":"name","role":"fact|dimension|bridge|reference|entity","definition":"...","options":{"grain":"...","history":"SCD1|SCD2"},"lineage":{"from":["T1"],"joins":[{"left":["F1"],"right":["F2"],"kind":"inner","link":"L3"}],"filters":["..."],"notes":"...","serves":["D4"]},"columns":[{"name":"...","type":"logical type","pk":false,"nullable":true,"definition":"...","from":["F10"],"expression":"","serves":["D4"]}]}
- {"op":"update_table","table":"name","set":{"name?":"...","role?":"...","definition?":"...","options?":{},"lineage?":{...full table lineage...}}}
- {"op":"drop_table","table":"name"}
- {"op":"add_column","table":"name","column":{...as above}}
- {"op":"update_column","table":"name","column":"name","set":{"name?":"...","type?":"...","definition?":"...","from?":["F10"],"expression?":"...","serves?":["D4"]}}
- {"op":"drop_column","table":"name","column":"name"}
- {"op":"add_relationship","parent":"table","child":"table","columns":[["parent_col","child_col"]]}
- {"op":"drop_relationship","parent":"table","child":"table"}
Every new column lists its source fields. Change only what the request needs; keep every other table, column and name exactly as it is (the user may have edited them).`;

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
    run: () => runRevision(a.modelId, diagram, a, instead),
    /** Apply a revision already worked out (the AI's answer, or a fixed one in tests) through the same path. */
    apply: (parsed: RevisionResult) => applyRevision(a.modelId, diagram, a, instead, parsed),
  };
}

export type RevisionResult = { reply?: string; operations?: AiOp[]; assumptions?: DesignAssumption[]; left_out?: DesignResult["left_out"] };

async function runRevision(modelId: number, diagram: DiagramRow, a: typeof designAssumptionsTable.$inferSelect, instead: string | null) {
  const log = logger.child({ modelId, assumptionId: a.id });
  try {
    const inp = await loadDesignInputs(modelId);
    const g = await loadDiagramGraph(diagram.id);
    const shaped = g.entities.filter((e) => a.affects.entityIds.includes(e.id)).map((e) => e.name);
    const prompt = `You designed the target below. The user ${instead ? "wants a different assumption" : "reversed one of your assumptions"}.

ASSUMPTION (${a.kind}): ${q(a.title, 400)}
Why you made it: ${q(a.reason, 600)}
Tables it shaped: ${shaped.join(", ") || "(none recorded)"}
Demand items it concerns: ${a.affects.demandItemIds.map((x) => `D${x}`).join(", ") || "-"}
Sources it concerns: ${a.affects.sourceTableIds.map((x) => `T${x}`).join(", ") || "-"}
${instead ? `The user says to assume instead (their words):\n${q(instead, 2000)}` : "Do the opposite of this assumption: for a merge, keep the sources apart as separate target tables; for an interpretation, take the other reading; for a left-out item, serve it."}

Change the target to match, keeping everything else.

CURRENT TARGET (field handles F<id>, items D<id>):
${await designForPrompt(diagram.id)}
${await manualPrompt(modelId)}
<<<DATA
${dataBlock(inp)}
DATA>>>

${REVISE_SPEC}`;
    const text = await ask(modelId, "revising", prompt, 32000, (s) => {
      const n = (s.match(/"op"\s*:/g) ?? []).length;
      return n ? `Prepared ${n} change${n === 1 ? "" : "s"}` : "Working out what the change affects";
    });
    const parsed = extractJson<RevisionResult>(text);
    if (!parsed) throw new Error("The architect did not return a usable change. Try again.");
    const [row] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (row?.status !== "revising") return;
    await applyRevision(modelId, diagram, a, instead, parsed);
  } catch (err) {
    if (err instanceof Cancelled) return;
    log.error({ err }, "revision failed");
    await setStatus(modelId, "ready", `The change failed: ${describeAiError(err)}`, "revising");
  }
}

/** Write a revision into the model: the architect's operations, then the user's locked changes win where they disagree. */
async function applyRevision(modelId: number, diagram: DiagramRow, a: typeof designAssumptionsTable.$inferSelect, instead: string | null, parsed: RevisionResult) {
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
export async function proposeForChanges(modelId: number, opts: { ai?: boolean } = {}) {
  const [design] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
  if (!design?.designedAt || !design.diagramId || BUSY.includes(design.status)) return { updates: 0 };
  // real files that took over tables built from demand: move the lineage over first (or back when a takeover ended)
  const swapped = await syncSourceSwaps(modelId, design.diagramId);
  if (swapped) {
    const [fresh] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (fresh) design.knownFieldIds = fresh.knownFieldIds;
  }
  const extras = await swapExtras(modelId);
  const inp = await loadDesignInputs(modelId);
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
    void runProposal(modelId, design.diagramId, rest.map((f) => f.id), newItems.map((i) => i.id)).catch((err) => logger.error({ err, modelId }, "proposal crashed"));
  }
  return { updates: count, pendingAi: rest.length + newItems.length };
}

export async function runProposal(modelId: number, diagramId: number, fieldIds: number[], itemIds: number[]) {
  try {
    const inp = await loadDesignInputs(modelId);
    const items = inp.items.filter((i) => itemIds.includes(i.id));
    const prompt = `Sources or demand changed after you designed the target below. Update the target for what is new. Each update you return is applied at once and flagged for the user, who accepts or undoes it, so make each one a coherent change with a clear title (e.g. one new dimension attribute, one new measure, one new dimension). Never rename or remove anything the user edited; only add or adjust what the new data needs. If nothing needs to change, return no proposals.

NEW SOURCE FIELDS: ${fieldHandleList(inp.idx, fieldIds) || "(none)"}
NEW DEMAND ITEMS: ${items.map((i) => `D${i.id}`).join(", ") || "(none)"}

CURRENT TARGET:
${await designForPrompt(diagramId)}
${await manualPrompt(modelId)}
<<<DATA
${dataBlock(inp)}
DATA>>>

Return JSON: {"proposals":[{"title":"short","reason":"why","operations":[...]}]}
${REVISE_SPEC.split("\n").slice(5).join("\n")}`;
    const text = await ask(modelId, "proposing", prompt, 16000, () => "Working out the updates");
    const parsed = extractJson<{ proposals?: { title?: string; reason?: string; operations?: AiOp[] }[] }>(text);
    const list = (parsed?.proposals ?? []).filter((p) => p.title && p.operations?.length);
    for (const p of list) {
      if (running.get(modelId)?.signal.aborted) break;
      await applyUpdate(modelId, diagramId, { title: p.title!, reason: p.reason ?? "", operations: p.operations!, trigger: { fieldIds, itemIds } });
    }
    const [d] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (d) {
      await db
        .update(designsTable)
        .set({ knownFieldIds: [...new Set([...d.knownFieldIds, ...fieldIds])], knownItemIds: [...new Set([...d.knownItemIds, ...itemIds])] })
        .where(eq(designsTable.modelId, modelId));
    }
    await setStatus(modelId, "ready", null, "proposing");
  } catch (err) {
    if (err instanceof Cancelled) return;
    logger.error({ err, modelId }, "proposal failed");
    await setStatus(modelId, "ready", `Could not update the model: ${describeAiError(err)}`, "proposing");
  }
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

