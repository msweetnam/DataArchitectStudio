import ExcelJS from "exceljs";
import { parseExcel } from "../importers/excel";
import { FieldProfiler, cleanName, yieldNow } from "./infer";
import { dictionaryColumns, tablesFromDictionary } from "./dictionary";
import { fromParsedModel } from "./ddl";
import { keysFromFields } from "./csv";
import { PROFILE_ROWS, Problems, type ReadResult, type ReadTable } from "./types";

function cellValue(v: ExcelJS.CellValue): { value: unknown; error?: string } {
  if (v === null || v === undefined) return { value: null };
  if (v instanceof Date) return { value: v };
  if (typeof v === "object") {
    if ("error" in v) return { value: null, error: String(v.error) };
    if ("richText" in v) return { value: v.richText.map((r) => r.text).join("") };
    if ("formula" in v || "sharedFormula" in v) {
      const r = (v as { result?: unknown }).result;
      if (r && typeof r === "object" && "error" in (r as object)) return { value: null, error: String((r as { error: unknown }).error) };
      return { value: r ?? null };
    }
    if ("text" in v) return { value: String(v.text) };
    return { value: JSON.stringify(v) };
  }
  return { value: v };
}

const text = (v: ExcelJS.CellValue) => {
  const x = cellValue(v).value;
  return x === null || x === undefined ? "" : x instanceof Date ? x.toISOString().slice(0, 10) : String(x).trim();
};

function isTemplate(wb: ExcelJS.Workbook) {
  const attrs = wb.worksheets.find((w) => w.name.toLowerCase() === "attributes");
  if (!attrs) return false;
  const hs: string[] = [];
  attrs.getRow(1).eachCell((c) => hs.push(text(c.value).toLowerCase()));
  return hs.includes("entity") && hs.includes("attribute") && hs.includes("data type");
}

export async function readExcel(buf: Buffer, fileName: string, keepSamples: boolean): Promise<ReadResult> {
  const problems = new Problems();
  const base = { kind: "excel" as const, bytesRead: buf.length, bytesTotal: buf.length };
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch {
    problems.add("whole file", "This is not a readable .xlsx workbook");
    return { ...base, format: null, structure: "inferred", tables: [], links: [], problems: problems.list, problemCount: problems.count, rowsRead: 0 };
  }

  if (isTemplate(wb)) {
    const parsed = await parseExcel(buf.toString("base64"));
    for (const w of parsed.warnings) problems.add(w.match(/^(\w+ row \d+)/)?.[1] ?? "workbook", w);
    const { tables, links } = fromParsedModel(parsed, "Declared in the import template", "Relationship");
    return { ...base, format: "Data Architect template", structure: "stated", tables, links, problems: problems.list, problemCount: problems.count, rowsRead: 0 };
  }

  const tables: ReadTable[] = [];
  let stated = 0;
  let inferred = 0;
  let rowsRead = 0;
  const book = cleanName(fileName.split(/[\\/]/).pop() ?? fileName);
  for (const ws of wb.worksheets) {
    if (ws.state && ws.state !== "visible") {
      problems.add(`sheet ${ws.name}`, "Hidden sheet, skipped");
      continue;
    }
    // header: first row with at least one value, within the first 10 rows
    let headerRow = 0;
    for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
      const vals = (ws.getRow(r).values as ExcelJS.CellValue[]).filter((v) => text(v) !== "");
      if (vals.length) {
        headerRow = r;
        break;
      }
    }
    if (!headerRow) {
      problems.add(`sheet ${ws.name}`, "The sheet is empty, skipped");
      continue;
    }
    const headerCells = ws.getRow(headerRow);
    const cols: { col: number; name: string }[] = [];
    const seen = new Map<string, number>();
    headerCells.eachCell({ includeEmpty: false }, (cell, col) => {
      let name = text(cell.value);
      if (!name) return;
      const n = (seen.get(name.toLowerCase()) ?? 0) + 1;
      seen.set(name.toLowerCase(), n);
      if (n > 1) {
        problems.add(`sheet ${ws.name}, cell ${cell.address}`, `The header ${name} appears ${n} times; this one was named ${name}_${n}`);
        name = `${name}_${n}`;
      }
      cols.push({ col, name });
    });
    const dict = dictionaryColumns(cols.map((c) => c.name));
    if (dict) {
      const rows: string[][] = [];
      for (let r = headerRow + 1; r <= ws.rowCount; r++) {
        const row = ws.getRow(r);
        rows.push(cols.map((c) => text(row.getCell(c.col).value)));
      }
      const ts = tablesFromDictionary(rows, dict, problems, (i) => `sheet ${ws.name}, row ${headerRow + 1 + i}`, "");
      tables.push(...ts);
      stated++;
      continue;
    }
    const profilers = cols.map((c, i) => new FieldProfiler(c.name, i));
    let count = 0;
    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      if (!row.hasValues) continue;
      count++;
      if (count > PROFILE_ROWS) continue;
      cols.forEach((c, i) => {
        const cell = row.getCell(c.col);
        const { value, error } = cellValue(cell.value);
        if (error) problems.add(`sheet ${ws.name}, cell ${cell.address}`, `The cell holds the error ${error}; it counts as empty`);
        profilers[i]!.add(typeof value === "string" ? value : value);
      });
      if (count % 5000 === 0) await yieldNow();
    }
    rowsRead += Math.min(count, PROFILE_ROWS);
    const fields = profilers.map((p, i) => p.finish({ keepSamples, ordinal: i, isFirst: i === 0, key: cols[i]!.name.toLowerCase(), name: cols[i]!.name }));
    const name = cleanName(ws.name);
    tables.push({
      key: ws.name.toLowerCase(),
      name,
      schemaName: null,
      path: `${book} › ${ws.name}`,
      parentKey: null,
      definition: "",
      structure: "inferred",
      rowCount: count,
      fields,
      keys: keysFromFields(fields),
    });
    inferred++;
  }
  return {
    ...base,
    format: stated && !inferred ? "data dictionary" : "workbook",
    structure: stated && inferred ? "mixed" : stated ? "stated" : "inferred",
    tables,
    links: [],
    problems: problems.list,
    problemCount: problems.count,
    rowsRead,
  };
}
