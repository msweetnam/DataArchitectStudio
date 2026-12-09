import ExcelJS from "exceljs";
import type { ParsedModel, ParsedTable, ParsedRelationship } from "./types";

const ENTITY_HEADERS = ["Entity", "Schema", "Definition"];
const ATTRIBUTE_HEADERS = ["Entity", "Attribute", "Data Type", "Nullable", "Primary Key", "Unique", "Default", "Definition"];
const REL_HEADERS = ["Name", "Parent Entity", "Child Entity", "Parent Columns", "Child Columns", "Identifying", "Cardinality"];

export async function buildExcelTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Data Architect Studio";
  const style = (ws: ExcelJS.Worksheet) => {
    ws.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    ws.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3A5F" } };
    ws.views = [{ state: "frozen", ySplit: 1 }];
  };

  const readme = wb.addWorksheet("Instructions");
  readme.columns = [{ width: 110 }];
  [
    "Data Architect Studio - logical model import template",
    "",
    "Entities: one row per entity. Schema and Definition are optional.",
    "Attributes: one row per attribute. Entity must match a name on the Entities sheet (entities listed only here are created automatically).",
    "  Data Type: logical type such as Integer, BigInteger, String(100), Text, Decimal(12,2), Boolean, Date, DateTime, UUID.",
    "  Nullable / Primary Key / Unique: Y or N (blank = N; Nullable blank = Y unless the column is a primary key).",
    "Relationships: one row per relationship from parent to child.",
    "  Parent Columns / Child Columns: comma-separated, in matching order. Leave both blank to migrate the parent's primary key into the child.",
    "  Identifying: Y/N. Cardinality (child side): zero-or-more, one-or-more, zero-or-one, exactly-one.",
  ].forEach((t) => readme.addRow([t]));
  readme.getRow(1).font = { bold: true, size: 14 };

  const ents = wb.addWorksheet("Entities");
  ents.columns = ENTITY_HEADERS.map((h) => ({ header: h, key: h, width: h === "Definition" ? 60 : 24 }));
  ents.addRows([
    ["Customer", "sales", "A person or organization that buys from us"],
    ["SalesOrder", "sales", "An order placed by a customer"],
  ]);
  style(ents);

  const attrs = wb.addWorksheet("Attributes");
  attrs.columns = ATTRIBUTE_HEADERS.map((h) => ({ header: h, key: h, width: h === "Definition" ? 50 : 16 }));
  attrs.addRows([
    ["Customer", "CustomerId", "Integer", "N", "Y", "N", "", "Surrogate identifier"],
    ["Customer", "Email", "String(255)", "N", "N", "Y", "", "Primary contact email"],
    ["Customer", "FullName", "String(200)", "N", "N", "N", "", ""],
    ["SalesOrder", "SalesOrderId", "Integer", "N", "Y", "N", "", ""],
    ["SalesOrder", "CustomerId", "Integer", "N", "N", "N", "", "Customer who placed the order"],
    ["SalesOrder", "OrderDate", "Date", "N", "N", "N", "", ""],
    ["SalesOrder", "OrderTotal", "Decimal(12,2)", "N", "N", "N", "0", ""],
  ]);
  style(attrs);

  const rels = wb.addWorksheet("Relationships");
  rels.columns = REL_HEADERS.map((h) => ({ header: h, key: h, width: 20 }));
  rels.addRow(["Customer_SalesOrder", "Customer", "SalesOrder", "CustomerId", "CustomerId", "N", "zero-or-more"]);
  style(rels);

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf as ArrayBuffer);
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    if ("richText" in v) return v.richText.map((r) => r.text).join("").trim();
    if ("text" in v) return String(v.text).trim();
    if ("result" in v) return String(v.result ?? "").trim();
    if (v instanceof Date) return v.toISOString();
  }
  return String(v).trim();
}

function yes(s: string): boolean {
  return /^(y|yes|true|1|x|pk)$/i.test(s.trim());
}

type Row = Record<string, string>;

function readSheet(ws: ExcelJS.Worksheet): Row[] {
  const headerRow = ws.getRow(1);
  const headers: string[] = [];
  headerRow.eachCell({ includeEmpty: true }, (cell, col) => {
    headers[col] = cellText(cell.value).toLowerCase().replace(/[^a-z]/g, "");
  });
  const rows: Row[] = [];
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const r: Row = {};
    let any = false;
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      const h = headers[col];
      if (!h) return;
      const t = cellText(cell.value);
      if (t) any = true;
      r[h] = t;
    });
    if (any) rows.push(r);
  });
  return rows;
}

function pick(r: Row, ...keys: string[]): string {
  for (const k of keys) if (r[k]) return r[k]!;
  return "";
}

function findSheet(wb: ExcelJS.Workbook, pred: (headers: string[]) => boolean, ...names: string[]) {
  for (const n of names) {
    const ws = wb.worksheets.find((w) => w.name.toLowerCase() === n);
    if (ws) return ws;
  }
  return wb.worksheets.find((ws) => {
    const hs: string[] = [];
    ws.getRow(1).eachCell((c) => hs.push(cellText(c.value).toLowerCase().replace(/[^a-z]/g, "")));
    return pred(hs);
  });
}

export async function parseExcel(base64: string): Promise<ParsedModel> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(Buffer.from(base64, "base64") as unknown as ArrayBuffer);
  } catch {
    throw new Error("The file is not a valid .xlsx workbook.");
  }
  const warnings: string[] = [];
  const tables = new Map<string, ParsedTable>();
  const getTable = (name: string, schema: string | null = null) => {
    const key = name.toLowerCase();
    let t = tables.get(key);
    if (!t) {
      t = { name, schemaName: schema, definition: "", columns: [] };
      tables.set(key, t);
    }
    return t;
  };

  const attrSheet = findSheet(
    wb,
    (hs) => (hs.includes("attribute") || hs.includes("column") || hs.includes("columnname")) && (hs.includes("entity") || hs.includes("table")),
    "attributes",
    "columns",
  );
  if (!attrSheet) throw new Error("No Attributes sheet found. Download the template to see the expected layout.");

  const entSheet = findSheet(
    wb,
    (hs) => (hs.includes("entity") || hs.includes("table")) && !hs.includes("attribute") && !hs.includes("column") && !hs.includes("parententity"),
    "entities",
    "tables",
  );
  if (entSheet && entSheet !== attrSheet) {
    for (const r of readSheet(entSheet)) {
      const name = pick(r, "entity", "entityname", "table", "tablename");
      if (!name) continue;
      const t = getTable(name, pick(r, "schema") || null);
      t.definition = pick(r, "definition", "description");
    }
  }

  for (const [i, r] of readSheet(attrSheet).entries()) {
    const ent = pick(r, "entity", "entityname", "table", "tablename");
    const name = pick(r, "attribute", "attributename", "column", "columnname");
    if (!ent || !name) {
      warnings.push(`Attributes row ${i + 2}: missing entity or attribute name`);
      continue;
    }
    const pk = yes(pick(r, "primarykey", "pk", "key"));
    const nullableText = pick(r, "nullable", "null", "optional");
    const t = getTable(ent);
    if (t.columns.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      warnings.push(`Duplicate attribute ${ent}.${name} skipped`);
      continue;
    }
    t.columns.push({
      name,
      dataType: pick(r, "datatype", "type", "logicaltype") || "String",
      nullable: pk ? false : nullableText ? yes(nullableText) : true,
      isPrimaryKey: pk,
      isUnique: yes(pick(r, "unique")),
      defaultValue: pick(r, "default", "defaultvalue") || null,
      definition: pick(r, "definition", "description"),
    });
  }

  const relationships: ParsedRelationship[] = [];
  const relSheet = findSheet(wb, (hs) => hs.includes("parententity") || hs.includes("parent"), "relationships");
  if (relSheet) {
    for (const [i, r] of readSheet(relSheet).entries()) {
      const parent = pick(r, "parententity", "parent", "parenttable");
      const child = pick(r, "childentity", "child", "childtable");
      if (!parent || !child) continue;
      if (!tables.has(parent.toLowerCase()) || !tables.has(child.toLowerCase())) {
        warnings.push(`Relationships row ${i + 2}: unknown entity ${!tables.has(parent.toLowerCase()) ? parent : child}`);
        continue;
      }
      const split = (s: string) => s.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
      const card = pick(r, "cardinality").toLowerCase();
      relationships.push({
        name: pick(r, "name", "relationship") || null,
        parentTable: tables.get(parent.toLowerCase())!.name,
        childTable: tables.get(child.toLowerCase())!.name,
        parentColumns: split(pick(r, "parentcolumns", "parentcolumn", "parentattributes")),
        childColumns: split(pick(r, "childcolumns", "childcolumn", "childattributes")),
        identifying: yes(pick(r, "identifying")),
        cardinality: ["zero-or-more", "one-or-more", "zero-or-one", "exactly-one"].includes(card) ? card : undefined,
      });
    }
  }

  const list = [...tables.values()];
  for (const t of list) if (!t.columns.length) warnings.push(`${t.name} has no attributes`);
  return { tables: list, relationships, warnings };
}
