import type { SourceKey } from "@workspace/db";
import { parseDdl } from "../importers/ddl";
import type { ParsedModel } from "../importers/types";
import { declaredField } from "./infer";
import { Problems, type ReadLink, type ReadResult, type ReadTable } from "./types";

/** Best guess at which database wrote the script, from tell-tale syntax. */
export function detectDialect(sql: string): string {
  const s = sql.slice(0, 200_000);
  const score: Record<string, number> = { "SQL Server": 0, MySQL: 0, PostgreSQL: 0, Oracle: 0, Snowflake: 0 };
  if (/^\s*GO\s*$/im.test(s)) score["SQL Server"] += 3;
  if (/\[dbo\]|\bON \[PRIMARY\]|\bNVARCHAR\b|\bIDENTITY\s*\(|\bCLUSTERED\b/i.test(s)) score["SQL Server"] += 3;
  if (/`\w+`/.test(s)) score.MySQL += 2;
  if (/\bENGINE\s*=|\bAUTO_INCREMENT\b|MySQL dump|\/\*!\d{5}/i.test(s)) score.MySQL += 3;
  if (/PostgreSQL database dump|\bALTER TABLE ONLY\b|\bcharacter varying\b|::regclass|\bSET search_path\b/i.test(s)) score.PostgreSQL += 3;
  if (/\bVARCHAR2\b|\bNUMBER\s*\(|\bTABLESPACE\b|\bSEGMENT CREATION\b|\bENABLE\s*[,)]/i.test(s)) score.Oracle += 3;
  if (/\bTIMESTAMP_(NTZ|LTZ|TZ)\b|\bVARIANT\b|\bcreate or replace (transient )?table\b|\bautoincrement start\b|VARCHAR\(16777216\)/i.test(s)) score.Snowflake += 3;
  if (/\bNUMBER\(38,0\)/i.test(s)) score.Snowflake += 2;
  const [best, n] = Object.entries(score).sort((a, b) => b[1] - a[1])[0]!;
  return n > 0 ? best : "ANSI SQL";
}

export function readDdlText(text: string, bytes: number): ReadResult {
  const problems = new Problems();
  const parsed = parseDdl(text);
  for (const w of parsed.warnings) {
    if (/^Ignored \d+ statement/.test(w)) continue; // views, inserts, grants: expected, not unreadable
    if (w === "No CREATE TABLE statements were found.") problems.add("whole script", w);
    else problems.add(w.match(/in ([\w.$#@ ]+):/)?.[1] ? `table ${w.match(/in ([\w.$#@ ]+):/)![1]}` : "script", w);
  }
  const { tables, links } = fromParsedModel(parsed, "Declared in the DDL script", "Foreign key");
  return {
    kind: "ddl",
    format: detectDialect(text),
    structure: "stated",
    tables,
    links,
    problems: problems.list,
    problemCount: problems.count,
    rowsRead: 0,
    bytesRead: bytes,
    bytesTotal: bytes,
  };
}

/** Tables and declared links from a model the file states (DDL script or the app's Excel template). */
export function fromParsedModel(parsed: ParsedModel, note: string, what: string): { tables: ReadTable[]; links: ReadLink[] } {
  const keyOf = (schema: string | null, name: string) => `${schema ? `${schema}.` : ""}${name}`.toLowerCase();
  const tables: ReadTable[] = parsed.tables.map((t) => {
    const fields = t.columns.map((c, i) =>
      declaredField({
        key: c.name.toLowerCase(),
        name: c.name,
        ordinal: i,
        type: c.dataType,
        nullable: c.nullable,
        isKey: c.isPrimaryKey,
        definition: c.definition,
        note,
      }),
    );
    const keys: SourceKey[] = [];
    const pk = t.columns.filter((c) => c.isPrimaryKey).map((c) => c.name.toLowerCase());
    if (pk.length) keys.push({ kind: "primary", name: null, fields: pk });
    for (const c of t.columns) if (c.isUnique && !c.isPrimaryKey) keys.push({ kind: "unique", name: null, fields: [c.name.toLowerCase()] });
    for (const k of t.constraints ?? []) {
      if (k.kind === "ak") keys.push({ kind: "unique", name: k.name, fields: k.columns.map((x) => x.toLowerCase()) });
    }
    return {
      key: keyOf(t.schemaName, t.name),
      name: t.name,
      schemaName: t.schemaName,
      path: null,
      parentKey: null,
      definition: t.definition,
      structure: "stated",
      rowCount: null,
      fields,
      keys,
    };
  });
  const byQualified = new Map(parsed.tables.map((t) => [(t.schemaName ? `${t.schemaName}.${t.name}` : t.name).toLowerCase(), keyOf(t.schemaName, t.name)]));
  const links: ReadLink[] = [];
  for (const r of parsed.relationships) {
    const child = byQualified.get(r.childTable.toLowerCase());
    const parent = byQualified.get(r.parentTable.toLowerCase());
    if (!child || !parent) continue;
    const parentTable = tables.find((t) => t.key === parent)!;
    const parentFields = r.parentColumns.length ? r.parentColumns.map((c) => c.toLowerCase()) : (parentTable.keys.find((k) => k.kind === "primary")?.fields ?? []);
    links.push({
      childTable: child,
      parentTable: parent,
      childFields: r.childColumns.map((c) => c.toLowerCase()),
      parentFields,
      origin: "declared",
      evidence: `${what}${r.name ? ` ${r.name}` : ""} in the file`,
    });
  }
  return { tables, links };
}
