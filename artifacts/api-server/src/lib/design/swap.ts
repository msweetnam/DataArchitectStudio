/**
 * A real source file takes over a table built from demand (same name; see matchDemandTables). The logical model was
 * designed from the guessed table, so its lineage still points at the guessed fields. Here the lineage is moved over
 * to the real table as one automatic update (flagged, accept or undo), with a review of exactly what moved: fields
 * carried over, fields that still come from demand, real fields nothing uses yet, and columns whose guessed type was
 * replaced by the real one. When the takeover ends (the user keeps the tables apart, or the real file is removed),
 * the swap is undone, or swapped back by the same field map when later edits make a plain undo impossible.
 */
import { and, eq, isNotNull } from "drizzle-orm";
import { db, designProposalsTable, designsTable, sourceLinksTable, type DesignProposalRow, type SourceSwap, type TableLineage, type ColumnLineage, type EntityRow, type AttributeRow } from "@workspace/db";
import { applyOperations, addMessage, type AiOp } from "../architect";
import { loadDesignInputs, Resolver, type AiTableLineage } from "./data";
import { loadDiagramGraph, notManual, getDiagramRow } from "../modelStore";
import { loadSourceIndex, type IdxField, type IdxTable, type SourceIndex } from "../demand/sourceIndex";
import { canon } from "../demand/match";
import { DesignError } from "./errors";
import { applyUpdate, undoUpdate } from "./updates";
import { runLint } from "../lint";
import { logger } from "../logger";

const STANDING = ["auto", "accepted"];

/** The real table has taken over the table built from demand right now. */
function takeoverStands(d: IdxTable | undefined, r: IdxTable | undefined): boolean {
  return !!d && !!r && d.fromDemand && !d.keepSeparate && d.replacedByTableId === r.id && r.active;
}

const sameType = (a: string, b: string) => a.replace(/\s+/g, "").toLowerCase() === b.replace(/\s+/g, "").toLowerCase();

type Retyped = SourceSwap["retyped"][number];

/** A file type worked out from fewer values than this is sample-sized and may be widened. */
export const FEW_ROWS = 1000;

/** How many values a real field's type was worked out from, when that is few; null for declared or well-sampled types. */
function fewRows(f: IdxField): number | null {
  if (f.typeOrigin !== "inferred") return null;
  const n = f.stats?.values ?? 0;
  return n < FEW_ROWS ? n : null;
}

const DECIMAL = /^decimal\((\d+),(\d+)\)$/i;
const STRING = /^(string|varchar)\((\d+)\)$/i;

/**
 * A type worked out from a few sample values, widened to a standard size so the model does not shrink to the sample:
 * never narrower than the guess (when both are the same kind of type), decimals to at least 18 digits, strings to at
 * least 255 characters. Returns null when widening changes nothing.
 */
export function widenType(real: string, guessed: string): string | null {
  const r = real.replace(/\s+/g, "");
  const g = guessed.replace(/\s+/g, "");
  let out = real;
  const rd = DECIMAL.exec(r);
  if (rd) {
    const [p, s] = [Number(rd[1]), Number(rd[2])];
    const gd = DECIMAL.exec(g);
    const s2 = Math.max(s, gd ? Number(gd[2]) : 0);
    const p2 = Math.min(38, Math.max(18, gd ? Number(gd[1]) : 0, p - s + s2));
    out = `Decimal(${p2},${s2})`;
  } else if (/^integer$/i.test(r)) {
    if (/^bigint$/i.test(g)) out = "BigInt";
  } else {
    const rs = STRING.exec(r);
    if (rs) {
      if (/^text$/i.test(g)) out = "Text";
      else {
        const gs = STRING.exec(g);
        out = `String(${Math.max(Number(rs[2]), gs ? Number(gs[2]) : 0, 255)})`;
      }
    }
  }
  return sameType(out, real) ? null : out;
}

type Rewrite = {
  /** old field id -> new field id */
  fields: Map<number, number>;
  oldTableId: number;
  newTableId: number;
};

/** Expression text with handles of mapped fields pointed at the new table. */
function rewriteExpr(idx: SourceIndex, rw: Rewrite, expr: string): string {
  return expr
    .replace(/\bT(\d+)\.([A-Za-z_][\w$]*)/g, (all, tid: string, name: string) => {
      if (Number(tid) !== rw.oldTableId) return all;
      const old = idx.fieldsOf(rw.oldTableId).find((f) => f.name.toLowerCase() === name.toLowerCase());
      const nid = old && rw.fields.get(old.id);
      const nf = nid ? idx.fields.get(nid) : undefined;
      return nf ? `T${rw.newTableId}.${nf.name}` : all;
    })
    .replace(/\bF(\d+)\b/g, (all, fid: string) => {
      const nid = rw.fields.get(Number(fid));
      return nid ? `F${nid}` : all;
    });
}

const mapIds = (rw: Rewrite, ids: number[]) => [...new Set(ids.map((id) => rw.fields.get(id) ?? id))];

function tableRefs(l: TableLineage): number[] {
  return [...l.joins.flatMap((j) => [...j.leftFieldIds, ...j.rightFieldIds]), ...l.filters.flatMap((f) => f.fieldIds)];
}

/**
 * The operations that move lineage from one table to another, and which target tables and columns they touch.
 * Only tables and columns that use the old table are touched; everything else keeps its lineage exactly.
 */
function rewriteOps(
  idx: SourceIndex,
  links: { id: number; childFieldIds: number[]; parentFieldIds: number[] }[],
  g: { entities: EntityRow[]; attributes: AttributeRow[] },
  rw: Rewrite,
  retype: (a: AttributeRow, oldFieldId: number, newFieldId: number) => Omit<Retyped, "column" | "from"> | null,
) {
  const ops: AiOp[] = [];
  const targets: string[] = [];
  const retyped: SourceSwap["retyped"] = [];
  const oldFieldIds = new Set(idx.fieldsOf(rw.oldTableId).map((f) => f.id));
  const F = (ids: number[]) => ids.map((x) => `F${x}`);
  const D = (ids: number[]) => ids.map((x) => `D${x}`);
  const same = (a: number[], b: number[]) => a.length === b.length && a.every((x) => b.includes(x));
  for (const e of g.entities) {
    const cols = g.attributes.filter((a) => a.entityId === e.id);
    const colOps: AiOp[] = [];
    const remaining: number[] = [];
    for (const a of cols) {
      const l: ColumnLineage | null = a.lineage;
      if (!l) continue;
      const hit = l.fieldIds.filter((id) => rw.fields.has(id));
      if (!hit.length) {
        remaining.push(...l.fieldIds);
        continue;
      }
      const fieldIds = mapIds(rw, l.fieldIds);
      remaining.push(...fieldIds);
      const set: Extract<AiOp, { op: "update_column" }>["set"] = { from: F(fieldIds), expression: rewriteExpr(idx, rw, l.expression), serves: D(l.demandItemIds) };
      if (l.fieldIds.length === 1 && !l.expression.trim()) {
        const t = retype(a, l.fieldIds[0]!, fieldIds[0]!);
        if (t) {
          set.type = t.to;
          retyped.push({ column: `${e.name}.${a.name}`, from: a.dataType, ...t });
        }
      }
      colOps.push({ op: "update_column", table: e.name, column: a.name, set });
      targets.push(`${e.name}.${a.name}`);
    }
    const l: TableLineage | null = e.lineage;
    const tableHit = !!l && (l.sourceTableIds.includes(rw.oldTableId) || tableRefs(l).some((id) => rw.fields.has(id)) || colOps.length > 0);
    if (l && tableHit) {
      const joins = l.joins.map((j) => {
        const left = mapIds(rw, j.leftFieldIds);
        const right = mapIds(rw, j.rightFieldIds);
        const moved = !same(left, j.leftFieldIds) || !same(right, j.rightFieldIds);
        const link = moved
          ? (links.find((x) => (same(x.childFieldIds, left) && same(x.parentFieldIds, right)) || (same(x.childFieldIds, right) && same(x.parentFieldIds, left)))?.id ?? j.linkId)
          : j.linkId;
        return { left: F(left), right: F(right), kind: j.kind, link: link ? `L${link}` : null, note: j.note };
      });
      const filters = l.filters.map((f) => rewriteExpr(idx, rw, f.expression));
      const joinsChanged = l.joins.some((j) => j.leftFieldIds.some((id) => rw.fields.has(id)) || j.rightFieldIds.some((id) => rw.fields.has(id)));
      const filtersChanged = filters.some((x, i) => x !== l.filters[i]!.expression);
      const after = [
        ...joins.flatMap((j) => [...j.left, ...j.right]).map((h) => Number(h.slice(1))),
        ...l.filters.flatMap((f) => mapIds(rw, f.fieldIds)),
        ...remaining,
      ];
      // the old table stays a source while something here still uses one of its fields that did not move
      const keepOld = after.some((id) => oldFieldIds.has(id)) || filters.some((x) => new RegExp(`\\bT${rw.oldTableId}\\.`).test(x));
      // the new table becomes a source only when something here moved to it (or the old table is no longer needed)
      const anyMoved = colOps.length > 0 || joinsChanged || filtersChanged;
      const addNew = anyMoved || !keepOld;
      const from = [...new Set(l.sourceTableIds.flatMap((t) => (t === rw.oldTableId ? [...(keepOld ? [t] : []), ...(addNew ? [rw.newTableId] : [])] : [t])))];
      if (addNew && !from.includes(rw.newTableId)) from.push(rw.newTableId);
      if (joinsChanged || filtersChanged || !same(from, l.sourceTableIds)) {
        const lineage: AiTableLineage = { from: from.map((t) => `T${t}`), joins, filters, notes: l.notes, serves: D(l.demandItemIds) };
        ops.push({ op: "update_table", table: e.name, set: { lineage } });
        targets.unshift(e.name);
      }
    }
    ops.push(...colOps);
  }
  return { ops, targets, retyped };
}

async function swapRows(modelId: number): Promise<(DesignProposalRow & { swap: SourceSwap })[]> {
  const rows = await db
    .select()
    .from(designProposalsTable)
    .where(and(eq(designProposalsTable.modelId, modelId), isNotNull(designProposalsTable.swap)));
  return rows.filter((r): r is DesignProposalRow & { swap: SourceSwap } => !!r.swap);
}

async function setSwap(id: number, swap: SourceSwap) {
  await db.update(designProposalsTable).set({ swap }).where(eq(designProposalsTable.id, id));
}

/** Real fields that came with a swap and nothing uses yet: the architect decides about them, they are not added blindly. */
export async function swapExtras(modelId: number): Promise<Set<number>> {
  const rows = await swapRows(modelId);
  return new Set(rows.filter((r) => r.swap.direction === "to_real" && !r.swap.reversal && STANDING.includes(r.status)).flatMap((r) => r.swap.notUsed.map((f) => f.fieldId)));
}

/** The user asked for the real file again: a swap they undid no longer holds the new one back. */
export async function clearSwapBlocks(demandTableId: number) {
  const rows = (await db.select().from(designProposalsTable).where(isNotNull(designProposalsTable.swap))).filter(
    (r) => r.swap?.demandTableId === demandTableId && r.status === "undone" && !r.swap.reversal && !r.swap.cleared,
  );
  for (const r of rows) await setSwap(r.id, { ...r.swap!, cleared: true });
}

/**
 * Bring the logical model's lineage in line with which tables built from demand real files have taken over.
 * Returns how many updates were applied.
 */
export async function syncSourceSwaps(modelId: number, diagramId: number): Promise<number> {
  let idx = await loadSourceIndex(db, modelId);
  let rows = await swapRows(modelId);
  let count = 0;
  const links = await db.select().from(sourceLinksTable).where(eq(sourceLinksTable.modelId, modelId));

  // 1. takeovers that ended: undo the swap, or swap back when later edits make a plain undo impossible
  for (const row of rows) {
    const s = row.swap;
    if (s.direction !== "to_real" || s.reversal || !STANDING.includes(row.status)) continue;
    const d = idx.tables.get(s.demandTableId);
    const r = idx.tables.get(s.realTableId);
    if (takeoverStands(d, r) || !d?.active) continue;
    const why = d.keepSeparate ? "you kept the tables apart" : r?.active ? `${s.realTableName} no longer takes it over` : `${s.fileName} was removed`;
    try {
      await undoUpdate(row.id, { message: `${s.demandTableName} is built from demand again (${why}), so the move to ${s.fileName} was undone.` });
      await setSwap(row.id, { ...s, reversal: "undone" });
      count++;
      continue;
    } catch (err) {
      if (!(err instanceof DesignError) || err.status !== 409) throw err;
    }
    // later edits touched the same tables: move the lineage back by the same field map instead
    const back = new Map<number, number>();
    for (const f of s.fields) if (idx.fields.get(f.demandFieldId)) back.set(f.realFieldId, f.demandFieldId);
    const g = await loadDiagramGraph(diagramId);
    const retypedBack = new Map(s.retyped.map((x) => [x.column.toLowerCase(), x]));
    const { ops, targets, retyped } = rewriteOps(idx, links, g, { fields: back, oldTableId: s.realTableId, newTableId: s.demandTableId }, (a) => {
      const e = g.entities.find((x) => x.id === a.entityId);
      const was = e && retypedBack.get(`${e.name}.${a.name}`.toLowerCase());
      return was && sameType(a.dataType, was.to) && !sameType(was.from, was.to) ? { to: was.from } : null;
    });
    const swapBack: SourceSwap = {
      ...s,
      direction: "to_demand",
      notUsed: [],
      retyped,
      typeChoice: undefined,
      targets,
    };
    if (ops.length) {
      const res = await applyUpdate(modelId, diagramId, {
        title: `Back to ${s.demandTableName} built from demand`,
        reason: `${s.demandTableName} is built from demand again (${why}). The tables and columns that used ${s.realTableName} in ${s.fileName} go back to the fields demand worked out.`,
        operations: ops,
        trigger: { fieldIds: [], itemIds: [] },
        swap: swapBack,
      });
      if (res) count++;
    }
    await setSwap(row.id, { ...s, reversal: "swapped_back" });
  }

  idx = await loadSourceIndex(db, modelId);
  rows = await swapRows(modelId);

  // 2. takeovers that stand and are not yet carried into the model
  const known: number[] = [];
  for (const d of [...idx.tables.values()].filter((t) => t.fromDemand && t.replacedByTableId)) {
    const r = idx.tables.get(d.replacedByTableId!);
    if (!takeoverStands(d, r)) continue;
    const undoneByUser = rows.some(
      (x) => x.swap.direction === "to_real" && x.swap.demandTableId === d.id && x.swap.realTableId === r!.id && x.status === "undone" && !x.swap.reversal && !x.swap.cleared,
    );
    if (undoneByUser) continue;
    const realFields = idx.fieldsOf(r!.id).filter((f) => f.active);
    const map = new Map<number, number>();
    for (const f of idx.fieldsOf(d.id)) {
      const rf = realFields.find((x) => canon(x.name) === canon(f.name));
      if (rf) map.set(f.id, rf.id);
    }
    if (!map.size) continue;
    const g = await loadDiagramGraph(diagramId);
    const { ops, targets, retyped } = rewriteOps(idx, links, g, { fields: map, oldTableId: d.id, newTableId: r!.id }, (a, oldId, newId) => {
      const guessed = idx.fields.get(oldId)?.logicalType ?? "";
      const rf = idx.fields.get(newId);
      const real = rf?.logicalType ?? "";
      if (!guessed || !real || !sameType(a.dataType, guessed) || sameType(guessed, real)) return null;
      const rows = fewRows(rf!);
      return { to: real, real, widened: rows === null ? null : widenType(real, guessed), rows };
    });
    if (!ops.length) continue;
    const usedAfter = new Set([...g.attributes.flatMap((a) => a.lineage?.fieldIds ?? []), ...map.values()]);
    const fields = [...map.entries()].map(([oid, nid]) => {
      const o = idx.fields.get(oid)!;
      const n = idx.fields.get(nid)!;
      return { demandFieldId: oid, realFieldId: nid, demandName: o.name, realName: n.name, guessedType: o.logicalType, realType: n.logicalType };
    });
    const swap: SourceSwap = {
      direction: "to_real",
      demandTableId: d.id,
      realTableId: r!.id,
      demandTableName: d.name,
      realTableName: r!.name,
      fileName: r!.file.fileName,
      fields,
      stillFromDemand: idx.fieldsOf(d.id).filter((f) => f.active && !map.has(f.id)).map((f) => f.name),
      notUsed: realFields.filter((f) => !usedAfter.has(f.id)).map((f) => ({ fieldId: f.id, name: f.name })),
      retyped,
      typeChoice: "real",
      targets,
    };
    const tables = targets.filter((t) => !t.includes(".")).length;
    const columns = targets.length - tables;
    const res = await applyUpdate(modelId, diagramId, {
      title: `Use ${r!.file.fileName} for ${d.name}`,
      reason: `${r!.file.fileName} has the real ${r!.name}, which the model had worked out from demand. ${tables} table${tables === 1 ? "" : "s"} and ${columns} column${columns === 1 ? "" : "s"} now trace to it.`,
      operations: ops,
      trigger: { fieldIds: [...map.values()], itemIds: [] },
      swap,
    });
    if (res) {
      count++;
      known.push(...map.values());
    } else {
      logger.warn({ modelId, demandTableId: d.id }, "moving lineage to the real file changed nothing");
    }
  }
  if (known.length) {
    const [design] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
    if (design) await db.update(designsTable).set({ knownFieldIds: [...new Set([...design.knownFieldIds, ...known])] }).where(eq(designsTable.modelId, modelId));
  }
  return count;
}

export type TypeChoice = NonNullable<SourceSwap["typeChoice"]>;

/** The type a retyped column gets under a choice. */
export function typeFor(r: Retyped, choice: TypeChoice): string {
  const real = r.real ?? r.to;
  if (choice === "guessed") return r.from;
  if (choice === "widen") return r.widened ?? real;
  return real;
}

/**
 * The user's choice of column types for a swap to a real file: take the file's types, keep the guessed ones, or widen
 * types the file's few rows gave. The type changes join the swap's update, so undoing it puts the guesses back. A column
 * whose type was changed since (by you or anything else) keeps that type.
 */
export async function setSwapTypes(id: number, choice: TypeChoice): Promise<{ modelId: number; changed: number; skipped: string[] }> {
  const [p] = await db.select().from(designProposalsTable).where(eq(designProposalsTable.id, id));
  if (!p) throw new DesignError(404, "Update not found");
  const s = p.swap;
  if (!s || s.direction !== "to_real" || s.reversal) throw new DesignError(400, "Only an update that moved the model to a real file has column types to choose.");
  if (!STANDING.includes(p.status) || !p.diagramId) throw new DesignError(400, "This update is no longer in the model, so its column types cannot be changed.");
  if (!s.retyped.length) throw new DesignError(400, "No column types differ between the guess and the file.");
  const g = await loadDiagramGraph(p.diagramId);
  const ops: AiOp[] = [];
  const skipped: string[] = [];
  const retyped: Retyped[] = [];
  for (const r of s.retyped) {
    const want = typeFor(r, choice);
    const [tn, cn] = [r.column.slice(0, r.column.indexOf(".")), r.column.slice(r.column.indexOf(".") + 1)];
    const e = g.entities.find((x) => x.name.toLowerCase() === tn.toLowerCase());
    const a = e && g.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === cn.toLowerCase());
    if (!a || !sameType(a.dataType, r.to)) {
      if (!a || !sameType(a.dataType, want)) skipped.push(r.column);
      retyped.push(a && sameType(a.dataType, want) ? { ...r, to: want } : r);
      continue;
    }
    if (!sameType(a.dataType, want)) ops.push({ op: "update_column", table: e!.name, column: a.name, set: { type: want } });
    retyped.push({ ...r, to: want });
  }
  let changed = 0;
  if (ops.length) {
    const res = new Resolver(await loadDesignInputs(p.modelId));
    const { changes, errors } = await notManual(() => applyOperations(p.diagramId!, ops, { design: res, actor: "architect" }));
    if (errors.length) logger.warn({ updateId: id, errors }, "could not change every column type");
    changed = changes.length;
    const attrs = changes.filter((c) => c.objectType === "attribute" && c.objectId).map((c) => c.objectId!);
    await db
      .update(designProposalsTable)
      .set({ changeIds: [...p.changeIds, ...changes.map((c) => c.id)], attributeIds: [...new Set([...p.attributeIds, ...attrs])] })
      .where(eq(designProposalsTable.id, id));
    const label = choice === "guessed" ? "kept the guessed column types" : choice === "widen" ? "widened the column types the file's few rows gave" : `took the column types from ${s.fileName}`;
    await addMessage(p.diagramId, "event", `You ${label} for: ${p.title}.`, changes.map((c) => c.summary));
    const d = await getDiagramRow(p.diagramId);
    if (d) await runLint(d, null);
  }
  await setSwap(id, { ...s, retyped, typeChoice: choice });
  return { modelId: p.modelId, changed, skipped };
}
