import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  db,
  demandFilesTable,
  sourceFilesTable,
  sourceTablesTable,
  sourceFieldsTable,
  type SourceFileRow,
  type SourceTableRow,
  type SourceFieldRow,
} from "@workspace/db";
import { canon, plain } from "./match";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type Db = typeof db | Tx;

export type IdxTable = SourceTableRow & { file: SourceFileRow; fromDemand: boolean; active: boolean };
export type IdxField = SourceFieldRow & { active: boolean };

/** Where a demand binding lands now: the field itself, the real field that took over, or nothing (source removed). */
export type Effective =
  | { ok: true; field: IdxField; table: IdxTable; movedFrom: IdxField | null }
  | { ok: false; field: IdxField | null; table: IdxTable | null; problem: string };

const overlaps = (ids: number[], active: Set<number>) => ids.some((i) => active.has(i));

/**
 * Every source table and field of a model (removed ones too, so a binding can say what it lost), with which are in the
 * model now. A table or field built from demand is in the model while at least one demand file that uses it is.
 */
export async function loadSourceIndex(x: Db, modelId: number) {
  const demandFiles = await x
    .select({ id: demandFilesTable.id, removedAt: demandFilesTable.removedAt })
    .from(demandFilesTable)
    .where(eq(demandFilesTable.modelId, modelId));
  const activeDemand = new Set(demandFiles.filter((d) => !d.removedAt).map((d) => d.id));
  const files = await x.select().from(sourceFilesTable).where(eq(sourceFilesTable.modelId, modelId));
  const fileById = new Map(files.map((f) => [f.id, f]));
  const tableRows = files.length ? await x.select().from(sourceTablesTable).where(inArray(sourceTablesTable.sourceFileId, files.map((f) => f.id))) : [];
  const fieldRows = tableRows.length ? await x.select().from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, tableRows.map((t) => t.id))) : [];
  const tables = new Map<number, IdxTable>();
  for (const t of tableRows) {
    const file = fileById.get(t.sourceFileId)!;
    const fromDemand = file.origin === "demand";
    tables.set(t.id, { ...t, file, fromDemand, active: !file.removedAt && (!fromDemand || overlaps(t.demandFileIds, activeDemand)) });
  }
  const fields = new Map<number, IdxField>();
  for (const f of fieldRows) {
    const t = tables.get(f.sourceTableId)!;
    fields.set(f.id, { ...f, active: t.active && (!t.fromDemand || overlaps(f.demandFileIds, activeDemand)) });
  }
  const fieldsOf = (tableId: number) => [...fields.values()].filter((f) => f.sourceTableId === tableId).sort((a, b) => a.ordinal - b.ordinal);

  function effective(fieldId: number): Effective {
    const f = fields.get(fieldId) ?? null;
    if (!f) return { ok: false, field: null, table: null, problem: "The source field it used was deleted" };
    const t = tables.get(f.sourceTableId)!;
    if (t.fromDemand && t.replacedByTableId) {
      const real = tables.get(t.replacedByTableId);
      const rf = real?.active ? fieldsOf(real.id).find((x) => canon(x.name) === canon(f.name)) : undefined;
      if (real?.active && rf) return { ok: true, field: { ...rf, active: true }, table: real, movedFrom: f };
    }
    if (f.active) return { ok: true, field: f, table: t, movedFrom: null };
    const why = t.file.removedAt ? `${t.file.fileName} was removed` : t.fromDemand ? "the demand files that used it were removed" : "it is no longer in its source";
    return { ok: false, field: f, table: t, problem: `Its source field ${t.name}.${f.name} is gone: ${why}` };
  }

  return { tables, fields, fieldsOf, effective, activeDemand };
}
export type SourceIndex = Awaited<ReturnType<typeof loadSourceIndex>>;

/**
 * Real files take over: a table built from demand is replaced by an active real table with the same name (case,
 * plural and schema aside), unless the user reversed that. Runs whenever sources or demand change.
 */
export async function matchDemandTables(x: Db, modelId: number) {
  const files = await x
    .select()
    .from(sourceFilesTable)
    .where(and(eq(sourceFilesTable.modelId, modelId), isNull(sourceFilesTable.removedAt)));
  if (!files.some((f) => f.origin === "demand")) {
    // tables of removed demand-built files keep their state; nothing to do
    return;
  }
  const tables = await x.select().from(sourceTablesTable).where(inArray(sourceTablesTable.sourceFileId, files.map((f) => f.id)));
  const origin = new Map(files.map((f) => [f.id, f.origin]));
  const real = tables.filter((t) => origin.get(t.sourceFileId) === "file");
  for (const d of tables.filter((t) => origin.get(t.sourceFileId) === "demand")) {
    const same = real.filter((r) => canon(r.name) === canon(d.name));
    const best = d.keepSeparate ? undefined : (same.find((r) => plain(r.schemaName ?? "") === plain(d.schemaName ?? "")) ?? same[0]);
    const want = best?.id ?? null;
    if (d.replacedByTableId !== want) await x.update(sourceTablesTable).set({ replacedByTableId: want }).where(eq(sourceTablesTable.id, d.id));
  }
}
