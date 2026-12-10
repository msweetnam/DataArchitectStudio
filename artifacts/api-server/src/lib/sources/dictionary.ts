import type { SourceKey } from "@workspace/db";
import { declaredField, logicalFromSql } from "./infer";
import type { ReadTable, Problems } from "./types";

/**
 * A data dictionary: a sheet or CSV that lists one row per column of some table (table, column, type, ...), in
 * whatever layout. Detected by its headers.
 */
type DictCols = {
  table: number;
  column: number;
  type: number;
  schema: number;
  nullable: number;
  required: number;
  key: number;
  length: number;
  precision: number;
  scale: number;
  description: number;
  tableDescription: number;
};

const norm = (h: string) => h.toLowerCase().replace(/[^a-z]/g, "");
const find = (hs: string[], names: string[]) => hs.findIndex((h) => names.includes(h));

export function dictionaryColumns(headers: string[]): DictCols | null {
  const hs = headers.map(norm);
  const table = find(hs, ["table", "tablename", "entity", "entityname", "object", "objectname", "recordtype", "dataset"]);
  const column = find(hs, ["column", "columnname", "field", "fieldname", "attribute", "attributename", "element", "elementname"]);
  const type = find(hs, ["type", "datatype", "fieldtype", "columntype", "format", "attributetype"]);
  if (table < 0 || column < 0 || type < 0) return null;
  return {
    table,
    column,
    type,
    schema: find(hs, ["schema", "schemaname", "owner"]),
    nullable: find(hs, ["nullable", "null", "allownull", "allownulls", "isnullable", "optional"]),
    required: find(hs, ["required", "mandatory", "notnull"]),
    key: find(hs, ["key", "pk", "primarykey", "iskey", "keytype", "ispk"]),
    length: find(hs, ["length", "size", "maxlength", "width"]),
    precision: find(hs, ["precision"]),
    scale: find(hs, ["scale", "decimals"]),
    description: find(hs, ["description", "definition", "comment", "comments", "notes", "businessdefinition"]),
    tableDescription: find(hs, ["tabledescription", "entitydescription", "tabledefinition"]),
  };
}

const yes = (s: string) => /^(y|yes|true|1|x|pk|primary|primarykey|required|mandatory)$/i.test(s.trim().replace(/\s+/g, ""));

/** Build stated tables from dictionary rows. `place(i)` names the row for problem reports. */
export function tablesFromDictionary(
  rows: string[][],
  cols: DictCols,
  problems: Problems,
  place: (i: number) => string,
  keyPrefix: string,
): ReadTable[] {
  const byKey = new Map<string, ReadTable>();
  const get = (i: number, r: string[]) => (i >= 0 ? (r[i] ?? "").trim() : "");
  rows.forEach((r, i) => {
    const tableName = get(cols.table, r);
    const colName = get(cols.column, r);
    if (!tableName && !colName) return;
    if (!tableName || !colName) {
      problems.add(place(i), `Row has no ${!tableName ? "table" : "column"} name, skipped`);
      return;
    }
    const schema = get(cols.schema, r) || null;
    const tk = `${keyPrefix}${schema ? `${schema}.` : ""}${tableName}`.toLowerCase();
    let t = byKey.get(tk);
    if (!t) {
      t = {
        key: tk,
        name: tableName,
        schemaName: schema,
        path: null,
        parentKey: null,
        definition: get(cols.tableDescription, r),
        structure: "stated",
        rowCount: null,
        fields: [],
        keys: [],
      };
      byKey.set(tk, t);
    }
    let type = get(cols.type, r) || "unknown";
    const len = get(cols.length, r);
    const prec = get(cols.precision, r);
    const sc = get(cols.scale, r);
    if (!/\(/.test(type)) {
      if (prec && /^\d+$/.test(prec)) type = `${type}(${prec}${sc && /^\d+$/.test(sc) ? `,${sc}` : ""})`;
      else if (len && /^\d+$/.test(len)) type = `${type}(${len})`;
    }
    const keyText = get(cols.key, r);
    const isKey = keyText ? yes(keyText) || /^pk$/i.test(keyText) : false;
    let nullable = true;
    if (cols.nullable >= 0 && get(cols.nullable, r)) nullable = yes(get(cols.nullable, r)) || /^null$/i.test(get(cols.nullable, r));
    if (cols.required >= 0 && get(cols.required, r)) nullable = !yes(get(cols.required, r));
    if (isKey) nullable = false;
    if (t.fields.some((f) => f.name.toLowerCase() === colName.toLowerCase())) {
      problems.add(place(i), `${tableName}.${colName} is listed twice; the second entry was skipped`);
      return;
    }
    t.fields.push(
      declaredField({
        key: colName.toLowerCase(),
        name: colName,
        ordinal: t.fields.length,
        type,
        logicalType: logicalFromSql(type),
        nullable,
        isKey,
        definition: get(cols.description, r),
        note: "Declared in the data dictionary",
      }),
    );
  });
  for (const t of byKey.values()) {
    const pk = t.fields.filter((f) => f.isKey).map((f) => f.key);
    if (pk.length) t.keys.push({ kind: "primary", name: null, fields: pk } satisfies SourceKey);
  }
  return [...byKey.values()];
}
