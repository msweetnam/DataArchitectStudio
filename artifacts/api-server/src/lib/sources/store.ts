import { targetDependents } from "../design/problems";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import {
  db,
  modelsTable,
  sourceFilesTable,
  sourceTablesTable,
  sourceFieldsTable,
  sourceLinksTable,
  sourceCorrectionsTable,
  demandFilesTable,
  type SourceFileRow,
  type SourceTableRow,
  type SourceFieldRow,
  type SourceLinkRow,
  type SourceKey,
} from "@workspace/db";
import type { ReadField, ReadResult, ReadTable } from "./types";
import { suggestLinks, type LinkTable } from "./links";
import { loadSourceIndex, matchDemandTables } from "../demand/sourceIndex";
import { canon } from "../demand/match";
import { demandDependents } from "../demand/store";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Db = typeof db | Tx;

export class SourceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const FIELD_SEP = "\u001f";

function fieldValues(f: ReadField, keepSamples: boolean) {
  const stats = f.stats && !keepSamples ? { ...f.stats, min: undefined, max: undefined } : f.stats;
  return {
    origKey: f.key,
    name: f.name,
    ordinal: f.ordinal,
    sourceType: f.sourceType,
    typeOrigin: f.typeOrigin,
    logicalType: f.logicalType,
    nullable: f.nullable,
    isKey: f.isKey,
    confidence: f.confidence,
    confidenceNote: f.confidenceNote,
    samples: keepSamples ? f.samples : [],
    stats: stats ? (JSON.parse(JSON.stringify(stats)) as typeof stats) : null,
    valueHashes: keepSamples ? f.valueHashes : [],
    definition: f.definition,
  };
}

function tableValues(t: ReadTable, ordinal: number) {
  return {
    origKey: t.key,
    name: t.name,
    schemaName: t.schemaName,
    path: t.path,
    definition: t.definition,
    structure: t.structure,
    rowCount: t.rowCount,
    keys: t.keys,
    ordinal,
  };
}

async function keepSamplesFor(x: Db, modelId: number): Promise<boolean> {
  const [m] = await x.select({ keep: modelsTable.keepSampleValues }).from(modelsTable).where(eq(modelsTable.id, modelId));
  if (!m) throw new SourceError(404, "Model not found");
  return m.keep;
}

/** Insert (or, on re-read, update in place by origKey) the declared and nested links the file states. */
async function writeStatedLinks(x: Db, modelId: number, result: ReadResult, tableIds: Map<string, number>) {
  const fieldRows = tableIds.size
    ? await x.select().from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, [...tableIds.values()]))
    : [];
  const fieldId = (tableId: number, key: string) => fieldRows.find((f) => f.sourceTableId === tableId && f.origKey === key)?.id;
  const existing = tableIds.size
    ? await x
        .select()
        .from(sourceLinksTable)
        .where(and(inArray(sourceLinksTable.childTableId, [...tableIds.values()]), inArray(sourceLinksTable.origin, ["declared", "nested"])))
    : [];
  const kept = new Set<number>();
  for (const l of result.links) {
    const c = tableIds.get(l.childTable);
    const p = tableIds.get(l.parentTable);
    if (!c || !p) continue;
    const childFieldIds = l.childFields.map((k) => fieldId(c, k)).filter((n): n is number => !!n);
    const parentFieldIds = l.parentFields.map((k) => fieldId(p, k)).filter((n): n is number => !!n);
    const same = existing.find((e) => e.childTableId === c && e.parentTableId === p && e.origin === l.origin && !kept.has(e.id));
    if (same) {
      kept.add(same.id);
      await x.update(sourceLinksTable).set({ childFieldIds, parentFieldIds, evidence: [l.evidence] }).where(eq(sourceLinksTable.id, same.id));
    } else {
      await x.insert(sourceLinksTable).values({
        modelId,
        childTableId: c,
        parentTableId: p,
        childFieldIds,
        parentFieldIds,
        origin: l.origin,
        status: "confirmed",
        decidedBy: "app",
        score: 1,
        evidence: [l.evidence],
      });
    }
  }
  const gone = existing.filter((e) => !kept.has(e.id) && e.decidedBy !== "user").map((e) => e.id);
  if (gone.length) await x.delete(sourceLinksTable).where(inArray(sourceLinksTable.id, gone));
}

async function insertTables(x: Db, fileId: number, tables: ReadTable[], keepSamples: boolean, startOrdinal = 0) {
  const ids = new Map<string, number>();
  for (let i = 0; i < tables.length; i++) {
    const t = tables[i]!;
    const [row] = await x
      .insert(sourceTablesTable)
      .values({ sourceFileId: fileId, ...tableValues(t, startOrdinal + i) })
      .returning({ id: sourceTablesTable.id });
    ids.set(t.key, row!.id);
    if (t.fields.length) await x.insert(sourceFieldsTable).values(t.fields.map((f) => ({ sourceTableId: row!.id, ...fieldValues(f, keepSamples) })));
  }
  return ids;
}

async function setParents(x: Db, tables: ReadTable[], ids: Map<string, number>) {
  for (const t of tables) {
    const id = ids.get(t.key)!;
    const parent = t.parentKey ? (ids.get(t.parentKey) ?? null) : null;
    await x.update(sourceTablesTable).set({ parentTableId: parent }).where(eq(sourceTablesTable.id, id));
  }
}

/** Add a source file that has been read to a model. */
export async function addSource(modelId: number, fileName: string, result: ReadResult): Promise<number> {
  return db.transaction(async (tx) => {
    const keep = await keepSamplesFor(tx, modelId);
    const [file] = await tx
      .insert(sourceFilesTable)
      .values({
        modelId,
        name: fileName.replace(/\.[^.]+$/, ""),
        fileName,
        kind: result.kind,
        format: result.format,
        structure: result.structure,
        bytesTotal: result.bytesTotal,
        bytesRead: result.bytesRead,
        rowsRead: result.rowsRead,
        problems: result.problems,
        problemCount: result.problemCount,
      })
      .returning();
    const ids = await insertTables(tx, file!.id, result.tables, keep);
    await setParents(tx, result.tables, ids);
    await writeStatedLinks(tx, modelId, result, ids);
    await matchDemandTables(tx, modelId);
    await refreshSuggestions(tx, modelId);
    return file!.id;
  });
}

// ---------- suggestions ----------

/**
 * Work the suggested links out again over the model's sources. A link the user decided on (confirmed or rejected) is
 * never changed or suggested again; app suggestions that no longer hold are dropped.
 */
export async function refreshSuggestions(x: Db, modelId: number) {
  const files = await x
    .select({ id: sourceFilesTable.id })
    .from(sourceFilesTable)
    .where(and(eq(sourceFilesTable.modelId, modelId), isNull(sourceFilesTable.removedAt)));
  const fileIds = files.map((f) => f.id);
  const tables = fileIds.length ? await x.select().from(sourceTablesTable).where(inArray(sourceTablesTable.sourceFileId, fileIds)) : [];
  const fields = tables.length
    ? await x.select().from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, tables.map((t) => t.id)))
    : [];
  const linkTables: LinkTable[] = tables.map((t) => {
    const fs = fields.filter((f) => f.sourceTableId === t.id).sort((a, b) => a.ordinal - b.ordinal);
    const pk = (t.keys as SourceKey[]).find((k) => k.kind === "primary");
    return {
      id: t.id,
      name: t.name,
      fileId: t.sourceFileId,
      primary: pk ? pk.fields.map((k) => fs.find((f) => f.origKey === k)?.id).filter((n): n is number => !!n) : [],
      fields: fs.map((f) => ({ id: f.id, name: f.name, logicalType: f.logicalType, isKey: f.isKey, valueHashes: f.valueHashes })),
    };
  });
  const suggestions = suggestLinks(linkTables);
  const existing = await x.select().from(sourceLinksTable).where(eq(sourceLinksTable.modelId, modelId));
  const activeTable = new Set(tables.map((t) => t.id));
  const sameFields = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  const covers = (e: SourceLinkRow, s: { childTableId: number; childFieldIds: number[] }) =>
    e.childTableId === s.childTableId && sameFields(e.childFieldIds, s.childFieldIds);
  const kept = new Set<number>();
  for (const s of suggestions) {
    // the file already states this link, or the user already decided about this field
    const decided = existing.find((e) => covers(e, s) && (e.origin !== "suggested" || e.decidedBy === "user"));
    if (decided) continue;
    if (existing.some((e) => e.origin !== "suggested" && e.childTableId === s.childTableId && e.parentTableId === s.parentTableId)) continue;
    const mine = existing.find((e) => e.origin === "suggested" && e.decidedBy === "app" && covers(e, s) && e.parentTableId === s.parentTableId);
    if (mine) {
      kept.add(mine.id);
      await x.update(sourceLinksTable).set({ score: s.score, evidence: s.evidence, parentFieldIds: s.parentFieldIds }).where(eq(sourceLinksTable.id, mine.id));
    } else {
      const [row] = await x
        .insert(sourceLinksTable)
        .values({ modelId, ...s, origin: "suggested", status: "suggested", decidedBy: "app" })
        .returning({ id: sourceLinksTable.id });
      kept.add(row!.id);
    }
  }
  // drop app suggestions that no longer hold (between tables that are still there; removed sources keep theirs for undo)
  const stale = existing
    .filter((e) => e.origin === "suggested" && e.decidedBy === "app" && !kept.has(e.id) && activeTable.has(e.childTableId) && activeTable.has(e.parentTableId))
    .map((e) => e.id);
  if (stale.length) await x.delete(sourceLinksTable).where(inArray(sourceLinksTable.id, stale));
}

// ---------- reading back ----------

export type SourcesView = Awaited<ReturnType<typeof getSources>>;

export async function getSources(modelId: number) {
  const keep = await keepSamplesFor(db, modelId);
  const idx = await loadSourceIndex(db, modelId);
  const demandNames = new Map(
    (await db.select({ id: demandFilesTable.id, fileName: demandFilesTable.fileName }).from(demandFilesTable).where(eq(demandFilesTable.modelId, modelId))).map((d) => [d.id, d.fileName]),
  );
  const demandRefs = (ids: number[]) => ids.filter((i) => idx.activeDemand.has(i)).map((id) => ({ id, fileName: demandNames.get(id) ?? "" }));
  const files = await db
    .select()
    .from(sourceFilesTable)
    .where(and(eq(sourceFilesTable.modelId, modelId), isNull(sourceFilesTable.removedAt)))
    .orderBy(sourceFilesTable.id);
  const fileIds = files.map((f) => f.id);
  const allTables = fileIds.length
    ? await db.select().from(sourceTablesTable).where(inArray(sourceTablesTable.sourceFileId, fileIds)).orderBy(sourceTablesTable.sourceFileId, sourceTablesTable.ordinal)
    : [];
  // tables and fields built from demand are shown while a demand file that uses them is in the model
  const tables = allTables.filter((t) => idx.tables.get(t.id)?.active);
  const tableIds = tables.map((t) => t.id);
  const allFields = tableIds.length
    ? await db.select().from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, tableIds)).orderBy(sourceFieldsTable.ordinal)
    : [];
  const activeReal = (t: SourceTableRow) => {
    const r = t.replacedByTableId ? idx.tables.get(t.replacedByTableId) : undefined;
    return r?.active ? r : undefined;
  };
  const tableById = new Map(tables.map((t) => [t.id, t]));
  // a field built from demand that a real file now holds shows on the real table instead
  const movedTo = new Map<number, number>();
  const fields = allFields.filter((f) => {
    if (!idx.fields.get(f.id)?.active) return false;
    const real = activeReal(tableById.get(f.sourceTableId)!);
    if (!real) return true;
    const rf = idx.fieldsOf(real.id).find((x) => x.active && canon(x.name) === canon(f.name));
    if (rf) movedTo.set(f.id, rf.id);
    return !rf;
  });
  const corrections = fileIds.length ? await db.select().from(sourceCorrectionsTable).where(inArray(sourceCorrectionsTable.sourceFileId, fileIds)) : [];
  const fieldTable = new Map(allFields.map((f) => [f.id, f.sourceTableId]));
  const mapField = (id: number) => movedTo.get(id) ?? id;
  const links = tableIds.length
    ? (
        await db
          .select()
          .from(sourceLinksTable)
          .where(and(eq(sourceLinksTable.modelId, modelId), inArray(sourceLinksTable.childTableId, tableIds), inArray(sourceLinksTable.parentTableId, tableIds)))
          .orderBy(sourceLinksTable.id)
      )
        .filter((l) => l.origin !== "demand" || l.demandFileIds.some((d) => idx.activeDemand.has(d)))
        .map((l) => {
          if (l.origin !== "demand") return l;
          const childFieldIds = l.childFieldIds.map(mapField);
          const parentFieldIds = l.parentFieldIds.map(mapField);
          const tableOf = (id: number) => idx.fields.get(id)?.sourceTableId ?? fieldTable.get(id)!;
          return { ...l, childFieldIds, parentFieldIds, childTableId: tableOf(childFieldIds[0]!), parentTableId: tableOf(parentFieldIds[0]!) };
        })
    : [];
  // a table built from demand that a real file has fully taken over is not shown (the takeover is listed as an assumption)
  const shown = tables.filter((t) => !activeReal(t) || fields.some((f) => f.sourceTableId === t.id));
  const correctedProps = (fileId: number, kind: string, key: string) =>
    corrections.filter((c) => c.sourceFileId === fileId && c.objectKind === kind && c.objectKey === key).map((c) => c.property);
  const linkTables = new Map<number, SourceTableRow>([...idx.tables.values()].map((t) => [t.id, t]));
  return {
    modelId,
    keepSampleValues: keep,
    files: files
      .map((f) => ({ ...serializeFile(f, shown.filter((t) => t.sourceFileId === f.id).length), demandFileName: f.demandFileId ? (demandNames.get(f.demandFileId) ?? null) : null }))
      .filter((f) => f.origin === "file" || f.tableCount > 0),
    tables: shown.map((t) => {
      const real = activeReal(t);
      const sameName = t.keepSeparate ? [...idx.tables.values()].find((r) => !r.fromDemand && r.active && canon(r.name) === canon(t.name)) : undefined;
      return {
        ...serializeTable(t),
        corrected: correctedProps(t.sourceFileId, "table", t.origKey),
        demandFiles: demandRefs(t.demandFileIds),
        replacedByTableId: real?.id ?? null,
        replacedByName: real ? `${real.name} (${real.file.fileName})` : null,
        keptApartFrom: sameName ? `${sameName.name} (${sameName.file.fileName})` : null,
        fields: fields
          .filter((f) => f.sourceTableId === t.id)
          .map((f) => ({
            ...serializeField(f),
            demandFiles: demandRefs(f.demandFileIds),
            corrected: correctedProps(t.sourceFileId, "field", `${t.origKey}${FIELD_SEP}${f.origKey}`),
          })),
      };
    }),
    links: links.map((l) => serializeLink(l, linkTables)),
  };
}

export function serializeFile(f: SourceFileRow, tableCount: number) {
  return {
    id: f.id,
    modelId: f.modelId,
    name: f.name,
    fileName: f.fileName,
    kind: f.kind,
    format: f.format,
    structure: f.structure,
    bytesTotal: f.bytesTotal,
    bytesRead: f.bytesRead,
    rowsRead: f.rowsRead,
    problems: f.problems,
    problemCount: f.problemCount,
    version: f.version,
    origin: f.origin,
    tableCount,
    createdAt: f.createdAt.toISOString(),
    updatedAt: f.updatedAt.toISOString(),
  };
}
function serializeTable(t: SourceTableRow) {
  return {
    id: t.id,
    sourceFileId: t.sourceFileId,
    name: t.name,
    schemaName: t.schemaName,
    path: t.path,
    parentTableId: t.parentTableId,
    definition: t.definition,
    structure: t.structure,
    rowCount: t.rowCount,
    keys: t.keys,
  };
}
function serializeField(f: SourceFieldRow) {
  return {
    id: f.id,
    sourceTableId: f.sourceTableId,
    name: f.name,
    ordinal: f.ordinal,
    sourceType: f.sourceType,
    typeOrigin: f.typeOrigin,
    logicalType: f.logicalType,
    nullable: f.nullable,
    isKey: f.isKey,
    confidence: f.confidence,
    confidenceNote: f.confidenceNote,
    samples: f.samples,
    stats: f.stats ?? null,
    definition: f.definition,
  };
}
function serializeLink(l: SourceLinkRow, tables: Map<number, SourceTableRow>) {
  return {
    id: l.id,
    childTableId: l.childTableId,
    parentTableId: l.parentTableId,
    childFieldIds: l.childFieldIds,
    parentFieldIds: l.parentFieldIds,
    childTableName: tables.get(l.childTableId)?.name ?? "",
    parentTableName: tables.get(l.parentTableId)?.name ?? "",
    origin: l.origin,
    status: l.status,
    decidedBy: l.decidedBy,
    score: l.score,
    evidence: l.evidence,
  };
}

// ---------- corrections ----------

const TABLE_PROPS = ["name", "definition"] as const;
const FIELD_PROPS = ["name", "logicalType", "nullable", "isKey", "definition"] as const;
type TableProp = (typeof TABLE_PROPS)[number];
type FieldProp = (typeof FIELD_PROPS)[number];

async function loadTable(x: Db, id: number) {
  const [t] = await x.select().from(sourceTablesTable).where(eq(sourceTablesTable.id, id));
  if (!t) throw new SourceError(404, "Source table not found");
  const [file] = await x.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, t.sourceFileId));
  return { table: t, file: file! };
}

async function saveCorrection(x: Db, fileId: number, kind: "table" | "field", key: string, property: string, value: unknown) {
  await x
    .delete(sourceCorrectionsTable)
    .where(
      and(
        eq(sourceCorrectionsTable.sourceFileId, fileId),
        eq(sourceCorrectionsTable.objectKind, kind),
        eq(sourceCorrectionsTable.objectKey, key),
        eq(sourceCorrectionsTable.property, property),
      ),
    );
  await x.insert(sourceCorrectionsTable).values({ sourceFileId: fileId, objectKind: kind, objectKey: key, property, value });
}

/** The table's primary key follows the fields marked as key. */
async function syncPrimaryKey(x: Db, tableId: number) {
  const [t] = await x.select().from(sourceTablesTable).where(eq(sourceTablesTable.id, tableId));
  const fs = await x.select().from(sourceFieldsTable).where(eq(sourceFieldsTable.sourceTableId, tableId)).orderBy(sourceFieldsTable.ordinal);
  const pk = fs.filter((f) => f.isKey).map((f) => f.origKey);
  const others = (t!.keys as SourceKey[]).filter((k) => k.kind !== "primary");
  const old = (t!.keys as SourceKey[]).find((k) => k.kind === "primary");
  const keys: SourceKey[] = pk.length ? [{ kind: "primary", name: old?.name ?? null, fields: pk }, ...others] : others;
  await x.update(sourceTablesTable).set({ keys }).where(eq(sourceTablesTable.id, tableId));
}

export async function correctTable(id: number, patch: Partial<Record<TableProp, string>>) {
  return db.transaction(async (tx) => {
    const { table, file } = await loadTable(tx, id);
    const set: Partial<Record<TableProp, string>> = {};
    for (const p of TABLE_PROPS) {
      const v = patch[p];
      if (v === undefined) continue;
      if (p === "name" && !v.trim()) throw new SourceError(400, "A table needs a name");
      set[p] = p === "name" ? v.trim() : v;
      await saveCorrection(tx, file.id, "table", table.origKey, p, set[p]);
    }
    if (Object.keys(set).length) await tx.update(sourceTablesTable).set(set).where(eq(sourceTablesTable.id, id));
    if (set.name) await refreshSuggestions(tx, file.modelId);
    return file.modelId;
  });
}

export async function correctField(id: number, patch: Partial<{ name: string; logicalType: string; nullable: boolean; isKey: boolean; definition: string }>) {
  return db.transaction(async (tx) => {
    const [f] = await tx.select().from(sourceFieldsTable).where(eq(sourceFieldsTable.id, id));
    if (!f) throw new SourceError(404, "Source field not found");
    const { table, file } = await loadTable(tx, f.sourceTableId);
    const set: Record<string, unknown> = {};
    for (const p of FIELD_PROPS) {
      const v = patch[p];
      if (v === undefined) continue;
      if ((p === "name" || p === "logicalType") && !String(v).trim()) throw new SourceError(400, `The ${p === "name" ? "name" : "logical type"} cannot be empty`);
      set[p] = typeof v === "string" && p !== "definition" ? v.trim() : v;
      await saveCorrection(tx, file.id, "field", `${table.origKey}${FIELD_SEP}${f.origKey}`, p, set[p]);
    }
    if (!Object.keys(set).length) return file.modelId;
    if (set["logicalType"] !== undefined || set["isKey"] !== undefined || set["nullable"] !== undefined) {
      set["confidence"] = 1;
      set["confidenceNote"] = "Corrected by you";
    }
    await tx.update(sourceFieldsTable).set(set).where(eq(sourceFieldsTable.id, id));
    if (set["isKey"] !== undefined) await syncPrimaryKey(tx, table.id);
    await refreshSuggestions(tx, file.modelId);
    return file.modelId;
  });
}

// ---------- re-read ----------

export type RereadChange = { kind: "added" | "removed" | "changed"; table: string; field: string | null; detail: string };
export type RereadDiff = { changes: RereadChange[]; correctionsKept: string[]; correctionsLost: string[] };

const describe = (p: string) => ({ logicalType: "logical type", sourceType: "type", nullable: "can be empty", isKey: "key", name: "name", definition: "definition" })[p] ?? p;
const show = (v: unknown) => (typeof v === "boolean" ? (v ? "yes" : "no") : String(v));

/**
 * Re-read a source from a newer version of its file. Tables and fields are matched by their key in the file and
 * updated in place, so links and corrections keep pointing at them; corrections are applied again where the object
 * still exists.
 */
export async function rereadSource(fileId: number, fileName: string, result: ReadResult): Promise<{ modelId: number; diff: RereadDiff }> {
  return db.transaction(async (tx) => {
    const [file] = await tx.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, fileId));
    if (!file || file.removedAt) throw new SourceError(404, "Source not found");
    if (file.origin === "demand") throw new SourceError(400, "This source was built from demand files; add the real file as a new source and it will take over");
    if (result.kind !== file.kind) throw new SourceError(400, `This source was read from a ${file.kind} file; the new file is ${result.kind}`);
    const keep = await keepSamplesFor(tx, file.modelId);
    const oldTables = await tx.select().from(sourceTablesTable).where(eq(sourceTablesTable.sourceFileId, fileId));
    const oldFields = oldTables.length
      ? await tx.select().from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, oldTables.map((t) => t.id)))
      : [];
    const corrections = await tx.select().from(sourceCorrectionsTable).where(eq(sourceCorrectionsTable.sourceFileId, fileId));
    const correctedFieldProps = new Set(corrections.filter((c) => c.objectKind === "field").map((c) => `${c.objectKey}${FIELD_SEP}${c.property}`));
    const changes: RereadChange[] = [];
    const ids = new Map<string, number>();
    const newKeys = new Set(result.tables.map((t) => t.key));

    for (let i = 0; i < result.tables.length; i++) {
      const t = result.tables[i]!;
      const old = oldTables.find((o) => o.origKey === t.key);
      if (!old) {
        const added = await insertTables(tx, fileId, [t], keep, i);
        ids.set(t.key, added.get(t.key)!);
        changes.push({ kind: "added", table: t.name, field: null, detail: `New ${t.fields.length ? `with ${t.fields.length} fields` : ""}`.trim() });
        continue;
      }
      ids.set(t.key, old.id);
      await tx.update(sourceTablesTable).set(tableValues(t, i)).where(eq(sourceTablesTable.id, old.id));
      const olds = oldFields.filter((f) => f.sourceTableId === old.id);
      for (const f of t.fields) {
        const of = olds.find((o) => o.origKey === f.key);
        const v = fieldValues(f, keep);
        if (!of) {
          await tx.insert(sourceFieldsTable).values({ sourceTableId: old.id, ...v });
          changes.push({ kind: "added", table: t.name, field: f.name, detail: `New field, ${f.logicalType}` });
          continue;
        }
        for (const p of ["sourceType", "logicalType", "nullable", "isKey"] as const) {
          if (of[p] === v[p]) continue;
          // a corrected property holds the user's value, not what the file said before: the correction still applies
          if (correctedFieldProps.has(`${old.origKey}${FIELD_SEP}${of.origKey}${FIELD_SEP}${p}`)) continue;
          changes.push({ kind: "changed", table: t.name, field: f.name, detail: `${describe(p)}: ${show(of[p])} → ${show(v[p])}` });
        }
        await tx.update(sourceFieldsTable).set(v).where(eq(sourceFieldsTable.id, of.id));
      }
      for (const of of olds) {
        if (t.fields.some((f) => f.key === of.origKey)) continue;
        await tx.delete(sourceFieldsTable).where(eq(sourceFieldsTable.id, of.id));
        changes.push({ kind: "removed", table: t.name, field: of.name, detail: "No longer in the file" });
      }
    }
    for (const o of oldTables) {
      if (newKeys.has(o.origKey)) continue;
      await tx.delete(sourceTablesTable).where(eq(sourceTablesTable.id, o.id));
      changes.push({ kind: "removed", table: o.name, field: null, detail: "No longer in the file" });
    }
    await setParents(tx, result.tables, ids);

    // apply the user's corrections again
    const kept: string[] = [];
    const lost: string[] = [];
    const tables = await tx.select().from(sourceTablesTable).where(eq(sourceTablesTable.sourceFileId, fileId));
    const fields = tables.length ? await tx.select().from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, tables.map((t) => t.id))) : [];
    const keyTables = new Set<number>();
    for (const c of corrections) {
      if (c.objectKind === "table") {
        const t = tables.find((x) => x.origKey === c.objectKey);
        const label = `${t?.name ?? c.objectKey}: ${describe(c.property)} = ${show(c.value)}`;
        if (!t) {
          lost.push(`${c.objectKey}: ${describe(c.property)} = ${show(c.value)} (the table is no longer in the file)`);
          continue;
        }
        await tx.update(sourceTablesTable).set({ [c.property]: c.value }).where(eq(sourceTablesTable.id, t.id));
        kept.push(label);
      } else {
        const [tk, fk] = c.objectKey.split(FIELD_SEP);
        const t = tables.find((x) => x.origKey === tk);
        const f = t && fields.find((x) => x.sourceTableId === t.id && x.origKey === fk);
        if (!t || !f) {
          lost.push(`${tk}.${fk}: ${describe(c.property)} = ${show(c.value)} (the field is no longer in the file)`);
          continue;
        }
        const set: Record<string, unknown> = { [c.property]: c.value };
        if (["logicalType", "isKey", "nullable"].includes(c.property)) Object.assign(set, { confidence: 1, confidenceNote: "Corrected by you" });
        await tx.update(sourceFieldsTable).set(set).where(eq(sourceFieldsTable.id, f.id));
        if (c.property === "isKey") keyTables.add(t.id);
        kept.push(`${t.name}.${f.name}: ${describe(c.property)} = ${show(c.value)}`);
      }
    }
    for (const id of keyTables) await syncPrimaryKey(tx, id);

    await tx
      .update(sourceFilesTable)
      .set({
        fileName,
        format: result.format,
        structure: result.structure,
        bytesTotal: result.bytesTotal,
        bytesRead: result.bytesRead,
        rowsRead: result.rowsRead,
        problems: result.problems,
        problemCount: result.problemCount,
        version: file.version + 1,
      })
      .where(eq(sourceFilesTable.id, fileId));
    await writeStatedLinks(tx, file.modelId, result, ids);
    await matchDemandTables(tx, file.modelId);
    await refreshSuggestions(tx, file.modelId);
    return { modelId: file.modelId, diff: { changes, correctionsKept: kept, correctionsLost: lost } };
  });
}

// ---------- remove / restore ----------

export async function removePreview(fileId: number) {
  const [file] = await db.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, fileId));
  if (!file || file.removedAt) throw new SourceError(404, "Source not found");
  const tables = await db.select().from(sourceTablesTable).where(eq(sourceTablesTable.sourceFileId, fileId)).orderBy(sourceTablesTable.ordinal);
  const ids = tables.map((t) => t.id);
  const fields = ids.length ? await db.select({ id: sourceFieldsTable.id, t: sourceFieldsTable.sourceTableId }).from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, ids)) : [];
  const links = ids.length
    ? await db
        .select()
        .from(sourceLinksTable)
        .where(and(eq(sourceLinksTable.modelId, file.modelId), or(inArray(sourceLinksTable.childTableId, ids), inArray(sourceLinksTable.parentTableId, ids))))
    : [];
  const otherIds = [...new Set(links.flatMap((l) => [l.childTableId, l.parentTableId]).filter((id) => !ids.includes(id)))];
  const others = otherIds.length ? await db.select().from(sourceTablesTable).where(inArray(sourceTablesTable.id, otherIds)) : [];
  const byId = new Map([...tables, ...others].map((t) => [t.id, t]));
  return {
    sourceFileId: fileId,
    fileName: file.fileName,
    tables: tables.map((t) => ({ id: t.id, name: t.name, fieldCount: fields.filter((f) => f.t === t.id).length })),
    links: links
      .filter((l) => l.status !== "rejected")
      .map((l) => ({ ...serializeLink(l, byId), crossSource: !(ids.includes(l.childTableId) && ids.includes(l.parentTableId)) })),
    // demand items built on this source: they will show as gaps once it is removed
    // target tables built on it and demand items using it: marked as problems once it is removed
    dependents: [...(await targetDependents(file.modelId, fileId)), ...(await demandDependents(fileId))],
  };
}

export async function removeSource(fileId: number) {
  return db.transaction(async (tx) => {
    const [file] = await tx.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, fileId));
    if (!file || file.removedAt) throw new SourceError(404, "Source not found");
    if (file.origin === "demand") throw new SourceError(400, "This source was built from demand files; remove those demand files instead");
    await tx.update(sourceFilesTable).set({ removedAt: new Date() }).where(eq(sourceFilesTable.id, fileId));
    await matchDemandTables(tx, file.modelId);
    return file.modelId;
  });
}

export async function restoreSource(fileId: number) {
  return db.transaction(async (tx) => {
    const [file] = await tx.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, fileId));
    if (!file) throw new SourceError(404, "Source not found");
    if (!file.removedAt) return file.modelId;
    await tx.update(sourceFilesTable).set({ removedAt: null }).where(eq(sourceFilesTable.id, fileId));
    await matchDemandTables(tx, file.modelId);
    await refreshSuggestions(tx, file.modelId);
    return file.modelId;
  });
}

// ---------- links ----------

export async function setLinkStatus(id: number, status: "suggested" | "confirmed" | "rejected") {
  const [l] = await db.select().from(sourceLinksTable).where(eq(sourceLinksTable.id, id));
  if (!l) throw new SourceError(404, "Link not found");
  if (l.origin === "user" || status === "suggested") throw new SourceError(400, "Confirm or reject an existing source link, or delete a link you added");
  await db.update(sourceLinksTable).set({ status, decidedBy: "user" }).where(eq(sourceLinksTable.id, id));
  return l.modelId;
}

export async function createUserLink(modelId: number, childFieldIds: number[], parentFieldIds: number[]) {
  if (!childFieldIds.length || childFieldIds.length !== parentFieldIds.length) throw new SourceError(400, "Pick the same number of fields on each side");
  const view = await getSources(modelId);
  const tableOf = (ids: number[]) => {
    if (new Set(ids).size !== ids.length) throw new SourceError(400, "Use each field only once per link");
    const table = view.tables.find(t => ids.every(id => t.fields.some(f => f.id === id)));
    if (!table) throw new SourceError(400, "Choose fields from one active table in this model on each side");
    return table.id;
  };
  const childTableId = tableOf(childFieldIds);
  const parentTableId = tableOf(parentFieldIds);
  if (childTableId === parentTableId) throw new SourceError(400, "Choose two different tables");
  if (view.links.some(l => l.status !== "rejected" && l.childFieldIds.length === childFieldIds.length &&
    childFieldIds.every((id, i) => l.parentFieldIds[l.childFieldIds.indexOf(id)] === parentFieldIds[i]))) {
    throw new SourceError(409, "These fields are already linked. Select the existing link to review it.");
  }
  const [row] = await db
    .insert(sourceLinksTable)
    .values({ modelId, childTableId, parentTableId, childFieldIds, parentFieldIds, origin: "user", status: "confirmed", decidedBy: "user", score: 1, evidence: ["Added by you"] })
    .returning({ id: sourceLinksTable.id });
  return row!.id;
}

export async function deleteUserLink(id: number) {
  const [l] = await db.select().from(sourceLinksTable).where(eq(sourceLinksTable.id, id));
  if (!l) throw new SourceError(404, "Link not found");
  if (l.origin !== "user") throw new SourceError(400, "Only links you added can be deleted; reject this one instead");
  await db.delete(sourceLinksTable).where(eq(sourceLinksTable.id, id));
  return l.modelId;
}

// ---------- sample values ----------

/** Turn sample values on or off for a model. Off clears every sample, min/max and value fingerprint already kept. */
export async function setKeepSamples(modelId: number, keep: boolean) {
  await db.transaction(async (tx) => {
    await tx.update(modelsTable).set({ keepSampleValues: keep }).where(eq(modelsTable.id, modelId));
    if (keep) return;
    const files = await tx.select({ id: sourceFilesTable.id }).from(sourceFilesTable).where(eq(sourceFilesTable.modelId, modelId));
    if (!files.length) return;
    const tables = await tx.select({ id: sourceTablesTable.id }).from(sourceTablesTable).where(inArray(sourceTablesTable.sourceFileId, files.map((f) => f.id)));
    if (!tables.length) return;
    const fields = await tx.select().from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, tables.map((t) => t.id)));
    for (const f of fields) {
      if (!f.samples.length && !f.valueHashes.length && !(f.stats && (f.stats.min !== undefined || f.stats.max !== undefined))) continue;
      const stats = f.stats ? { ...f.stats } : null;
      if (stats) {
        delete stats.min;
        delete stats.max;
      }
      await tx.update(sourceFieldsTable).set({ samples: [], valueHashes: [], stats }).where(eq(sourceFieldsTable.id, f.id));
    }
    await refreshSuggestions(tx, modelId);
  });
}
