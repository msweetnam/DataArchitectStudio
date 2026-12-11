import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  db,
  demandFilesTable,
  demandItemsTable,
  demandRefsTable,
  demandBindingsTable,
  sourceFilesTable,
  sourceTablesTable,
  sourceFieldsTable,
  sourceLinksTable,
  type DemandItemRow,
  type SourceFieldRow,
} from "@workspace/db";
import { refreshSuggestions, SourceError } from "../sources/store";
import { canon, differences, label, plain, snake } from "./match";
import { loadSourceIndex, matchDemandTables, type Db, type IdxField, type IdxTable, type SourceIndex } from "./sourceIndex";
import type { DemandReadResult, FieldRef, FieldUsage, RawItem } from "./types";

export { SourceError as DemandError };

// ---------- types from use ----------

/** The type a field built from demand gets from how the demand uses it, with the reason and how sure that is. */
function typeFromUse(usage: FieldUsage, column: string, fileName: string): { logicalType: string; note: string; confidence: number } {
  switch (usage) {
    case "aggregate-number":
      return { logicalType: "Decimal(18,2)", note: `Summed or averaged in ${fileName}, so it is a number`, confidence: 0.8 };
    case "number":
      return { logicalType: "Decimal(18,2)", note: `Used in a calculation or compared with a number in ${fileName}, so it is a number`, confidence: 0.7 };
    case "date":
      return { logicalType: "Date", note: `Used as a date in ${fileName}`, confidence: 0.7 };
    case "string":
      return { logicalType: "String(255)", note: `Compared with text in ${fileName}`, confidence: 0.6 };
    case "join":
      return /(^|_)(id|key|code|no|num|number)$/i.test(snake(column))
        ? { logicalType: "Integer", note: `Joined on in ${fileName}; looks like a key, so a guess of Integer`, confidence: 0.4 }
        : { logicalType: "String(255)", note: `Joined on in ${fileName}; the type is a guess`, confidence: 0.3 };
    case "count":
      return { logicalType: /(^|_)id$/i.test(snake(column)) ? "Integer" : "String(255)", note: `Counted in ${fileName}; the type is a guess`, confidence: 0.3 };
    default:
      return { logicalType: "String(255)", note: `Grouped or listed in ${fileName}; the type is a guess`, confidence: 0.3 };
  }
}

// ---------- resolving what a demand file names ----------

type Resolved = {
  ref: FieldRef;
  field: IdxField;
  table: IdxTable;
  match: "exact" | "close" | "assumed" | "demand";
  confidence: number;
  note: string;
  alternatives: number[];
};

type Work = {
  x: Db;
  modelId: number;
  idx: SourceIndex;
  demandFileId: number;
  fileName: string;
  fileBase: string;
  /** the demand-built source file for this demand file, made when first needed */
  demandSourceId: number | null;
  /** tables this file resolved to so far, by id → uses; helps place unqualified names */
  tablesUsed: Map<number, number>;
  createdTables: number;
  createdFields: number;
  /** table names are the AI's guesses, not what the file says */
  guessedTables: boolean;
};

/** Tables a demand file's table name could mean, best first: real before built-from-demand, same schema first. */
function tableCandidates(w: Work, ref: FieldRef): IdxTable[] {
  if (!ref.table) return [];
  const c = canon(ref.table);
  return [...w.idx.tables.values()]
    .filter((t) => t.active && canon(t.name) === c && !(t.fromDemand && t.replacedByTableId && w.idx.tables.get(t.replacedByTableId)?.active))
    .sort((a, b) => {
      const s = (t: IdxTable) =>
        (t.fromDemand ? 0 : 4) + (plain(t.name) === plain(ref.table!) ? 2 : 0) + (ref.schema && plain(t.schemaName ?? "") === plain(ref.schema) ? 1 : 0);
      return s(b) - s(a);
    });
}

function fieldIn(w: Work, t: IdxTable, column: string): IdxField | undefined {
  const fs = w.idx.fieldsOf(t.id).filter((f) => f.active);
  return fs.find((f) => plain(f.name) === plain(column)) ?? fs.find((f) => canon(f.name) === canon(column));
}

function closeness(ref: FieldRef, t: IdxTable, f: IdxField) {
  const diff = differences(ref, { schema: t.schemaName, table: t.name, column: f.name });
  return diff;
}

/** Find the source field a demand file means, or build one from demand. */
async function resolve(w: Work, ref: FieldRef, fallbackTable: () => string): Promise<Resolved> {
  // 1. the file names the table
  const cands = tableCandidates(w, ref);
  for (const t of cands) {
    const f = fieldIn(w, t, ref.column);
    if (!f) continue;
    const others = cands.filter((o) => o.id !== t.id && !o.fromDemand && fieldIn(w, o, ref.column)).map((o) => fieldIn(w, o, ref.column)!.id);
    const diff = closeness(ref, t, f);
    if (t.fromDemand) {
      // this file uses it too: the table and field list it
      const dt = await demandTable(w, ref.table ? { ...ref, table: t.name } : ref);
      const df = await demandField(w, dt, { ...ref, column: f.name });
      return { ref, field: df, table: dt, match: "demand", confidence: df.confidence, note: "Built from demand", alternatives: [] };
    }
    if (others.length) return { ref, field: f, table: t, match: "assumed", confidence: 0.5, note: `Several tables fit ${label(ref)}; picked ${t.name} in ${t.file.fileName}`, alternatives: others };
    return diff.length
      ? { ref, field: f, table: t, match: "close", confidence: 0.75, note: `Names differ a little: ${diff.join("; ")}`, alternatives: [] }
      : { ref, field: f, table: t, match: "exact", confidence: 1, note: "Same name", alternatives: [] };
  }
  // 2. the file does not name the table (or, read by the AI, the table is only a guess): look for the field everywhere,
  // preferring tables this file already uses
  if (!ref.table || w.guessedTables) {
    const all = [...w.idx.fields.values()].filter((f) => f.active && canon(f.name) === canon(ref.column));
    const visible = all.filter((f) => {
      const t = w.idx.tables.get(f.sourceTableId)!;
      return !(t.fromDemand && t.replacedByTableId && w.idx.tables.get(t.replacedByTableId)?.active);
    });
    if (visible.length) {
      const score = (f: IdxField) => {
        const t = w.idx.tables.get(f.sourceTableId)!;
        return (w.tablesUsed.get(t.id) ?? 0) * 10 + (t.fromDemand ? 0 : 3) + (plain(f.name) === plain(ref.column) ? 1 : 0);
      };
      visible.sort((a, b) => score(b) - score(a));
      const f = visible[0]!;
      const t = w.idx.tables.get(f.sourceTableId)!;
      const alts = visible.slice(1).map((x) => x.id);
      if (t.fromDemand) {
        const dt = await demandTable(w, { ...ref, schema: t.schemaName, table: t.name });
        const df = await demandField(w, dt, { ...ref, column: f.name });
        return { ref, field: df, table: dt, match: "demand", confidence: df.confidence, note: "Built from demand", alternatives: alts };
      }
      return {
        ref,
        field: f,
        table: t,
        match: alts.length || ref.table ? "assumed" : "close",
        confidence: alts.length ? 0.5 : 0.7,
        note: ref.table
          ? `No table ${ref.table} in the sources; ${t.name}.${f.name} has the same field name${alts.length ? ` (${alts.length + 1} fields fit)` : ""}`
          : alts.length
          ? `The file does not say which table; ${visible.length} fields are called ${ref.column}, picked ${t.name}.${f.name}${w.tablesUsed.has(t.id) ? " because this file uses that table" : ""}`
          : `The file does not say which table; ${t.name}.${f.name} is the only field with this name`,
        alternatives: alts,
      };
    }
  }
  // 3. no source has it: build it from demand
  const tableName = ref.table ?? fallbackTable();
  const t = await demandTable(w, ref.table ? ref : { ...ref, table: tableName, schema: null });
  const f = await demandField(w, t, ref);
  return { ref, field: f, table: t, match: "demand", confidence: f.confidence, note: `No source has ${label(ref)}; built from how ${w.fileName} uses it`, alternatives: [] };
}

async function demandSourceFile(w: Work): Promise<number> {
  if (w.demandSourceId) return w.demandSourceId;
  const [row] = await w.x
    .insert(sourceFilesTable)
    .values({
      modelId: w.modelId,
      name: `${w.fileBase} (from demand)`,
      fileName: `${w.fileBase}.from-demand.sql`,
      kind: "ddl",
      format: "Built from demand",
      structure: "inferred",
      origin: "demand",
      demandFileId: w.demandFileId,
    })
    .returning();
  w.demandSourceId = row!.id;
  return row!.id;
}

/** The table built from demand with this name (one per name across all demand files), made if needed. */
async function demandTable(w: Work, ref: FieldRef): Promise<IdxTable> {
  const name = ref.table!;
  // the same table used by an earlier demand file: one table, every file listed
  const existing = [...w.idx.tables.values()].find((t) => t.fromDemand && !t.file.removedAt && canon(t.name) === canon(name));
  if (existing) {
    if (!existing.demandFileIds.includes(w.demandFileId)) {
      existing.demandFileIds = [...existing.demandFileIds, w.demandFileId];
      await w.x.update(sourceTablesTable).set({ demandFileIds: existing.demandFileIds }).where(eq(sourceTablesTable.id, existing.id));
    }
    existing.active = true;
    return existing;
  }
  const fileId = await demandSourceFile(w);
  const ordinal = [...w.idx.tables.values()].filter((t) => t.sourceFileId === fileId).length;
  const [row] = await w.x
    .insert(sourceTablesTable)
    .values({
      sourceFileId: fileId,
      origKey: canon(name),
      name,
      schemaName: ref.schema,
      path: null,
      definition: `Built from how demand files use it; no source file has this table yet`,
      structure: "inferred",
      rowCount: null,
      keys: [],
      ordinal,
      demandFileIds: [w.demandFileId],
    })
    .returning();
  const [file] = await w.x.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, fileId));
  const t: IdxTable = { ...row!, file: file!, fromDemand: true, active: true };
  w.idx.tables.set(t.id, t);
  w.createdTables++;
  return t;
}

const TYPE_RANK: Record<string, number> = { "String(255)": 0 };

async function demandField(w: Work, t: IdxTable, ref: FieldRef): Promise<IdxField> {
  const typed = typeFromUse(ref.usage, ref.column, w.fileName);
  const existing = w.idx.fieldsOf(t.id).find((f) => canon(f.name) === canon(ref.column));
  if (existing) {
    const set: Partial<SourceFieldRow> = {};
    if (!existing.demandFileIds.includes(w.demandFileId)) set.demandFileIds = [...existing.demandFileIds, w.demandFileId];
    // a firmer reading of the type from this file's use replaces a guess (never a user correction: those have confidence 1)
    if (typed.confidence > existing.confidence && existing.confidence < 1 && (TYPE_RANK[existing.logicalType] ?? 1) <= 1) {
      Object.assign(set, { logicalType: typed.logicalType, sourceType: "from use", confidence: typed.confidence, confidenceNote: typed.note });
    }
    if (Object.keys(set).length) {
      await w.x.update(sourceFieldsTable).set(set).where(eq(sourceFieldsTable.id, existing.id));
      Object.assign(existing, set);
    }
    existing.active = true;
    w.idx.fields.set(existing.id, existing);
    return existing;
  }
  const ordinal = w.idx.fieldsOf(t.id).length;
  const [row] = await w.x
    .insert(sourceFieldsTable)
    .values({
      sourceTableId: t.id,
      origKey: canon(ref.column),
      name: ref.column,
      ordinal,
      sourceType: "from use",
      typeOrigin: "inferred",
      logicalType: typed.logicalType,
      nullable: true,
      isKey: false,
      confidence: typed.confidence,
      confidenceNote: typed.note,
      samples: [],
      stats: null,
      valueHashes: [],
      definition: "",
      demandFileIds: [w.demandFileId],
    })
    .returning();
  const f: IdxField = { ...row!, active: true };
  w.idx.fields.set(f.id, f);
  w.createdFields++;
  return f;
}

// ---------- items ----------

const normCond = (s: string) => s.replace(/\b\w+\./g, "").replace(/[`"[\]]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

function itemKey(raw: RawItem, fieldIds: number[]): string {
  const ids = [...fieldIds].sort((a, b) => a - b).join(",");
  switch (raw.kind) {
    case "measure":
    case "kpi": {
      const agg = raw.aggregation ?? "calculated";
      if (!ids || agg === "calculated") return `${raw.kind}:${agg}:${ids}:${canon(raw.name)}`;
      return `measure:${agg}:${ids}`;
    }
    case "attribute":
      return `attribute:${ids}:${raw.level ?? ""}`;
    case "filter":
      return `filter:${ids}:${canon(normCond(raw.detail ?? raw.text))}`;
    case "grain":
      return `grain:${raw.level ?? canon(raw.name)}`;
    case "join":
      return `join:${ids}`;
  }
}

/** Fill in fields for items that name none, so every item ties to a source. */
function withFields(raw: RawItem, items: RawItem[], dominant: () => string): RawItem {
  if (raw.fields.length) return raw;
  if (raw.kind === "grain") {
    const dates = items.flatMap((i) => i.fields.filter((f) => f.usage === "date"));
    if (dates.length) return { ...raw, fields: [dates[0]!] };
    return { ...raw, fields: [{ schema: null, table: dominant(), column: "date", usage: "date" }] };
  }
  const usage: FieldUsage = raw.kind === "measure" || raw.kind === "kpi" ? (raw.aggregation?.startsWith("count") ? "count" : "aggregate-number") : raw.kind === "filter" ? "string" : "group";
  return { ...raw, fields: [{ schema: null, table: null, column: snake(raw.name) || "value", usage }] };
}

/** Add a demand file that has been read to a model: items, refs, bindings, tables built from demand, links from joins. */
export async function addDemand(modelId: number, fileName: string, result: DemandReadResult): Promise<{ demandFileId: number; itemCount: number; createdTables: number; createdFields: number }> {
  return db.transaction(async (x) => {
    const [file] = await x
      .insert(demandFilesTable)
      .values({
        modelId,
        name: fileName.replace(/\.[^.]+$/, ""),
        fileName,
        kind: result.kind,
        format: result.format,
        readBy: result.readBy,
        summary: result.summary,
        bytesTotal: result.bytesTotal,
        problems: result.problems,
        problemCount: result.problemCount,
      })
      .returning();
    const idx = await loadSourceIndex(x, modelId);
    const w: Work = {
      x,
      modelId,
      idx,
      demandFileId: file!.id,
      fileName,
      fileBase: fileName.replace(/\.[^.]+$/, ""),
      demandSourceId: null,
      tablesUsed: new Map(),
      createdTables: 0,
      createdFields: 0,
      guessedTables: result.readBy === "ai",
    };
    // the table this file names most, for names it gives without a table
    const named = new Map<string, number>();
    for (const i of result.items) for (const f of i.fields) if (f.table) named.set(f.table, (named.get(f.table) ?? 0) + 1);
    const dominant = () => [...named.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? snake(w.fileBase) ?? "demand";

    // qualified names first, so unqualified ones can lean on the tables this file uses
    const raws = result.items.map((r) => withFields(r, result.items, dominant));
    const order = raws.map((r, i) => ({ r, i })).sort((a, b) => Number(a.r.fields.some((f) => !f.table)) - Number(b.r.fields.some((f) => !f.table)));
    const resolved: Resolved[][] = new Array(raws.length);
    for (const { r, i } of order) {
      const out: Resolved[] = [];
      for (const ref of r.fields) {
        const res = await resolve(w, ref, dominant);
        w.tablesUsed.set(res.table.id, (w.tablesUsed.get(res.table.id) ?? 0) + 1);
        out.push(res);
      }
      resolved[i] = out;
    }

    // join keys built from demand take the type of the field they join to
    for (const [i, r] of raws.entries()) {
      if (r.kind !== "join" || resolved[i]!.length !== 2) continue;
      const [a, b] = resolved[i]!;
      for (const [me, other] of [
        [a!, b!],
        [b!, a!],
      ] as const) {
        if (me.match === "demand" && me.field.confidence < 0.5 && other.match !== "demand") {
          const note = `Joined to ${other.table.name}.${other.field.name} in ${fileName}, so it takes that field's type`;
          await x.update(sourceFieldsTable).set({ logicalType: other.field.logicalType, confidence: 0.6, confidenceNote: note }).where(eq(sourceFieldsTable.id, me.field.id));
          me.field.logicalType = other.field.logicalType;
          me.field.confidence = 0.6;
        }
      }
    }

    // items: one per thing asked for, however many files ask
    const existingItems = await x.select().from(demandItemsTable).where(eq(demandItemsTable.modelId, modelId));
    for (const [i, r] of raws.entries()) {
      const res = resolved[i]!;
      const key = itemKey(r, res.map((x) => x.field.id));
      let item: DemandItemRow | undefined = existingItems.find((it) => it.matchKey === key || it.aliasKeys.includes(key));
      if (!item) {
        const [row] = await x
          .insert(demandItemsTable)
          .values({
            modelId,
            kind: r.kind,
            name: r.kind === "grain" ? (r.level ?? r.name) : r.name,
            matchKey: key,
            aggregation: r.aggregation ?? null,
            calculation: r.calculation ?? "",
            level: r.level ?? null,
          })
          .returning();
        item = row!;
        existingItems.push(item);
        const seen = new Set<number>();
        let ordinal = 0;
        for (const b of res) {
          if (seen.has(b.field.id)) continue;
          seen.add(b.field.id);
          await x.insert(demandBindingsTable).values({
            itemId: item.id,
            sourceFieldId: b.field.id,
            asNamed: label(b.ref),
            match: b.match,
            confidence: b.confidence,
            note: b.note,
            alternatives: b.alternatives,
            ordinal: ordinal++,
          });
        }
      }
      await x.insert(demandRefsTable).values({
        itemId: item.id,
        demandFileId: file!.id,
        place: r.place,
        text: r.text.slice(0, 2000),
        role: r.role ?? null,
        detail: (r.detail ?? "").slice(0, 2000),
      });
    }

    // joins become links between the tables
    for (const [i, r] of raws.entries()) {
      if (r.kind !== "join" || resolved[i]!.length !== 2) continue;
      await linkFromJoin(x, modelId, file!.id, fileName, r, resolved[i]![0]!, resolved[i]![1]!);
    }
    await matchDemandTables(x, modelId);
    await refreshSuggestions(x, modelId);
    return { demandFileId: file!.id, itemCount: result.items.length, createdTables: w.createdTables, createdFields: w.createdFields };
  });
}

async function linkFromJoin(x: Db, modelId: number, fileId: number, fileName: string, r: RawItem, a: Resolved, b: Resolved) {
  if (a.table.id === b.table.id) return;
  const keyish = (z: Resolved) => z.field.isKey || canon(z.field.name) === "id" || canon(z.field.name) === `${canon(z.table.name)}id`;
  const [child, parent] = keyish(a) && !keyish(b) ? [b, a] : [a, b];
  const links = await x.select().from(sourceLinksTable).where(eq(sourceLinksTable.modelId, modelId));
  const same = links.find(
    (l) =>
      (l.childFieldIds.length === 1 && l.parentFieldIds.length === 1) &&
      ((l.childFieldIds[0] === child.field.id && l.parentFieldIds[0] === parent.field.id) || (l.childFieldIds[0] === parent.field.id && l.parentFieldIds[0] === child.field.id)),
  );
  const evidence = `Joined in ${fileName}: ${r.text}`;
  if (same) {
    if (same.origin === "demand" && !same.demandFileIds.includes(fileId)) {
      await x
        .update(sourceLinksTable)
        .set({ demandFileIds: [...same.demandFileIds, fileId], evidence: [...same.evidence, evidence] })
        .where(eq(sourceLinksTable.id, same.id));
    }
    return;
  }
  await x.insert(sourceLinksTable).values({
    modelId,
    childTableId: child.table.id,
    parentTableId: parent.table.id,
    childFieldIds: [child.field.id],
    parentFieldIds: [parent.field.id],
    origin: "demand",
    status: "suggested",
    decidedBy: "app",
    score: 0.8,
    evidence: [evidence],
    demandFileIds: [fileId],
  });
}

// ---------- reading back ----------

export async function getDemand(modelId: number) {
  const files = await db
    .select()
    .from(demandFilesTable)
    .where(and(eq(demandFilesTable.modelId, modelId), isNull(demandFilesTable.removedAt)))
    .orderBy(demandFilesTable.id);
  const fileIds = new Set(files.map((f) => f.id));
  const items = await db.select().from(demandItemsTable).where(eq(demandItemsTable.modelId, modelId)).orderBy(demandItemsTable.id);
  const itemIds = items.map((i) => i.id);
  const refs = itemIds.length ? await db.select().from(demandRefsTable).where(inArray(demandRefsTable.itemId, itemIds)).orderBy(demandRefsTable.id) : [];
  const bindings = itemIds.length ? await db.select().from(demandBindingsTable).where(inArray(demandBindingsTable.itemId, itemIds)).orderBy(demandBindingsTable.ordinal) : [];
  const idx = await loadSourceIndex(db, modelId);
  const fileName = new Map(files.map((f) => [f.id, f.fileName]));

  const fieldLabel = (fid: number) => {
    const f = idx.fields.get(fid);
    const t = f && idx.tables.get(f.sourceTableId);
    return f && t ? { fieldId: fid, label: `${t.name}.${f.name}`, sourceName: t.file.fileName } : null;
  };

  const usedFields = new Set<number>();
  const outItems = [];
  for (const it of items) {
    const myRefs = refs.filter((r) => r.itemId === it.id && fileIds.has(r.demandFileId));
    if (!myRefs.length) continue;
    const myBindings = bindings
      .filter((b) => b.itemId === it.id)
      .map((b) => {
        const e = idx.effective(b.sourceFieldId);
        if (e.ok && !it.removedAt) usedFields.add(e.field.id);
        return {
          id: b.id,
          sourceFieldId: e.field?.id ?? b.sourceFieldId,
          fieldName: e.field?.name ?? "",
          tableId: e.table?.id ?? null,
          tableName: e.table?.name ?? "",
          sourceFileId: e.table?.file.id ?? null,
          sourceFileName: e.table?.file.fileName ?? "",
          fromDemand: !!e.table?.fromDemand,
          logicalType: e.field?.logicalType ?? "",
          asNamed: b.asNamed,
          match: b.match,
          confidence: b.confidence,
          note: e.ok && e.movedFrom ? `${b.note}. The real file ${e.table.file.fileName} took over from the table built from demand` : b.note,
          movedFromDemand: e.ok && !!e.movedFrom,
          alternatives: b.alternatives.map(fieldLabel).filter((a): a is NonNullable<typeof a> => !!a),
          problem: e.ok ? null : e.problem,
        };
      });
    const files = [...new Set(myRefs.map((r) => r.demandFileId))];
    outItems.push({
      id: it.id,
      kind: it.kind,
      name: it.name,
      aggregation: it.aggregation,
      calculation: it.calculation,
      level: it.level,
      important: it.important,
      removed: !!it.removedAt,
      fileCount: files.length,
      files: files.map((id) => ({ id, fileName: fileName.get(id) ?? "" })),
      refs: myRefs.map((r) => ({ id: r.id, demandFileId: r.demandFileId, fileName: fileName.get(r.demandFileId) ?? "", place: r.place, text: r.text, role: r.role, detail: r.detail })),
      bindings: myBindings,
      problem: myBindings.find((b) => b.problem)?.problem ?? (myBindings.length ? null : "Not tied to any source field"),
    });
  }
  const live = outItems.filter((i) => !i.removed);

  // assumptions: matches the app was not sure of, and real files that took over tables built from demand
  const assumptions: {
    kind: "match" | "takeover";
    itemId: number | null;
    bindingId: number | null;
    tableId: number | null;
    bindingIds: number[];
    what: string;
    why: string;
    affects: string[];
    alternatives: { fieldId: number; label: string; sourceName: string }[];
  }[] = [];
  // one assumption per "name in the demand file → source field", however many items rest on it
  const matchGroups = new Map<string, (typeof assumptions)[number] & { bindingIds: number[] }>();
  for (const it of live) {
    for (const b of it.bindings) {
      if (b.match !== "close" && b.match !== "assumed") continue;
      const key = `${plain(b.asNamed)}|${b.sourceFieldId}|${b.match}`;
      const g = matchGroups.get(key);
      if (g) {
        g.bindingIds.push(b.id);
        if (!g.affects.includes(`${it.kind} ${it.name}`)) g.affects.push(`${it.kind} ${it.name}`);
        continue;
      }
      matchGroups.set(key, {
        kind: "match",
        itemId: it.id,
        bindingId: b.id,
        bindingIds: [b.id],
        tableId: null,
        what: `${b.asNamed} is ${b.tableName}.${b.fieldName} (${b.sourceFileName})`,
        why: b.note,
        affects: [`${it.kind} ${it.name}`],
        alternatives: b.alternatives,
      });
    }
  }
  assumptions.push(...matchGroups.values());
  const demandTables = [...idx.tables.values()].filter((t) => t.fromDemand && t.active);
  for (const t of demandTables) {
    const real = t.replacedByTableId ? idx.tables.get(t.replacedByTableId) : null;
    if (!real?.active && !t.keepSeparate) continue;
    const sameName = real ?? [...idx.tables.values()].find((r) => !r.fromDemand && r.active && canon(r.name) === canon(t.name));
    if (!sameName) continue;
    const affected = live.filter((i) => i.bindings.some((b) => bindings.find((x) => x.id === b.id && idx.fields.get(x.sourceFieldId)?.sourceTableId === t.id)));
    const fs = idx.fieldsOf(t.id).filter((f) => f.active);
    const moved = fs.filter((f) => idx.fieldsOf(sameName.id).some((r) => canon(r.name) === canon(f.name)));
    assumptions.push({
      kind: "takeover",
      itemId: null,
      bindingId: null,
      tableId: t.id,
      bindingIds: [],
      alternatives: [],
      what: t.keepSeparate
        ? `${t.name} built from demand is kept apart from ${sameName.name} in ${sameName.file.fileName} (you reversed the match)`
        : `${sameName.name} in ${sameName.file.fileName} is the real ${t.name} that demand files use`,
      why: `Same table name; ${moved.length} of ${fs.length} fields the demand uses are in the real file${moved.length < fs.length ? ` (the rest still come from demand: ${fs.filter((f) => !moved.includes(f)).map((f) => f.name).join(", ")})` : ""}`,
      affects: affected.map((i) => `${i.kind} ${i.name}`),
    });
  }

  // source data no demand uses (real files only)
  const unused = [...idx.tables.values()]
    .filter((t) => t.active && !t.fromDemand)
    .map((t) => {
      const fs = idx.fieldsOf(t.id).filter((f) => f.active);
      const free = fs.filter((f) => !usedFields.has(f.id));
      return { tableId: t.id, tableName: t.name, sourceFileId: t.file.id, sourceFileName: t.file.fileName, fieldCount: fs.length, fields: free.map((f) => ({ id: f.id, name: f.name, logicalType: f.logicalType })) };
    })
    .filter((t) => t.fields.length);

  const outFiles = files.map((f) => {
    const mine = live.filter((i) => i.refs.some((r) => r.demandFileId === f.id));
    const tables = [...new Set(mine.flatMap((i) => i.bindings.map((b) => b.tableName)).filter(Boolean))].sort();
    return {
      id: f.id,
      name: f.name,
      fileName: f.fileName,
      kind: f.kind,
      format: f.format,
      readBy: f.readBy,
      summary: f.summary,
      bytesTotal: f.bytesTotal,
      problems: f.problems,
      problemCount: f.problemCount,
      itemCount: mine.length,
      tables,
      createdAt: f.createdAt.toISOString(),
    };
  });
  outItems.sort((a, b) => Number(b.important) - Number(a.important) || b.fileCount - a.fileCount || b.refs.length - a.refs.length || a.id - b.id);
  return {
    modelId,
    files: outFiles,
    items: outItems,
    assumptions,
    unused,
    gaps: live.filter((i) => i.problem).map((i) => ({ itemId: i.id, name: i.name, kind: i.kind, problem: i.problem! })),
  };
}

// ---------- remove / restore a demand file ----------

export async function removeDemandFile(id: number) {
  return db.transaction(async (x) => {
    const [f] = await x.select().from(demandFilesTable).where(eq(demandFilesTable.id, id));
    if (!f || f.removedAt) throw new SourceError(404, "Demand file not found");
    await x.update(demandFilesTable).set({ removedAt: new Date() }).where(eq(demandFilesTable.id, id));
    return f.modelId;
  });
}

export async function restoreDemandFile(id: number) {
  return db.transaction(async (x) => {
    const [f] = await x.select().from(demandFilesTable).where(eq(demandFilesTable.id, id));
    if (!f) throw new SourceError(404, "Demand file not found");
    if (f.removedAt) await x.update(demandFilesTable).set({ removedAt: null }).where(eq(demandFilesTable.id, id));
    await matchDemandTables(x, f.modelId);
    return f.modelId;
  });
}

// ---------- corrections ----------

async function loadItem(x: Db, id: number) {
  const [it] = await x.select().from(demandItemsTable).where(eq(demandItemsTable.id, id));
  if (!it) throw new SourceError(404, "Demand item not found");
  return it;
}

export async function updateItem(id: number, patch: { name?: string; important?: boolean; removed?: boolean }) {
  return db.transaction(async (x) => {
    const it = await loadItem(x, id);
    const set: Partial<DemandItemRow> = {};
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new SourceError(400, "An item needs a name");
      set.name = patch.name.trim();
      set.renamed = true;
    }
    if (patch.important !== undefined) set.important = patch.important;
    if (patch.removed !== undefined) set.removedAt = patch.removed ? new Date() : null;
    if (Object.keys(set).length) await x.update(demandItemsTable).set(set).where(eq(demandItemsTable.id, id));
    return it.modelId;
  });
}

/** Merge duplicates into one item: refs and bindings move over; later files asking for any of them land on it. */
export async function mergeItems(intoId: number, itemIds: number[]) {
  return db.transaction(async (x) => {
    const into = await loadItem(x, intoId);
    const others = itemIds.filter((i) => i !== intoId);
    if (!others.length) throw new SourceError(400, "Pick at least two items to merge");
    const rows = await x.select().from(demandItemsTable).where(inArray(demandItemsTable.id, others));
    if (rows.length !== others.length || rows.some((r) => r.modelId !== into.modelId)) throw new SourceError(404, "Demand item not found");
    if (rows.some((r) => r.kind !== into.kind)) throw new SourceError(400, "Only items of the same kind can be merged");
    await x.update(demandRefsTable).set({ itemId: intoId }).where(inArray(demandRefsTable.itemId, others));
    const have = await x.select().from(demandBindingsTable).where(eq(demandBindingsTable.itemId, intoId));
    const moving = await x.select().from(demandBindingsTable).where(inArray(demandBindingsTable.itemId, others));
    let ordinal = have.length;
    for (const b of moving) {
      if (have.some((h) => h.sourceFieldId === b.sourceFieldId)) continue;
      await x.insert(demandBindingsTable).values({ ...b, id: undefined, itemId: intoId, ordinal: ordinal++ });
      have.push(b);
    }
    const aliasKeys = [...new Set([...into.aliasKeys, ...rows.flatMap((r) => [r.matchKey, ...r.aliasKeys])])];
    await x.update(demandItemsTable).set({ aliasKeys, important: into.important || rows.some((r) => r.important) }).where(eq(demandItemsTable.id, intoId));
    await x.delete(demandItemsTable).where(inArray(demandItemsTable.id, others));
    return into.modelId;
  });
}

/** Split an item the app merged wrongly: the chosen refs become a new item with the same source fields. */
export async function splitItem(id: number, refIds: number[], name?: string) {
  return db.transaction(async (x) => {
    const it = await loadItem(x, id);
    const refs = await x.select().from(demandRefsTable).where(eq(demandRefsTable.itemId, id));
    const moving = refs.filter((r) => refIds.includes(r.id));
    if (!moving.length || moving.length === refs.length) throw new SourceError(400, "Pick some, but not all, of the item's references to split off");
    const [row] = await x
      .insert(demandItemsTable)
      .values({
        modelId: it.modelId,
        kind: it.kind,
        name: name?.trim() || `${it.name} (split)`,
        matchKey: `${it.matchKey}#split${Date.now()}`,
        aggregation: it.aggregation,
        calculation: it.calculation,
        level: it.level,
        renamed: !!name?.trim(),
      })
      .returning();
    await x.update(demandRefsTable).set({ itemId: row!.id }).where(inArray(demandRefsTable.id, moving.map((r) => r.id)));
    const bs = await x.select().from(demandBindingsTable).where(eq(demandBindingsTable.itemId, id));
    for (const b of bs) await x.insert(demandBindingsTable).values({ ...b, id: undefined, itemId: row!.id });
    return { modelId: it.modelId, newItemId: row!.id };
  });
}

/** Change the source field behind a demand item (or accept the app's pick as right). */
export async function setBinding(id: number, input: { sourceFieldId?: number; accept?: boolean }) {
  return db.transaction(async (x) => {
    const [b] = await x.select().from(demandBindingsTable).where(eq(demandBindingsTable.id, id));
    if (!b) throw new SourceError(404, "Binding not found");
    const it = await loadItem(x, b.itemId);
    if (input.sourceFieldId !== undefined) {
      const idx = await loadSourceIndex(x, it.modelId);
      const f = idx.fields.get(input.sourceFieldId);
      if (!f || !f.active) throw new SourceError(400, "Pick a field from the model's sources");
      const t = idx.tables.get(f.sourceTableId)!;
      await x
        .update(demandBindingsTable)
        .set({ sourceFieldId: f.id, match: "user", confidence: 1, note: `Set by you to ${t.name}.${f.name}`, alternatives: [] })
        .where(eq(demandBindingsTable.id, id));
    } else if (input.accept) {
      await x.update(demandBindingsTable).set({ match: "user", confidence: 1, note: `${b.note} (confirmed by you)` }).where(eq(demandBindingsTable.id, id));
    }
    return it.modelId;
  });
}

/** Reverse (or re-apply) a real file taking over a table built from demand. */
export async function setTakeover(tableId: number, useReal: boolean) {
  return db.transaction(async (x) => {
    const [t] = await x.select().from(sourceTablesTable).where(eq(sourceTablesTable.id, tableId));
    if (!t) throw new SourceError(404, "Source table not found");
    const [f] = await x.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, t.sourceFileId));
    if (f!.origin !== "demand") throw new SourceError(400, "Only a table built from demand can be matched to a real file");
    await x.update(sourceTablesTable).set({ keepSeparate: !useReal, replacedByTableId: useReal ? t.replacedByTableId : null }).where(eq(sourceTablesTable.id, tableId));
    await matchDemandTables(x, f!.modelId);
    return f!.modelId;
  });
}

/** The DDL script of a source built from demand: what the demand files imply the tables look like. */
export async function demandScript(sourceFileId: number): Promise<string> {
  const [f] = await db.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, sourceFileId));
  if (!f) throw new SourceError(404, "Source not found");
  if (f.origin !== "demand") throw new SourceError(400, "Only sources built from demand have a generated script");
  const idx = await loadSourceIndex(db, f.modelId);
  const demandNames = new Map((await db.select().from(demandFilesTable).where(eq(demandFilesTable.modelId, f.modelId))).map((d) => [d.id, d.fileName]));
  const ident = (s: string) => (/^[a-z_][a-z0-9_]*$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`);
  const comment = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/\*\//g, "* /");
  const out = [`-- Built from demand: tables and fields that demand files use and no source file has yet.`, `-- Types come from how the demand uses each field.`, ""];
  for (const t of [...idx.tables.values()].filter((t) => t.sourceFileId === f.id && t.active).sort((a, b) => a.ordinal - b.ordinal)) {
    const uses = t.demandFileIds.filter((d) => idx.activeDemand.has(d)).map((d) => demandNames.get(d) ?? `#${d}`);
    out.push(`/* Used by: ${comment(uses.join(", "))} */`);
    out.push(`CREATE TABLE ${t.schemaName ? `${ident(t.schemaName)}.` : ""}${ident(t.name)} (`);
    const fs = idx.fieldsOf(t.id).filter((x) => x.active);
    fs.forEach((c, i) => out.push(`  ${ident(c.name)} ${c.logicalType.toUpperCase().replace(/^STRING/, "VARCHAR")}${i < fs.length - 1 ? "," : ""}  -- ${comment(c.confidenceNote)}`));
    out.push(");", "");
  }
  return out.join("\n");
}

/** Demand items that rely on a source's fields: shown before removing it, marked after. */
export async function demandDependents(sourceFileId: number) {
  const [f] = await db.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, sourceFileId));
  if (!f) return [];
  const idx = await loadSourceIndex(db, f.modelId);
  const items = await db
    .select()
    .from(demandItemsTable)
    .where(and(eq(demandItemsTable.modelId, f.modelId), isNull(demandItemsTable.removedAt)));
  if (!items.length) return [];
  const bindings = await db.select().from(demandBindingsTable).where(inArray(demandBindingsTable.itemId, items.map((i) => i.id)));
  const refs = await db.select({ itemId: demandRefsTable.itemId, fileId: demandRefsTable.demandFileId }).from(demandRefsTable).where(inArray(demandRefsTable.itemId, items.map((i) => i.id)));
  const activeRefs = new Set(refs.filter((r) => idx.activeDemand.has(r.fileId)).map((r) => r.itemId));
  const out: { kind: string; name: string; problem: string }[] = [];
  for (const it of items) {
    if (!activeRefs.has(it.id)) continue;
    const hit = bindings
      .filter((b) => b.itemId === it.id)
      .map((b) => idx.effective(b.sourceFieldId))
      .find((e) => e.ok && e.table.file.id === sourceFileId);
    if (hit && hit.ok) out.push({ kind: `demand ${it.kind}`, name: it.name, problem: `Uses ${hit.table.name}.${hit.field.name}, which goes with this source` });
  }
  return out;
}

export const _test = { typeFromUse, itemKey };
export type DemandView = Awaited<ReturnType<typeof getDemand>>;

/** table.column names of the model's sources, for the AI reader (names only, never values). */
export async function knownFieldNames(modelId: number): Promise<string[]> {
  const idx = await loadSourceIndex(db, modelId);
  const out: string[] = [];
  for (const f of idx.fields.values()) {
    if (!f.active) continue;
    const t = idx.tables.get(f.sourceTableId)!;
    out.push(`${t.name}.${f.name}`);
  }
  return out;
}

export async function modelOfDemandFile(id: number) {
  const [f] = await db.select({ modelId: demandFilesTable.modelId }).from(demandFilesTable).where(eq(demandFilesTable.id, id));
  return f?.modelId ?? null;
}
