import type { ParsedModel, ParsedTable, ParsedColumn, ParsedRelationship, ParsedConstraint } from "./types";

/**
 * Tolerant CREATE TABLE / ALTER TABLE parser covering PostgreSQL, SQL Server,
 * MySQL, Oracle and ANSI dialects well enough to recover a logical model.
 */

function stripComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const n = sql[i + 1];
    if (c === "'" ) {
      const j = findQuoteEnd(sql, i, "'");
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === "-" && n === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const j = sql.indexOf("*/", i + 2);
      i = j === -1 ? sql.length : j + 2;
      out += " ";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function findQuoteEnd(s: string, start: number, q: string): number {
  let i = start + 1;
  while (i < s.length) {
    if (s[i] === q) {
      if (s[i + 1] === q) {
        i += 2;
        continue;
      }
      return i;
    }
    i++;
  }
  return s.length - 1;
}

const DOLLAR = /\$([A-Za-z_]\w*)?\$/y;

function splitStatements(sql: string): string[] {
  const text = sql
    // pg_dump data blocks: COPY ... FROM stdin; <rows> \.
    .replace(/^COPY\s[^;]*FROM\s+stdin;[\s\S]*?^\\\.\s*$/gim, ";")
    .replace(/^\s*GO\s*$/gim, ";")
    // SQL*Plus statement terminator
    .replace(/^\s*\/\s*$/gm, ";");
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"' || c === "`") {
      const j = findQuoteEnd(text, i, c);
      cur += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "[") {
      const j = text.indexOf("]", i);
      if (j !== -1) {
        cur += text.slice(i, j + 1);
        i = j;
        continue;
      }
    }
    if (c === "$" && !/[\w$]/.test(text[i - 1] ?? "")) {
      // PostgreSQL dollar quoting: $$ ... $$ or $tag$ ... $tag$
      DOLLAR.lastIndex = i;
      const m = DOLLAR.exec(text);
      if (m) {
        const end = text.indexOf(m[0], i + m[0].length);
        const j = end === -1 ? text.length - 1 : end + m[0].length - 1;
        cur += text.slice(i, j + 1);
        i = j;
        continue;
      }
    }
    if (c === "(") depth++;
    if (c === ")") depth = Math.max(0, depth - 1);
    if (c === ";" && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Split by top-level commas. */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'" || c === '"' || c === "`") {
      const j = findQuoteEnd(s, i, c);
      cur += s.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "[") {
      const j = s.indexOf("]", i);
      if (j !== -1) {
        cur += s.slice(i, j + 1);
        i = j;
        continue;
      }
    }
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = findQuoteEnd(s, i, c);
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const IDENT = String.raw`(?:"[^"]+"|\[[^\]]+\]|` + "`[^`]+`" + String.raw`|[A-Za-z_#@$][\w$#@]*)`;
const QUALIFIED = `${IDENT}(?:\\s*\\.\\s*${IDENT}){0,2}`;

function unquote(id: string): string {
  const t = id.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("`") && t.endsWith("`"))) return t.slice(1, -1);
  if (t.startsWith("[") && t.endsWith("]")) return t.slice(1, -1);
  return t;
}

function splitQualified(q: string): { schema: string | null; name: string } {
  const parts = q.match(new RegExp(IDENT, "g"))?.map(unquote) ?? [q];
  if (parts.length >= 2) return { schema: parts[parts.length - 2]!, name: parts[parts.length - 1]! };
  return { schema: null, name: parts[0]! };
}

function parseIdentList(s: string): string[] {
  return splitTopLevel(s).map((x) => unquote(x.replace(/\s+(ASC|DESC)\s*$/i, "").trim()));
}

const COLUMN_STOP =
  /\s+(NOT\s+NULL|NULL|DEFAULT|PRIMARY\s+KEY|REFERENCES|UNIQUE|CHECK|CONSTRAINT|COLLATE|GENERATED|IDENTITY|AUTO_INCREMENT|AUTOINCREMENT|COMMENT|ENCODE|SPARSE|ROWGUIDCOL|ON\s+UPDATE|WITH(?!\s+(?:LOCAL\s+)?TIME\s+ZONE)|CHARACTER\s+SET|ENABLE|DISABLE|VISIBLE|INVISIBLE|MASKING\s+POLICY|TAG)\b/i;

function parseColumn(def: string): { col: ParsedColumn; ref: { table: string; columns: string[] } | null } | null {
  const m = def.match(new RegExp(`^(${IDENT})\\s+([\\s\\S]*)$`));
  if (!m) return null;
  const name = unquote(m[1]!);
  const rest = m[2]!;
  const stop = rest.search(COLUMN_STOP);
  let dataType = (stop === -1 ? rest : rest.slice(0, stop)).trim();
  const tail = stop === -1 ? "" : rest.slice(stop);
  dataType = dataType.replace(/\s+/g, " ").replace(/\s*\(\s*/g, "(").replace(/\s*,\s*/g, ",").replace(/\s*\)/g, ")");
  // SSMS brackets every part of a type ([nvarchar](100)); quoted types also appear in Oracle and MySQL output
  dataType = dataType.replace(/\[([^\]]+)\]/g, "$1").replace(/[`"]/g, "");
  let identity = "";
  if (/\bIDENTITY\b|\bGENERATED\b.*\bIDENTITY\b|\bAUTO_?INCREMENT\b/i.test(tail)) identity = " identity";
  const isPk = /\bPRIMARY\s+KEY\b/i.test(tail);
  const notNull = /\bNOT\s+NULL\b/i.test(tail) || isPk;
  const isUnique = /\bUNIQUE\b/i.test(tail);
  const dm = tail.match(/\bDEFAULT\s+((?:\([^)]*\)|'[^']*'|[^\s,]+)(?:\s*::\s*[\w ]+)?)/i);
  const cm = tail.match(/\bCOMMENT\s+'((?:[^']|'')*)'/i);
  const rm = tail.match(new RegExp(`\\bREFERENCES\\s+(${QUALIFIED})\\s*(?:\\(([^)]*)\\))?`, "i"));
  const check = extractCheck(tail);
  const allowed = check ? allowedValuesOf(check, name) : null;
  return {
    col: {
      name,
      dataType: (dataType || "unknown") + (identity && !/serial/i.test(dataType) ? identity : ""),
      nullable: !notNull,
      isPrimaryKey: isPk,
      isUnique,
      defaultValue: dm ? dm[1]!.trim() : null,
      definition: cm ? cm[1]!.replace(/''/g, "'") : "",
      checkExpression: check && !allowed ? check : null,
      allowedValues: allowed ?? [],
    },
    ref: rm ? { table: rm[1]!, columns: rm[2] ? parseIdentList(rm[2]) : [] } : null,
  };
}

/** Return the expression inside the first CHECK ( ... ) in s, or null. */
function extractCheck(s: string): string | null {
  const m = /\bCHECK\s*\(/i.exec(s);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = matchParen(s, open);
  if (close === -1) return null;
  return s.slice(open + 1, close).replace(/\s+/g, " ").trim();
}

/** Recognize `col IN ('a','b')` (optionally parenthesized) as an allowed-values list. */
function allowedValuesOf(expr: string, column: string): string[] | null {
  const m = expr.match(new RegExp(`^\\(?\\s*(${IDENT})\\s+IN\\s*\\(((?:\\s*'(?:[^']|'')*'\\s*,?)+)\\)\\s*\\)?$`, "i"));
  if (!m || unquote(m[1]!).toLowerCase() !== column.toLowerCase()) return null;
  return [...m[2]!.matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1]!.replace(/''/g, "'"));
}

function addConstraint(t: ParsedTable, c: ParsedConstraint) {
  (t.constraints ??= []).push(c);
}

/** Table-level UNIQUE: single column sets the flag; composite becomes a named alternate key. */
function addUnique(t: ParsedTable, cols: string[], name: string | null) {
  if (cols.length === 1 && !name) {
    const c = t.columns.find((x) => x.name.toLowerCase() === cols[0]!.toLowerCase());
    if (c) {
      c.isUnique = true;
      return;
    }
  }
  addConstraint(t, { name, kind: "ak", columns: cols });
}

/** Table-level CHECK: a single-column IN list becomes allowed values on that column. */
function addCheck(t: ParsedTable, expr: string, name: string | null) {
  for (const c of t.columns) {
    const allowed = allowedValuesOf(expr, c.name);
    if (allowed && !c.allowedValues?.length) {
      c.allowedValues = allowed;
      return;
    }
  }
  addConstraint(t, { name, kind: "check", columns: [], expression: expr });
}

function tableKey(schema: string | null, name: string) {
  return `${(schema ?? "").toLowerCase()}.${name.toLowerCase()}`;
}

export function parseDdl(sql: string): ParsedModel {
  const warnings: string[] = [];
  const tables: ParsedTable[] = [];
  const relationships: ParsedRelationship[] = [];
  const byKey = new Map<string, ParsedTable>();
  const byName = new Map<string, ParsedTable>();
  const find = (qualified: string) => {
    const { schema, name } = splitQualified(qualified);
    return byKey.get(tableKey(schema, name)) ?? byName.get(name.toLowerCase()) ?? null;
  };
  const qualifiedName = (t: ParsedTable) => (t.schemaName ? `${t.schemaName}.${t.name}` : t.name);

  const statements = splitStatements(stripComments(sql));
  let skipped = 0;
  const createRe = new RegExp(
    `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:GLOBAL|LOCAL)\\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED|TRANSIENT|EXTERNAL)\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QUALIFIED})\\s*\\(`,
    "i",
  );

  for (const stmt of statements) {
    const cm = stmt.match(createRe);
    if (cm) {
      const open = stmt.indexOf("(", cm[0].length - 1);
      const close = matchParen(stmt, open);
      if (close === -1) {
        warnings.push(`Could not find the end of CREATE TABLE ${cm[1]}`);
        continue;
      }
      const { schema, name } = splitQualified(cm[1]!);
      const table: ParsedTable = { name, schemaName: schema, definition: "", columns: [] };
      const pending: ParsedRelationship[] = [];
      for (const item of splitTopLevel(stmt.slice(open + 1, close))) {
        const body = item.replace(new RegExp(`^CONSTRAINT\\s+${IDENT}\\s+`, "i"), "");
        const constraintName = item.match(new RegExp(`^CONSTRAINT\\s+(${IDENT})`, "i"))?.[1];
        let m: RegExpMatchArray | null;
        if ((m = body.match(/^PRIMARY\s+KEY\s*(?:CLUSTERED|NONCLUSTERED)?\s*\(([^)]*)\)/i))) {
          const cols = parseIdentList(m[1]!).map((c) => c.toLowerCase());
          for (const c of table.columns) {
            if (cols.includes(c.name.toLowerCase())) {
              c.isPrimaryKey = true;
              c.nullable = false;
            }
          }
        } else if ((m = body.match(new RegExp(`^FOREIGN\\s+KEY\\s*\\(([^)]*)\\)\\s*REFERENCES\\s+(${QUALIFIED})\\s*(?:\\(([^)]*)\\))?`, "i")))) {
          pending.push({
            name: constraintName ? unquote(constraintName) : null,
            childTable: "",
            parentTable: m[2]!,
            childColumns: parseIdentList(m[1]!),
            parentColumns: m[3] ? parseIdentList(m[3]) : [],
          });
        } else if ((m = body.match(new RegExp(`^UNIQUE\\s*(?:KEY|INDEX|CLUSTERED|NONCLUSTERED)?\\s*(${IDENT}\\s*)?\\(([^)]*)\\)`, "i")))) {
          const nm = constraintName ? unquote(constraintName) : m[1] ? unquote(m[1]) : null;
          addUnique(table, parseIdentList(m[2]!), nm);
        } else if (/^CHECK\b/i.test(body)) {
          const expr = extractCheck(body);
          if (expr) addCheck(table, expr, constraintName ? unquote(constraintName) : null);
        } else if ((m = body.match(new RegExp(`^(?:INDEX|KEY)\\s+(?:(${IDENT})\\s*)?\\(([^)]*)\\)`, "i")))) {
          addConstraint(table, { name: m[1] ? unquote(m[1]) : null, kind: "ie", columns: parseIdentList(m[2]!) });
        } else if (/^(INDEX|KEY|FULLTEXT|SPATIAL|EXCLUDE|PERIOD|LIKE)\b/i.test(body)) {
          // ignore
        } else {
          const parsed = parseColumn(item);
          if (!parsed) {
            warnings.push(`Skipped unrecognized line in ${name}: ${item.slice(0, 60)}`);
            continue;
          }
          table.columns.push(parsed.col);
          if (parsed.ref) {
            pending.push({
              name: null,
              childTable: "",
              parentTable: parsed.ref.table,
              childColumns: [parsed.col.name],
              parentColumns: parsed.ref.columns,
            });
          }
        }
      }
      const tail = stmt.slice(close + 1);
      const tc = tail.match(/\bCOMMENT\s*=?\s*'((?:[^']|'')*)'/i);
      if (tc) table.definition = tc[1]!.replace(/''/g, "'");
      tables.push(table);
      byKey.set(tableKey(table.schemaName, table.name), table);
      if (!byName.has(table.name.toLowerCase())) byName.set(table.name.toLowerCase(), table);
      for (const p of pending) relationships.push({ ...p, childTable: qualifiedName(table) });
      continue;
    }

    const am = stmt.match(new RegExp(`^ALTER\\s+TABLE\\s+(?:ONLY\\s+)?(?:IF\\s+EXISTS\\s+)?(${QUALIFIED})\\s+(?:WITH\\s+(?:NO)?CHECK\\s+)?ADD\\s+([\\s\\S]*)$`, "i"));
    if (am) {
      const table = find(am[1]!);
      const body = am[2]!.replace(new RegExp(`^CONSTRAINT\\s+(${IDENT})\\s+`, "i"), "");
      const constraintName = am[2]!.match(new RegExp(`^CONSTRAINT\\s+(${IDENT})`, "i"))?.[1];
      let m: RegExpMatchArray | null;
      if ((m = body.match(new RegExp(`^FOREIGN\\s+KEY\\s*\\(([^)]*)\\)\\s*REFERENCES\\s+(${QUALIFIED})\\s*(?:\\(([^)]*)\\))?`, "i")))) {
        relationships.push({
          name: constraintName ? unquote(constraintName) : null,
          childTable: am[1]!,
          parentTable: m[2]!,
          childColumns: parseIdentList(m[1]!),
          parentColumns: m[3] ? parseIdentList(m[3]) : [],
        });
      } else if (table && (m = body.match(/^PRIMARY\s+KEY\s*(?:CLUSTERED|NONCLUSTERED)?\s*\(([^)]*)\)/i))) {
        const cols = parseIdentList(m[1]!).map((c) => c.toLowerCase());
        for (const c of table.columns) {
          if (cols.includes(c.name.toLowerCase())) {
            c.isPrimaryKey = true;
            c.nullable = false;
          }
        }
      } else if (table && (m = body.match(/^UNIQUE\s*(?:NONCLUSTERED|CLUSTERED)?\s*\(([^)]*)\)/i))) {
        addUnique(table, parseIdentList(m[1]!), constraintName ? unquote(constraintName) : null);
      } else if (table && /^CHECK\b/i.test(body)) {
        const expr = extractCheck(body);
        if (expr) addCheck(table, expr, constraintName ? unquote(constraintName) : null);
      }
      continue;
    }

    const im = stmt.match(
      new RegExp(
        `^CREATE\\s+(UNIQUE\\s+)?(?:(?:CLUSTERED|NONCLUSTERED)\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QUALIFIED})\\s+ON\\s+(?:ONLY\\s+)?(${QUALIFIED})\\s*(?:USING\\s+\\w+\\s*)?\\(([^)]*)\\)`,
        "i",
      ),
    );
    if (im) {
      const table = find(im[3]!);
      if (table) {
        const name = splitQualified(im[2]!).name;
        const cols = parseIdentList(im[4]!);
        if (im[1]) addConstraint(table, { name, kind: "ak", columns: cols });
        else addConstraint(table, { name, kind: "ie", columns: cols });
      } else warnings.push(`Skipped index ${im[2]}: table ${im[3]} not found`);
      continue;
    }

    const comment = stmt.match(new RegExp(`^COMMENT\\s+ON\\s+(TABLE|COLUMN)\\s+(${QUALIFIED})\\s+IS\\s+'((?:[^']|'')*)'`, "i"));
    if (comment) {
      const text = comment[3]!.replace(/''/g, "'");
      if (comment[1]!.toUpperCase() === "TABLE") {
        const t = find(comment[2]!);
        if (t) t.definition = text;
      } else {
        const parts = comment[2]!.match(new RegExp(IDENT, "g"))?.map(unquote) ?? [];
        const colName = parts.pop();
        const t = find(parts.join("."));
        const c = t?.columns.find((x) => x.name.toLowerCase() === colName?.toLowerCase());
        if (c) c.definition = text;
      }
      continue;
    }
    if (/^(CREATE|ALTER|DROP|INSERT|SET|USE|GRANT|BEGIN|COMMIT|IF|EXEC|PRINT|DECLARE)\b/i.test(stmt)) skipped++;
  }

  // resolve relationship table names to canonical names
  const resolved: ParsedRelationship[] = [];
  for (const r of relationships) {
    const child = find(r.childTable);
    const parent = find(r.parentTable);
    if (!child || !parent) {
      warnings.push(`Skipped foreign key ${r.childTable} -> ${r.parentTable}: table not found in the script`);
      continue;
    }
    resolved.push({ ...r, childTable: qualifiedName(child), parentTable: qualifiedName(parent) });
  }
  if (skipped) warnings.push(`Ignored ${skipped} statement(s) that are not tables, keys or indexes (views, inserts, ...)`);
  if (!tables.length) warnings.push("No CREATE TABLE statements were found.");
  return { tables, relationships: resolved, warnings };
}
