import sqlParser from "node-sql-parser";

const { Parser } = sqlParser;
import { Problems } from "../sources/types";
import type { DemandReadResult, FieldRef, FieldUsage, RawItem } from "./types";

/* The parser's AST is loosely typed and varies a little by dialect; walk it as plain data. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;

const parser = new Parser();

/** Best guess at the SQL dialect, so the parser accepts its syntax. Others are tried in turn. */
function dialects(sql: string): string[] {
  const all = ["postgresql", "transactsql", "mysql", "snowflake", "bigquery", "hive"];
  let first = "postgresql";
  if (/\[[\w ]+\]|\bTOP\s+\d|\bGETDATE\(|\bDATEPART\(|\bISNULL\(/i.test(sql)) first = "transactsql";
  else if (/`\w+`/.test(sql)) first = "mysql";
  else if (/\bQUALIFY\b|\bIFF\(|::\s*(number|variant)/i.test(sql)) first = "snowflake";
  return [first, ...all.filter((d) => d !== first)];
}

const DIALECT_LABEL: Record<string, string> = {
  postgresql: "PostgreSQL",
  transactsql: "SQL Server",
  mysql: "MySQL",
  snowflake: "Snowflake",
  bigquery: "BigQuery",
  hive: "Spark / Hive",
};

/** Split a script into statements on semicolons (and SQL Server GO lines) outside quotes and comments, with start lines. */
export function splitStatements(input: string): { text: string; line: number }[] {
  const sql = input.replace(/^[ \t]*GO[ \t]*$/gim, ";");
  const out: { text: string; line: number }[] = [];
  let start = 0;
  let line = 1;
  let q: string | null = null;
  const push = (end: number) => {
    const raw = sql.slice(start, end);
    const lead = raw.match(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/)?.[0] ?? "";
    const text = raw.trim();
    const startLine = line - (raw.match(/\n/g)?.length ?? 0) + (lead.match(/\n/g)?.length ?? 0);
    if (text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim()) out.push({ text, line: startLine });
  };
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === "\n") line++;
    if (q) {
      if (q === "--" && c === "\n") q = null;
      else if (q === "/*" && c === "*" && sql[i + 1] === "/") (q = null), i++;
      else if ((q === "'" || q === '"') && c === q) q = null;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") q = "--";
    else if (c === "/" && sql[i + 1] === "*") q = "/*";
    else if (c === "'" || c === '"') q = c;
    else if (c === ";") {
      push(i);
      start = i + 1;
    }
  }
  push(sql.length);
  return out;
}

const str = (v: Node): string => {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v.value === "string") return v.value;
  if (v.expr) return str(v.expr);
  return "";
};
const funcName = (n: Node): string => {
  const nm = n?.name;
  if (typeof nm === "string") return nm.toUpperCase();
  if (Array.isArray(nm?.name)) return nm.name.map((x: Node) => str(x)).join(".").toUpperCase();
  return "";
};
const args = (n: Node): Node[] => {
  const a = n?.args;
  if (!a) return [];
  if (Array.isArray(a.value)) return a.value;
  if (a.expr) return [a.expr];
  return [];
};

const LEVELS: Record<string, string> = {
  year: "year", yyyy: "year", yy: "year", y: "year",
  quarter: "quarter", qq: "quarter", q: "quarter",
  month: "month", mm: "month", m: "month", mon: "month",
  week: "week", wk: "week", ww: "week", isoweek: "week",
  day: "day", dd: "day", d: "day", date: "day", dayofmonth: "day",
  hour: "hour", hh: "hour",
};

/** A date part taken from a column: DATE_TRUNC('month', x), MONTH(x), EXTRACT(MONTH FROM x), FORMAT(x,'yyyy-MM') ... */
function dateLevel(n: Node): string | null {
  if (!n) return null;
  if (n.type === "extract") return LEVELS[String(str(n.args?.field) || n.args?.field || "").toLowerCase()] ?? null;
  if (n.type !== "function") return null;
  const f = funcName(n);
  const a = args(n);
  const lit = (x: Node) => (x && /string|default/.test(String(x.type)) ? String(x.value ?? "").toLowerCase() : x?.type === "column_ref" ? str(x.column).toLowerCase() : "");
  if (["DATE_TRUNC", "DATETRUNC", "TRUNC", "DATE_PART", "DATEPART", "TIMESTAMP_TRUNC"].includes(f)) {
    const p = lit(a[0]) || lit(a[1]);
    return LEVELS[p.replace(/['"]/g, "")] ?? null;
  }
  if (f === "EXTRACT") return LEVELS[lit(a[0])] ?? null;
  if (["YEAR", "QUARTER", "MONTH", "WEEK", "DAY", "HOUR", "WEEKOFYEAR", "DAYOFMONTH"].includes(f)) return LEVELS[f.toLowerCase().replace("ofyear", "")] ?? null;
  if (["FORMAT", "TO_CHAR", "DATE_FORMAT", "STRFTIME"].includes(f)) {
    const p = lit(a[1]) || lit(a[0]);
    if (/dd|%d/i.test(p)) return "day";
    if (/mm|%m|mon/i.test(p)) return "month";
    if (/q/i.test(p)) return "quarter";
    if (/yy|%y/i.test(p)) return "year";
  }
  if (f === "CAST" || f === "DATE" || f === "CONVERT") {
    if (a.some((x) => x?.type === "column_ref")) return "day";
  }
  return null;
}
const isDateFunc = (n: Node) => dateLevel(n) !== null;

const AGG: Record<string, string> = { SUM: "sum", AVG: "avg", COUNT: "count", MIN: "min", MAX: "max", MEDIAN: "median", STDDEV: "stddev" };

type Scope = {
  /** alias or table name → base table */
  tables: Map<string, { schema: string | null; table: string } | { derived: Map<string, FieldRef[]> }>;
  /** base tables in FROM order */
  order: string[];
};

type Ctx = {
  items: RawItem[];
  place: string;
  ctes: Map<string, Map<string, FieldRef[]>>;
  sql: (n: Node) => string;
};

function walk(n: Node, visit: (x: Node, parents: Node[]) => boolean | void, parents: Node[] = []) {
  if (!n || typeof n !== "object") return;
  if (Array.isArray(n)) {
    for (const x of n) walk(x, visit, parents);
    return;
  }
  if (visit(n, parents) === false) return;
  for (const k of Object.keys(n)) {
    if (k === "parentheses" || k === "loc") continue;
    const v = n[k];
    if (v && typeof v === "object") walk(v, visit, [...parents, n]);
  }
}

/** Resolve a column reference in a scope to the base field(s) it reads. */
function resolveCol(c: Node, scope: Scope, usage: FieldUsage): FieldRef[] {
  const col = str(c.column);
  if (!col || col === "*") return [];
  const alias = c.table ? String(c.table) : null;
  const pick = (key: string) => {
    const t = scope.tables.get(key.toLowerCase());
    if (!t) return null;
    if ("derived" in t) return (t.derived.get(col.toLowerCase()) ?? []).map((r) => ({ ...r, usage: r.usage === "select" ? usage : r.usage }));
    return [{ schema: t.schema, table: t.table, column: col, usage }];
  };
  if (alias) return pick(alias) ?? [{ schema: c.db ?? c.schema ?? null, table: alias, column: col, usage }];
  if (scope.order.length === 1) return pick(scope.order[0]!) ?? [];
  // unqualified with several tables: a derived table that outputs it, else unknown table (matched by field name later)
  for (const k of scope.order) {
    const t = scope.tables.get(k)!;
    if ("derived" in t && t.derived.has(col.toLowerCase())) return pick(k)!;
  }
  return [{ schema: null, table: null, column: col, usage }];
}

function colsIn(n: Node, scope: Scope, usage: (col: Node, parents: Node[]) => FieldUsage): FieldRef[] {
  const out: FieldRef[] = [];
  walk(n, (x, parents) => {
    if (x.type === "column_ref") {
      out.push(...resolveCol(x, scope, usage(x, parents)));
      return false;
    }
    return !(x.type === "select" || x.ast);
  });
  const seen = new Set<string>();
  return out.filter((r) => {
    const k = `${r.schema}.${r.table}.${r.column}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const hasAgg = (n: Node) => {
  let found = false;
  walk(n, (x) => {
    if (x.type === "aggr_func" || (x.type === "function" && x.over)) found = true;
    return x.type !== "select";
  });
  return found;
};

/** How a column is used, from what surrounds it. */
function usageOf(parents: Node[], fallback: FieldUsage): FieldUsage {
  for (let i = parents.length - 1; i >= 0; i--) {
    const p = parents[i]!;
    if (p.type === "aggr_func") {
      const f = String(p.name).toUpperCase();
      if (f === "COUNT") return "count";
      if (f === "MIN" || f === "MAX") return fallback;
      return "aggregate-number";
    }
    if (isDateFunc(p)) return "date";
    if (p.type === "binary_expr" && /^[-+*/%]$/.test(p.operator)) return "number";
  }
  return fallback;
}

const literalUsage = (n: Node): FieldUsage | null => {
  if (!n) return null;
  if (n.type === "number") return "number";
  if (n.type === "date" || n.type === "timestamp") return "date";
  if (/string/.test(String(n.type))) return /^\d{4}-\d{2}-\d{2}/.test(String(n.value)) ? "date" : "string";
  if (n.type === "expr_list" && Array.isArray(n.value) && n.value.length) return literalUsage(n.value[0]);
  if (n.type === "function" && /^(CURRENT_DATE|GETDATE|NOW|SYSDATE|DATEADD|DATE_SUB|DATEADD|CURRENT_TIMESTAMP)$/.test(funcName(n))) return "date";
  if (n.type === "interval") return "date";
  if (n.type === "binary_expr") return literalUsage(n.left) ?? literalUsage(n.right);
  return null;
};

function nameOf(col: Node, ctx: Ctx): string {
  if (col.as) return str(col.as);
  if (col.expr?.type === "column_ref") return str(col.expr.column);
  return ctx.sql(col.expr);
}

/** Read one SELECT (and the CTEs and subqueries inside it), adding what it asks for. Returns its output columns. */
function readSelect(ast: Node, ctx: Ctx, outer?: Scope): Map<string, FieldRef[]> {
  const scope: Scope = { tables: new Map(outer?.tables ?? []), order: [] };
  // CTEs first: their output columns map back to base fields
  for (const w of ast.with ?? []) {
    const inner = w.stmt?.ast ?? w.stmt;
    if (!inner) continue;
    ctx.ctes.set(str(w.name).toLowerCase(), readSelect(inner, ctx));
  }
  for (const f of ast.from ?? []) {
    if (f.expr?.ast || f.expr?.type === "select") {
      const derived = readSelect(f.expr.ast ?? f.expr, ctx);
      const key = String(f.as ?? `subquery${scope.order.length + 1}`).toLowerCase();
      scope.tables.set(key, { derived });
      scope.order.push(key);
      continue;
    }
    if (!f.table) continue;
    const t = String(f.table);
    const cte = ctx.ctes.get(t.toLowerCase());
    const key = String(f.as ?? t).toLowerCase();
    if (cte && !f.db) scope.tables.set(key, { derived: cte });
    else scope.tables.set(key, { schema: f.db ?? f.schema ?? null, table: t });
    if (f.as) scope.tables.set(t.toLowerCase(), scope.tables.get(key)!);
    scope.order.push(key);
  }

  const items = ctx.items;
  const out = new Map<string, FieldRef[]>();
  const aliasExpr = new Map<string, Node>();
  const grouped = !!ast.groupby?.columns?.length || (ast.columns ?? []).some((c: Node) => c?.expr && hasAgg(c.expr));
  const attrSeen = new Set<string>();

  const addAttribute = (expr: Node, name: string, role: string) => {
    const level = dateLevel(expr);
    const fields = colsIn(expr, scope, (_c, parents) => usageOf(parents, level ? "date" : "group"));
    if (!fields.length) return;
    const k = `${fields.map((f) => `${f.table}.${f.column}`).join(",")}|${level ?? ""}`.toLowerCase();
    if (attrSeen.has(k)) return;
    attrSeen.add(k);
    items.push({ kind: "attribute", name, level, role, fields, place: ctx.place, text: ctx.sql(expr) });
    if (level && role === "group") items.push({ kind: "grain", name: level, level, fields, place: ctx.place, text: ctx.sql(expr) });
  };

  for (const c of ast.columns ?? []) {
    if (!c?.expr) continue;
    if (c.expr.type === "column_ref" && str(c.expr.column) === "*") continue;
    const name = nameOf(c, ctx);
    if (c.as) aliasExpr.set(str(c.as).toLowerCase(), c.expr);
    out.set(name.toLowerCase(), colsIn(c.expr, scope, (_c, parents) => usageOf(parents, "select")));
    // subqueries in the select list
    walk(c.expr, (x) => {
      if (!x.ast) return true;
      readSelect(x.ast, ctx, scope);
      return false;
    });
    if (hasAgg(c.expr)) {
      const e = c.expr;
      const fields = colsIn(e, scope, (_c, parents) => usageOf(parents, "number"));
      const agg = e.type === "aggr_func" ? (String(e.name).toUpperCase() === "COUNT" && e.args?.distinct ? "count_distinct" : (AGG[String(e.name).toUpperCase()] ?? "calculated")) : "calculated";
      items.push({ kind: "measure", name, aggregation: agg, calculation: ctx.sql(e), fields, place: ctx.place, text: ctx.sql(e) });
    } else if (grouped) {
      const inGroup = true;
      if (inGroup) addAttribute(c.expr, name, "group");
    } else {
      addAttribute(c.expr, name, "column");
    }
  }

  for (const g of ast.groupby?.columns ?? []) {
    let e = g;
    if (g.type === "column_ref" && !g.table && aliasExpr.has(str(g.column).toLowerCase())) e = aliasExpr.get(str(g.column).toLowerCase());
    if (g.type === "number") {
      const c = (ast.columns ?? [])[Number(g.value) - 1];
      if (c) e = c.expr;
    }
    if (hasAgg(e)) continue;
    const name = g.type === "column_ref" ? str(g.column) : ctx.sql(g);
    addAttribute(e, name, "group");
    // a grouping column named after a grain (GROUP BY month) states the grain even without a date function
    const lvl = LEVELS[name.toLowerCase()] && !dateLevel(e) && ["year", "quarter", "month", "week", "day"].includes(name.toLowerCase()) ? name.toLowerCase() : null;
    if (lvl && !items.some((i) => i.kind === "grain" && i.place === ctx.place && i.level === lvl)) {
      items.push({ kind: "grain", name: lvl, level: lvl, fields: colsIn(e, scope, () => "date"), place: ctx.place, text: name });
    }
  }

  // joins
  for (const f of ast.from ?? []) {
    if (!f.on) continue;
    readCondition(f.on, scope, ctx, true);
  }
  if (ast.where) readCondition(ast.where, scope, ctx, false);
  if (ast.having) readCondition(ast.having, scope, ctx, false, aliasExpr);
  // set operations
  if (ast._next) readSelect(ast._next, ctx, outer);
  return out;
}

function readCondition(n: Node, scope: Scope, ctx: Ctx, inJoin: boolean, aliasExpr?: Map<string, Node>) {
  if (!n) return;
  if (n.type === "binary_expr" && /^(AND|OR)$/i.test(n.operator)) {
    readCondition(n.left, scope, ctx, inJoin, aliasExpr);
    readCondition(n.right, scope, ctx, inJoin, aliasExpr);
    return;
  }
  if (n.type === "unary_expr" && /NOT/i.test(n.operator)) return readCondition(n.expr, scope, ctx, inJoin, aliasExpr);
  // subqueries in conditions
  walk(n, (x) => {
    if (!x.ast) return true;
    readSelect(x.ast, ctx, scope);
    return false;
  });
  if (inJoin && n.type === "binary_expr" && n.operator === "=" && n.left?.type === "column_ref" && n.right?.type === "column_ref") {
    const l = resolveCol(n.left, scope, "join");
    const r = resolveCol(n.right, scope, "join");
    if (l.length === 1 && r.length === 1) {
      ctx.items.push({ kind: "join", name: `${l[0]!.table ?? "?"}.${l[0]!.column} = ${r[0]!.table ?? "?"}.${r[0]!.column}`, fields: [l[0]!, r[0]!], place: ctx.place, text: ctx.sql(n) });
      return;
    }
  }
  if (n.type !== "binary_expr" && n.type !== "function") return;
  const lit = literalUsage(n.right) ?? literalUsage(n.left);
  const isMeasureFilter = hasAgg(n);
  let target = n;
  if (aliasExpr && n.left?.type === "column_ref" && !n.left.table && aliasExpr.has(str(n.left.column).toLowerCase())) target = { ...n, left: aliasExpr.get(str(n.left.column).toLowerCase()) };
  const fields = colsIn(target, scope, (_c, parents) => usageOf(parents, lit ?? "select"));
  if (!fields.length) return;
  const cond = ctx.sql(n);
  const name = fields.length === 1 ? fields[0]!.column : fields.map((f) => f.column).join(", ");
  ctx.items.push({ kind: "filter", name, role: isMeasureFilter ? "having" : "where", detail: cond, fields, place: ctx.place, text: cond, level: lit === "date" ? "period" : null });
}

/** Read analyst SQL: every SELECT's measures, attributes, grain, filters and joins. */
export function readDemandSql(sql: string, fileName: string): DemandReadResult {
  const problems = new Problems();
  const items: RawItem[] = [];
  const statements = splitStatements(sql.replace(/^\uFEFF/, ""));
  const order = dialects(sql);
  let used = null as string | null;
  let readCount = 0;
  for (const [i, st] of statements.entries()) {
    const place = statements.length > 1 ? `statement ${i + 1}, line ${st.line}` : `line ${st.line}`;
    let asts: Node[] | null = null;
    let lastErr = "";
    let dialect: string = used ?? order[0]!;
    for (const d of used ? [used, ...order.filter((x) => x !== used)] : order) {
      try {
        const a = parser.astify(st.text, { database: d });
        asts = Array.isArray(a) ? a : [a];
        dialect = d;
        break;
      } catch (e) {
        if (!lastErr) lastErr = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
      }
    }
    if (!asts) {
      problems.add(place, `This statement could not be read: ${lastErr}`);
      continue;
    }
    used ??= dialect;
    const ctx: Ctx = {
      items,
      place,
      ctes: new Map(),
      sql: (n) => {
        try {
          return parser.exprToSQL(n, { database: dialect }).replace(/[`"[\]]/g, "");
        } catch {
          return "";
        }
      },
    };
    for (const a of asts) {
      const ast = a?.ast ?? a;
      if (ast?.type === "select") {
        readSelect(ast, ctx);
        readCount++;
      } else if (ast?.type === "create" && ast.select) {
        readSelect(ast.select.ast ?? ast.select, ctx);
        readCount++;
      } else if (ast?.type === "insert" && ast.values?.type === "select") {
        readSelect(ast.values, ctx);
        readCount++;
      }
    }
  }
  if (!readCount && !problems.count) problems.add("whole file", "No SELECT statements were found");
  return {
    kind: "sql",
    format: used ? (DIALECT_LABEL[used] ?? used) : null,
    readBy: "parsed",
    summary: `${readCount} quer${readCount === 1 ? "y" : "ies"} read from ${fileName}`,
    items,
    problems: problems.list,
    problemCount: problems.count,
    bytesTotal: Buffer.byteLength(sql),
  };
}
