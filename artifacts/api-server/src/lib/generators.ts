import type { EntityRow, AttributeRow, RelationshipRow, ConstraintRow } from "@workspace/db";
import { nosqlOutput, nosqlStyleOfFormat } from "./nosqlOutput";

export type Graph = { entities: EntityRow[]; attributes: AttributeRow[]; relationships: RelationshipRow[]; constraints?: ConstraintRow[] };
export type GenerateOptions = { /** Open critical findings, listed as comments at the top of the script. */ criticalFindings?: string[] };

const PG_RESERVED = new Set([
  "all", "analyse", "analyze", "and", "any", "array", "as", "asc", "asymmetric", "both", "case", "cast", "check",
  "collate", "column", "constraint", "create", "current_date", "current_role", "current_time", "current_timestamp",
  "current_user", "default", "deferrable", "desc", "distinct", "do", "else", "end", "except", "false", "fetch", "for",
  "foreign", "from", "grant", "group", "having", "in", "initially", "intersect", "into", "lateral", "leading", "limit",
  "localtime", "localtimestamp", "not", "null", "offset", "on", "only", "or", "order", "placing", "primary",
  "references", "returning", "select", "session_user", "some", "symmetric", "table", "then", "to", "trailing", "true",
  "union", "unique", "user", "using", "variadic", "when", "where", "window", "with",
]);

export function isPgReserved(name: string) {
  return PG_RESERVED.has(name.toLowerCase());
}

function pgIdent(name: string) {
  return /^[a-z_][a-z0-9_]*$/.test(name) && !PG_RESERVED.has(name) ? name : `"${name.replace(/"/g, '""')}"`;
}
function tsqlIdent(name: string) {
  return `[${name.replace(/]/g, "]]")}]`;
}
function sparkIdent(name: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/`/g, "``")}\``;
}
function sqlString(s: string) {
  return `'${s.replace(/'/g, "''")}'`;
}
/** Spark SQL string literal: backslash is an escape character in Spark, so escape it and the quote. */
function sparkString(s: string) {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Identifier limits: PostgreSQL truncates at 63 bytes; T-SQL allows 128 characters. */
export const PG_NAME_BYTES = 63;
export const TSQL_NAME_CHARS = 128;
/** Redshift identifiers are at most 127 bytes. */
export const REDSHIFT_NAME_BYTES = 127;

function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(s, "utf8")) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h.toString(36).padStart(6, "0").slice(-6);
}

/** Fit a name into a platform limit. Long names are cut and get a short hash of the full name, so cut names stay distinct. */
export function fitName(name: string, limit: number, unit: "bytes" | "chars"): string {
  const len = (x: string) => (unit === "bytes" ? Buffer.byteLength(x, "utf8") : [...x].length);
  if (len(name) <= limit) return name;
  const suffix = `_${shortHash(name)}`;
  let base = [...name];
  while (base.length && len(base.join("")) + suffix.length > limit) base.pop();
  return base.join("").replace(/_+$/, "") + suffix;
}

/**
 * Hands out object names that are unique across one generated script (compared case-insensitively) and within the
 * platform limit. Records renames so the script can say why a name differs from the model.
 */
class NameRegistry {
  private used = new Set<string>();
  readonly renamed: string[] = [];
  constructor(private limit: number, private unit: "bytes" | "chars") {}
  reserve(name: string) {
    this.used.add(name.toLowerCase());
  }
  /** Take `name`, else the first free alternative, else `name_2`, `name_3`... */
  take(name: string, ...alternatives: string[]): string {
    const fit = (x: string) => fitName(x, this.limit, this.unit);
    let pick: string | null = null;
    for (const c of [name, ...alternatives]) {
      const f = fit(c);
      if (!this.used.has(f.toLowerCase())) { pick = f; break; }
    }
    for (let i = 2; !pick; i++) {
      const f = fit(`${name}_${i}`);
      if (!this.used.has(f.toLowerCase())) pick = f;
    }
    this.used.add(pick.toLowerCase());
    if (pick !== name) this.renamed.push(`${name} -> ${pick}${fit(name) !== name ? " (too long)" : " (name already used in this script)"}`);
    return pick;
  }
}

/** Partition columns named in a partitionBy option ("col", "a, b", "RANGE (col)"); expressions are skipped. */
export function partitionColumns(partitionBy: string | undefined | null): string[] {
  if (!partitionBy) return [];
  const inner = partitionBy.trim().replace(/^(range|list|hash)\s*\(([\s\S]*)\)\s*$/i, "$2");
  return inner
    .split(",")
    .map((x) => x.trim().replace(/^"(.*)"$/, "$1").replace(/^`(.*)`$/, "$1").replace(/^\[(.*)\]$/, "$1"))
    .filter((x) => /^[A-Za-z_][A-Za-z0-9_$]*$/.test(x));
}

/** How a relationship's foreign key is named: by parent, or by child columns when the child has several FKs to that parent. */
function fkBaseName(g: Graph, r: RelationshipRow, child: EntityRow, parent: EntityRow, childCols: string[]) {
  const siblings = g.relationships.filter((x) => x.childEntityId === r.childEntityId && x.parentEntityId === r.parentEntityId && (x.columnPairs ?? []).length);
  return siblings.length > 1 ? `fk_${child.name}_${childCols.join("_")}` : `fk_${child.name}_${parent.name}`;
}

/** Header comments listing open critical findings, so whoever runs the script knows why it may fail. */
function warningLines(prefix: string, warnings: string[] | undefined): string[] {
  if (!warnings?.length) return [];
  return [
    `${prefix} WARNING: this model has ${warnings.length} open critical finding${warnings.length === 1 ? "" : "s"}; the script may fail until ${warnings.length === 1 ? "it is" : "they are"} fixed:`,
    ...warnings.map((w) => `${prefix}   - ${w.replace(/\s+/g, " ").trim()}`),
    "",
  ];
}
function renameLines(prefix: string, names: NameRegistry): string[] {
  if (!names.renamed.length) return [];
  return [`${prefix} Object names changed to keep them unique and within the platform limit:`, ...names.renamed.map((r) => `${prefix}   ${r}`), ""];
}

function attrsOf(g: Graph, e: EntityRow) {
  return g.attributes.filter((a) => a.entityId === e.id).sort((a, b) => a.ordinal - b.ordinal || a.id - b.id);
}
function byId(g: Graph) {
  const ents = new Map(g.entities.map((e) => [e.id, e]));
  const attrs = new Map(g.attributes.map((a) => [a.id, a]));
  return { ents, attrs };
}
function consOf(g: Graph, e: EntityRow, kind: "ak" | "ie" | "check") {
  return (g.constraints ?? []).filter((c) => c.entityId === e.id && c.kind === kind);
}
function colNames(g: Graph, c: ConstraintRow): string[] {
  const { attrs } = byId(g);
  return (c.attributeIds ?? []).map((id) => attrs.get(id)?.name).filter((n): n is string => !!n);
}
/** Column-level check text: allowed values become an IN list, combined with any custom expression. */
function columnCheck(a: AttributeRow, ident: (s: string) => string, str: (s: string) => string = sqlString): string | null {
  const parts: string[] = [];
  if (a.allowedValues?.length) parts.push(`${ident(a.name)} IN (${a.allowedValues.map(str).join(", ")})`);
  if (a.checkExpression) parts.push(a.checkExpression);
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0]! : parts.map((p) => `(${p})`).join(" AND ");
}
function sortedEntities(g: Graph) {
  return [...g.entities].sort((a, b) => (a.schemaName ?? "").localeCompare(b.schemaName ?? "") || a.name.localeCompare(b.name));
}

// ---------------- type translation ----------------

export function toSparkType(t: string): string {
  const s = t.trim().toLowerCase();
  const dec = s.match(/^(?:numeric|decimal|number)\s*\((\d+)\s*(?:,\s*(\d+))?\)/);
  if (dec) return `DECIMAL(${dec[1]},${dec[2] ?? 0})`;
  if (/^(numeric|decimal|money|smallmoney)/.test(s)) return "DECIMAL(19,4)";
  if (/^(bigint|bigserial|int8)/.test(s)) return "BIGINT";
  if (/^(smallint|int2|tinyint)/.test(s)) return "SMALLINT";
  if (/^(int|integer|serial|int4)/.test(s)) return "INT";
  if (/^(double|float8|float\b|float$)/.test(s)) return "DOUBLE";
  if (/^(real|float4)/.test(s)) return "FLOAT";
  if (/^(bool|bit$)/.test(s)) return "BOOLEAN";
  if (/^date$/.test(s)) return "DATE";
  if (/^(timestamp|datetime|datetime2|timestamptz|smalldatetime|datetimeoffset)/.test(s)) return "TIMESTAMP";
  if (/^(bytea|binary|varbinary|blob|image)/.test(s)) return "BINARY";
  if (/^(string|varchar|nvarchar|char|nchar|text|ntext|uuid|uniqueidentifier|json|jsonb|xml|time|character)/.test(s))
    return "STRING";
  return t.toUpperCase();
}

export function toWarehouseType(t: string): string {
  const s = t.trim().toLowerCase();
  const dec = s.match(/^(?:numeric|decimal|number)\s*\((\d+)\s*(?:,\s*(\d+))?\)/);
  if (dec) return `decimal(${dec[1]},${dec[2] ?? 0})`;
  if (/^(numeric|decimal|money|smallmoney)/.test(s)) return "decimal(19,4)";
  if (/^(bigint|bigserial|int8)/.test(s)) return "bigint";
  if (/^(smallint|int2|tinyint)/.test(s)) return "smallint";
  if (/^(int|integer|serial|int4)/.test(s)) return "int";
  if (/^(double|float8|float|real|float4)/.test(s)) return "float";
  if (/^(bool|bit)/.test(s)) return "bit";
  if (/^date$/.test(s)) return "date";
  if (/^time$/.test(s)) return "time(6)";
  if (/^(timestamp|datetime|smalldatetime|datetimeoffset|timestamptz)/.test(s)) return "datetime2(6)";
  if (/^datetime2/.test(s)) return s;
  if (/^(uuid|uniqueidentifier)/.test(s)) return "uniqueidentifier";
  const vc = s.match(/^(?:n?varchar|n?char|character varying|character)\s*\((\d+|max)\)/);
  if (vc) return `varchar(${vc[1]})`;
  if (/^(bytea|binary|varbinary|blob|image)/.test(s)) return "varbinary(8000)";
  if (/^(string|varchar|nvarchar|text|ntext|json|jsonb|xml|char|nchar)/.test(s)) return "varchar(8000)";
  return s;
}

// ---------------- PostgreSQL ----------------

function postgresDdl(g: Graph, title: string, opts: GenerateOptions): string {
  const { ents, attrs } = byId(g);
  const names = new NameRegistry(PG_NAME_BYTES, "bytes");
  // Tables share the schema namespace with indexes (and the indexes behind PK/UNIQUE), so reserve them first.
  for (const e of g.entities) names.reserve(e.name);
  const body: string[] = [];
  const q = (e: EntityRow) => (e.schemaName ? `${pgIdent(e.schemaName)}.${pgIdent(e.name)}` : pgIdent(e.name));
  const inSchema = (e: EntityRow, n: string) => (e.schemaName ? `${pgIdent(e.schemaName)}.${pgIdent(n)}` : pgIdent(n));
  const schemas = [...new Set(g.entities.map((e) => e.schemaName).filter((s): s is string => !!s && s !== "public"))];
  for (const s of schemas) body.push(`CREATE SCHEMA IF NOT EXISTS ${pgIdent(s)};`);
  if (schemas.length) body.push("");

  for (const e of sortedEntities(g)) {
    const cols = attrsOf(g, e);
    const lines = cols.map((a) => {
      let l = `    ${pgIdent(a.name)} ${a.dataType}`;
      const identity = /generated\s+(always|by default)\s+as\s+identity/i.test(a.dataType);
      if (!a.nullable && !identity) l += " NOT NULL";
      if (a.defaultValue) l += ` DEFAULT ${a.defaultValue}`;
      return l;
    });
    const pk = cols.filter((a) => a.isPrimaryKey);
    if (pk.length) lines.push(`    CONSTRAINT ${pgIdent(names.take(`pk_${e.name}`))} PRIMARY KEY (${pk.map((a) => pgIdent(a.name)).join(", ")})`);
    for (const u of cols.filter((a) => a.isUnique && !a.isPrimaryKey)) {
      lines.push(`    CONSTRAINT ${pgIdent(names.take(`uq_${e.name}_${u.name}`))} UNIQUE (${pgIdent(u.name)})`);
    }
    for (const k of consOf(g, e, "ak")) {
      const cn = colNames(g, k);
      if (cn.length) lines.push(`    CONSTRAINT ${pgIdent(names.take(k.name, `${k.name}_${e.name}`))} UNIQUE (${cn.map(pgIdent).join(", ")})`);
    }
    for (const a of cols) {
      const ck = columnCheck(a, pgIdent);
      if (ck) lines.push(`    CONSTRAINT ${pgIdent(names.take(`ck_${e.name}_${a.name}`))} CHECK (${ck})`);
    }
    for (const k of consOf(g, e, "check")) {
      if (k.expression) lines.push(`    CONSTRAINT ${pgIdent(names.take(k.name, `${k.name}_${e.name}`))} CHECK (${k.expression})`);
    }
    let stmt = `CREATE TABLE ${q(e)} (\n${lines.join(",\n")}\n)`;
    const part = e.options?.["partitionBy"]?.trim();
    if (part) stmt += `\nPARTITION BY ${/^(range|list|hash)\s*\(/i.test(part) ? part : `RANGE (${part})`}`;
    body.push(stmt + ";");
    if (part) {
      const def = names.take(`${e.name}_default`);
      body.push(
        `-- Default partition so inserts work right away. Add real partitions for ${e.name}, e.g.`,
        `--   CREATE TABLE ${inSchema(e, `${e.name}_2026`)} PARTITION OF ${q(e)} FOR VALUES FROM (...) TO (...);`,
        `CREATE TABLE ${inSchema(e, def)} PARTITION OF ${q(e)} DEFAULT;`,
      );
    }
    if (e.definition) body.push(`COMMENT ON TABLE ${q(e)} IS ${sqlString(e.definition)};`);
    for (const a of cols) {
      if (a.definition) body.push(`COMMENT ON COLUMN ${q(e)}.${pgIdent(a.name)} IS ${sqlString(a.definition)};`);
    }
    body.push("");
  }

  const fks: string[] = [];
  const idx: string[] = [];
  const userIdx: string[] = [];
  const indexed = new Set<string>();
  for (const e of sortedEntities(g)) {
    for (const k of consOf(g, e, "ie")) {
      const cn = colNames(g, k);
      if (!cn.length) continue;
      indexed.add(`${e.id}:${(k.attributeIds ?? []).join(",")}`);
      userIdx.push(`CREATE INDEX ${pgIdent(names.take(k.name, `${k.name}_${e.name}`))} ON ${q(e)} (${cn.map(pgIdent).join(", ")});`);
    }
    // Leading columns of AKs are already indexed by their unique index.
    for (const k of consOf(g, e, "ak")) indexed.add(`${e.id}:${(k.attributeIds ?? []).join(",")}`);
  }
  for (const r of g.relationships) {
    const p = ents.get(r.parentEntityId);
    const c = ents.get(r.childEntityId);
    const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.parentAttributeId) && attrs.has(x.childAttributeId));
    if (!p || !c || !pairs.length) continue;
    const childCols = pairs.map((x) => attrs.get(x.childAttributeId)!.name);
    const cc = childCols.map(pgIdent).join(", ");
    const pc = pairs.map((x) => pgIdent(attrs.get(x.parentAttributeId)!.name)).join(", ");
    fks.push(`ALTER TABLE ${q(c)}\n    ADD CONSTRAINT ${pgIdent(names.take(fkBaseName(g, r, c, p, childCols)))} FOREIGN KEY (${cc}) REFERENCES ${q(p)} (${pc});`);
    const childPk = attrsOf(g, c).filter((a) => a.isPrimaryKey);
    const leadsPk = childPk.length > 0 && childPk[0]!.id === pairs[0]!.childAttributeId;
    const key = `${c.id}:${pairs[0]!.childAttributeId}`;
    const alreadyIndexed = [...indexed].some((k) => {
      const [eid, ids] = k.split(":");
      return Number(eid) === c.id && ids!.split(",")[0] === String(pairs[0]!.childAttributeId);
    });
    if (!leadsPk && !alreadyIndexed) {
      indexed.add(key);
      idx.push(`CREATE INDEX ${pgIdent(names.take(`ix_${c.name}_${childCols.join("_")}`))} ON ${q(c)} (${cc});`);
    }
  }
  if (fks.length) body.push("-- Foreign keys", ...fks, "");
  if (userIdx.length) body.push("-- Indexes (inversion entries)", ...userIdx, "");
  if (idx.length) body.push("-- Indexes on foreign key columns", ...idx, "");
  return [`-- ${title}`, `-- Generated by Data Architect Studio for PostgreSQL`, "", ...warningLines("--", opts.criticalFindings), ...renameLines("--", names), ...body].join("\n");
}

// ---------------- Fabric Lakehouse (Spark SQL) ----------------

type SparkTable = { name: string; notes: string[]; statements: string[] };

/** One entry per table: comment notes plus the individual statements (no statement ever needs to be split later). */
function sparkTables(g: Graph): SparkTable[] {
  const { ents, attrs } = byId(g);
  const names = new NameRegistry(Number.MAX_SAFE_INTEGER, "chars");
  return sortedEntities(g).map((e) => {
    const name = e.schemaName ? `${sparkIdent(e.schemaName)}.${sparkIdent(e.name)}` : sparkIdent(e.name);
    const cols = attrsOf(g, e).map((a) => {
      let l = `    ${sparkIdent(a.name)} ${toSparkType(a.dataType)}`;
      if (!a.nullable) l += " NOT NULL";
      if (a.definition) l += ` COMMENT ${sparkString(a.definition)}`;
      return l;
    });
    let s = `CREATE TABLE IF NOT EXISTS ${name} (\n${cols.join(",\n")}\n)\nUSING DELTA`;
    const part = partitionColumns(e.options?.["partitionBy"]);
    if (part.length) s += `\nPARTITIONED BY (${part.map(sparkIdent).join(", ")})`;
    if (e.definition) s += `\nCOMMENT ${sparkString(e.definition)}`;
    const props: string[] = [];
    if (e.options?.["scdType"]) props.push(`'scd_type' = ${sparkString(e.options["scdType"])}`);
    const pk = attrsOf(g, e).filter((a) => a.isPrimaryKey);
    if (pk.length) props.push(`'primary_key' = ${sparkString(pk.map((a) => a.name).join(","))}`);
    const aks = consOf(g, e, "ak").map((k) => `${k.name}(${colNames(g, k).join(",")})`);
    if (aks.length) props.push(`'alternate_keys' = ${sparkString(aks.join(";"))}`);
    if (props.length) s += `\nTBLPROPERTIES (${props.join(", ")})`;
    const statements = [s];
    for (const a of attrsOf(g, e)) {
      const ck = columnCheck(a, sparkIdent, sparkString);
      if (ck) statements.push(`ALTER TABLE ${name} ADD CONSTRAINT ${sparkIdent(names.take(`ck_${e.name}_${a.name}`))} CHECK (${ck})`);
    }
    for (const k of consOf(g, e, "check")) {
      if (k.expression) statements.push(`ALTER TABLE ${name} ADD CONSTRAINT ${sparkIdent(names.take(k.name, `${k.name}_${e.name}`))} CHECK (${k.expression})`);
    }
    const oneLine = (x: string) => x.replace(/\s+/g, " ");
    const notes = [
      ...g.relationships
        .filter((r) => r.childEntityId === e.id)
        .map((r) => {
          const p = ents.get(r.parentEntityId);
          const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.childAttributeId) && attrs.has(x.parentAttributeId));
          if (!p || !pairs.length) return null;
          return oneLine(`FK (not enforced): (${pairs.map((x) => attrs.get(x.childAttributeId)!.name).join(", ")}) -> ${p.name}(${pairs.map((x) => attrs.get(x.parentAttributeId)!.name).join(", ")})`);
        })
        .filter((x): x is string => !!x),
      ...consOf(g, e, "ie").map((k) => oneLine(`Index ${k.name} (${colNames(g, k).join(", ")}): Delta has no secondary indexes; consider Z-ORDER / liquid clustering on these columns.`)),
    ];
    return { name, notes, statements };
  });
}

function sparkSqlDdl(g: Graph, title: string, opts: GenerateOptions): string {
  return [
    `-- ${title}`,
    "-- Generated by Data Architect Studio for Microsoft Fabric Lakehouse (Delta)",
    "-- Key constraints are not enforced in Delta; they are recorded as table properties/comments.",
    "",
    ...warningLines("--", opts.criticalFindings),
    ...sparkTables(g).map((t) => [...t.notes.map((n) => `-- ${n}`), ...t.statements.map((x) => `${x};`)].join("\n") + "\n"),
  ].join("\n");
}

/** A Python string literal holding `text` exactly: backslashes and quotes are escaped, so nothing is read as an escape. */
export function pyTripleQuoted(text: string): string {
  return `"""${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\0/g, "\\0")}"""`;
}

function pysparkNotebook(g: Graph, title: string, opts: GenerateOptions): string {
  const oneLine = (x: string) => x.replace(/\s+/g, " ");
  const lines = [
    `# ${oneLine(title)}`,
    "# Generated by Data Architect Studio - Microsoft Fabric Lakehouse notebook",
    "# Attach this notebook to the target Lakehouse and run all cells.",
    "",
    ...warningLines("#", opts.criticalFindings),
    "ddl_statements = [",
  ];
  for (const t of sparkTables(g)) {
    for (const n of t.notes) lines.push(`    # ${n}`);
    // One spark.sql() call per statement, built from the model directly (never by splitting SQL text).
    for (const stmt of t.statements) lines.push(`    (${JSON.stringify(t.name)}, ${pyTripleQuoted(stmt)}),`);
  }
  lines.push("]", "", "for table_name, ddl in ddl_statements:", "    print(f\"Creating {table_name}\")", "    spark.sql(ddl)", "");
  lines.push('spark.sql("SHOW TABLES").show(truncate=False)');
  return lines.join("\n");
}

/** The statements the notebook runs, in order (used by tests to check the notebook runs exactly these). */
export function sparkStatementsFor(g: Graph): string[] {
  return sparkTables(g).flatMap((t) => t.statements);
}

// ---------------- Fabric Warehouse (T-SQL) ----------------

function warehouseDdl(g: Graph, title: string, opts: GenerateOptions): string {
  const { ents, attrs } = byId(g);
  const names = new NameRegistry(TSQL_NAME_CHARS, "chars");
  for (const e of g.entities) names.reserve(e.name);
  const q = (e: EntityRow) => `${tsqlIdent(e.schemaName || "dbo")}.${tsqlIdent(e.name)}`;
  const out: string[] = [];
  const schemas = [...new Set(g.entities.map((e) => e.schemaName).filter((s): s is string => !!s && s !== "dbo"))];
  for (const s of schemas) {
    out.push(`IF NOT EXISTS (SELECT 1 FROM sys.schemas WHERE name = ${sqlString(s)}) EXEC('CREATE SCHEMA ${tsqlIdent(s)}');`);
  }
  if (schemas.length) out.push("GO", "");
  const constraints: string[] = [];
  const unsupported: string[] = [];
  for (const e of sortedEntities(g)) {
    const cols = attrsOf(g, e);
    const lines = cols.map((a) => `    ${tsqlIdent(a.name)} ${toWarehouseType(a.dataType)} ${a.nullable ? "NULL" : "NOT NULL"}`);
    out.push(`CREATE TABLE ${q(e)}\n(\n${lines.join(",\n")}\n);`, "");
    const pk = cols.filter((a) => a.isPrimaryKey);
    if (pk.length) {
      constraints.push(
        `ALTER TABLE ${q(e)} ADD CONSTRAINT ${tsqlIdent(names.take(`pk_${e.name}`))} PRIMARY KEY NONCLUSTERED (${pk.map((a) => tsqlIdent(a.name)).join(", ")}) NOT ENFORCED;`,
      );
    }
    for (const u of cols.filter((a) => a.isUnique && !a.isPrimaryKey)) {
      constraints.push(
        `ALTER TABLE ${q(e)} ADD CONSTRAINT ${tsqlIdent(names.take(`uq_${e.name}_${u.name}`))} UNIQUE NONCLUSTERED (${tsqlIdent(u.name)}) NOT ENFORCED;`,
      );
    }
    for (const k of consOf(g, e, "ak")) {
      const cn = colNames(g, k);
      if (cn.length)
        constraints.push(
          `ALTER TABLE ${q(e)} ADD CONSTRAINT ${tsqlIdent(names.take(k.name, `${k.name}_${e.name}`))} UNIQUE NONCLUSTERED (${cn.map(tsqlIdent).join(", ")}) NOT ENFORCED;`,
        );
    }
    for (const a of cols) {
      const ck = columnCheck(a, tsqlIdent);
      if (ck) unsupported.push(`-- CHECK on ${e.name}.${a.name} not supported in Fabric Warehouse: ${ck}`);
    }
    for (const k of consOf(g, e, "check")) {
      if (k.expression) unsupported.push(`-- CHECK ${k.name} on ${e.name} not supported in Fabric Warehouse: ${k.expression}`);
    }
    for (const k of consOf(g, e, "ie")) {
      unsupported.push(`-- Index ${k.name} on ${e.name} (${colNames(g, k).join(", ")}): Fabric Warehouse has no user-defined indexes; rely on automatic statistics.`);
    }
  }
  for (const r of g.relationships) {
    const p = ents.get(r.parentEntityId);
    const c = ents.get(r.childEntityId);
    const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.parentAttributeId) && attrs.has(x.childAttributeId));
    if (!p || !c || !pairs.length) continue;
    const childCols = pairs.map((x) => attrs.get(x.childAttributeId)!.name);
    constraints.push(
      `ALTER TABLE ${q(c)} ADD CONSTRAINT ${tsqlIdent(names.take(fkBaseName(g, r, c, p, childCols)))} FOREIGN KEY (${childCols.map(tsqlIdent).join(", ")}) REFERENCES ${q(p)} (${pairs.map((x) => tsqlIdent(attrs.get(x.parentAttributeId)!.name)).join(", ")}) NOT ENFORCED;`,
    );
  }
  if (constraints.length) out.push("-- Informational constraints", ...constraints, "");
  if (unsupported.length) out.push("-- Not supported by Fabric Warehouse (enforce in pipelines or semantic layer)", ...unsupported, "");
  return [
    `-- ${title}`,
    "-- Generated by Data Architect Studio for Microsoft Fabric Warehouse (T-SQL)",
    "-- Fabric Warehouse constraints must be NONCLUSTERED and NOT ENFORCED.",
    "",
    ...warningLines("--", opts.criticalFindings),
    ...renameLines("--", names),
    ...out,
  ].join("\n");
}

// ---------------- Amazon Redshift ----------------

/** Words Redshift reserves on top of the PostgreSQL ones (quoted when used as names). */
const REDSHIFT_RESERVED = new Set([
  ...PG_RESERVED,
  "aes128", "aes256", "allowoverwrite", "authorization", "backup", "between", "binary", "blanksasnull", "bytedict",
  "bzip2", "credentials", "cross", "current_user_id", "defrag", "deflate", "delta", "delta32k", "disable", "emptyasnull",
  "enable", "encode", "encrypt", "encryption", "explicit", "freeze", "full", "globaldict256", "globaldict64k", "gzip",
  "identity", "ignore", "ilike", "inner", "is", "isnull", "join", "language", "left", "like", "lun", "luns", "lzo",
  "lzop", "minus", "mostly16", "mostly32", "mostly8", "natural", "new", "notnull", "nulls", "off", "offline", "oid",
  "old", "open", "outer", "overlaps", "parallel", "partition", "percent", "permissions", "pivot", "raw", "readratio",
  "recover", "respect", "rejectlog", "resort", "restore", "right", "similar", "snapshot", "sysdate", "system", "tag",
  "tdes", "text255", "text32k", "timestamp", "top", "truncatecolumns", "unpivot", "verbose", "wallet", "without",
]);

export function isRedshiftReserved(name: string) {
  return REDSHIFT_RESERVED.has(name.toLowerCase());
}

function rsIdent(name: string) {
  return /^[a-z_][a-z0-9_$]*$/.test(name) && !REDSHIFT_RESERVED.has(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

/** Translate a type from another platform (or a logical type) to Redshift; Redshift types pass through. */
export function toRedshiftType(t: string): string {
  const raw = t.trim();
  const s = raw.toLowerCase().replace(/\s+/g, " ");
  // arrays have no Redshift column type; SUPER holds them as JSON arrays
  if (/\[\s*\d*\s*\]\s*$/.test(s) || /^array\s*</.test(s)) return "SUPER";
  if (/generated (always|by default) as identity/.test(s) || /^(big)?serial\b/.test(s) || /\bidentity\s*\(/.test(s)) {
    const base = /^(int|integer|int4|serial)\b/.test(s) ? "INTEGER" : "BIGINT";
    const m = s.match(/identity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/);
    return `${base} IDENTITY(${m ? `${m[1]},${m[2]}` : "1,1"})`;
  }
  const dec = s.match(/^(?:numeric|decimal|number)\s*\((\d+)\s*(?:,\s*(\d+))?\)/);
  if (dec) return `DECIMAL(${Math.min(38, Number(dec[1]))},${dec[2] ?? 0})`;
  if (/^(numeric|decimal|number|money|smallmoney|currency)\b/.test(s)) return "DECIMAL(19,4)";
  if (/^(bigint|int8|long|biginteger)\b/.test(s)) return "BIGINT";
  if (/^(smallint|int2|tinyint|byte|smallinteger)\b/.test(s)) return "SMALLINT";
  if (/^(int|integer|int4)\b/.test(s)) return "INTEGER";
  if (/^(double|float8|float\b|float$)/.test(s)) return "DOUBLE PRECISION";
  if (/^(real|float4)\b/.test(s)) return "REAL";
  if (/^(bool|boolean|bit$)/.test(s)) return "BOOLEAN";
  if (/^date$/.test(s)) return "DATE";
  if (/^(timestamptz|timestamp\s*(\(\d+\))? with time zone|datetimeoffset)\b/.test(s)) return "TIMESTAMPTZ";
  if (/^(timestamp|datetime2?|smalldatetime|timestamp_ntz)\b/.test(s)) return "TIMESTAMP";
  if (/^(timetz|time\s*(\(\d+\))? with time zone)\b/.test(s)) return "TIMETZ";
  if (/^time\b/.test(s)) return "TIME";
  if (/^(uuid|uniqueidentifier|guid)\b/.test(s)) return "CHAR(36)";
  if (/^(json|jsonb|super|variant|document|xml)\b/.test(s)) return "SUPER";
  if (/^(geometry|geography|hllsketch)\b/.test(s)) return s.toUpperCase();
  const bin = s.match(/^(?:varbinary|varbyte|binary varying|binary)\s*\((\d+)\)/);
  if (bin) return `VARBYTE(${bin[1]})`;
  if (/^(bytea|binary|varbinary|varbyte|blob|image)\b/.test(s)) return "VARBYTE(65535)";
  const vc = s.match(/^(?:n?varchar|character varying|varchar2|string|nvarchar2)\s*\((\d+|max)\)/);
  if (vc) return vc[1] === "max" ? "VARCHAR(65535)" : `VARCHAR(${Math.min(65535, Number(vc[1]))})`;
  const ch = s.match(/^(?:n?char|character|bpchar)\s*\((\d+)\)/);
  if (ch) return `CHAR(${Math.min(4096, Number(ch[1]))})`;
  if (/^(text|ntext|string|varchar|nvarchar|character varying|clob)\b/.test(s)) return "VARCHAR(65535)";
  if (/^(char|nchar|character|bpchar)$/.test(s)) return "CHAR(1)";
  return raw.toUpperCase();
}

export type RedshiftOptions = {
  distStyle: "AUTO" | "EVEN" | "KEY" | "ALL";
  distKey: string | null;
  sortKey: string[] | "AUTO";
  sortStyle: "COMPOUND" | "INTERLEAVED";
  /** Table-level ENCODE AUTO, or per-column encodings. */
  encodeAuto: boolean;
  columnEncodings: Map<string, string>;
  /** Why options were ignored or derived, for comments and lint. */
  notes: string[];
};

const RS_ENCODINGS = new Set(["raw", "az64", "bytedict", "delta", "delta32k", "lzo", "mostly8", "mostly16", "mostly32", "runlength", "text255", "text32k", "zstd"]);

/** Read the Redshift table options (distStyle, distKey, sortKey, sortStyle, encode) against the table's columns. */
export function redshiftOptions(options: Record<string, string> | null | undefined, columns: string[]): RedshiftOptions {
  const o = options ?? {};
  const get = (...keys: string[]) => {
    for (const k of keys) for (const [key, v] of Object.entries(o)) if (key.toLowerCase() === k.toLowerCase() && v?.trim()) return v.trim();
    return "";
  };
  const notes: string[] = [];
  const byLower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  const col = (x: string) => byLower.get(x.trim().replace(/^"(.*)"$/, "$1").toLowerCase()) ?? null;

  let distKey: string | null = null;
  const dk = get("distKey");
  if (dk) {
    distKey = col(dk);
    if (!distKey) notes.push(`distKey ${dk} is not a column of the table`);
  }
  let style = get("distStyle", "distribution").toUpperCase();
  if (!["AUTO", "EVEN", "KEY", "ALL"].includes(style)) {
    if (style) notes.push(`distStyle ${style} is not AUTO, EVEN, KEY or ALL`);
    style = distKey ? "KEY" : "AUTO";
  }
  if (style === "KEY" && !distKey) {
    if (!dk) notes.push("distStyle KEY needs a distKey column");
    style = "AUTO";
  }
  if (style !== "KEY" && distKey) {
    notes.push(`distKey ${distKey} is ignored because distStyle is ${style}`);
    distKey = null;
  }

  let sortKey: string[] | "AUTO" = [];
  const sk = get("sortKey");
  if (sk.toUpperCase() === "AUTO") sortKey = "AUTO";
  else if (sk) {
    for (const x of partitionColumns(sk.replace(/^(compound|interleaved)\s+/i, ""))) {
      const c = col(x);
      if (c) (sortKey as string[]).push(c);
      else notes.push(`sortKey column ${x} is not a column of the table`);
    }
  } else {
    // Other platforms partition by date; on Redshift the same column is the natural sort key.
    const part = partitionColumns(get("partitionBy")).map(col).filter((c): c is string => !!c);
    if (part.length) {
      sortKey = part;
      notes.push(`sort key taken from partitionBy (${part.join(", ")}); Redshift has no partitions`);
    }
  }
  let sortStyle: RedshiftOptions["sortStyle"] = /^interleaved\b/i.test(sk) || get("sortStyle").toUpperCase() === "INTERLEAVED" ? "INTERLEAVED" : "COMPOUND";
  if (sortStyle === "INTERLEAVED" && Array.isArray(sortKey) && sortKey.length > 8) {
    notes.push("an interleaved sort key takes at most 8 columns; using the first 8");
    sortKey = sortKey.slice(0, 8);
  }
  if (sortStyle === "INTERLEAVED" && !Array.isArray(sortKey)) sortStyle = "COMPOUND";

  const enc = get("encode", "encoding");
  const columnEncodings = new Map<string, string>();
  let encodeAuto = !enc || enc.toUpperCase() === "AUTO";
  if (!encodeAuto) {
    for (const part of enc.split(",")) {
      const m = part.trim().match(/^"?([^"=:\s]+)"?\s*[=:\s]\s*([A-Za-z0-9]+)$/);
      const c = m ? col(m[1]!) : null;
      const e = m?.[2]?.toLowerCase();
      if (c && e && RS_ENCODINGS.has(e)) columnEncodings.set(c, e.toUpperCase());
      else notes.push(`encode entry "${part.trim()}" is not column=encoding with a known encoding`);
    }
    if (!columnEncodings.size) encodeAuto = true;
  }
  return { distStyle: style as RedshiftOptions["distStyle"], distKey, sortKey, sortStyle, encodeAuto, columnEncodings, notes };
}

function redshiftDdl(g: Graph, title: string, opts: GenerateOptions): string {
  const { ents, attrs } = byId(g);
  const names = new NameRegistry(REDSHIFT_NAME_BYTES, "bytes");
  for (const e of g.entities) names.reserve(e.name);
  const q = (e: EntityRow) => (e.schemaName ? `${rsIdent(e.schemaName)}.${rsIdent(e.name)}` : rsIdent(e.name));
  const body: string[] = [];
  const schemas = [...new Set(g.entities.map((e) => e.schemaName).filter((s): s is string => !!s && s !== "public"))];
  for (const s of schemas) body.push(`CREATE SCHEMA IF NOT EXISTS ${rsIdent(s)};`);
  if (schemas.length) body.push("");
  const unsupported: string[] = [];
  const oneLine = (x: string) => x.replace(/\s+/g, " ");

  for (const e of sortedEntities(g)) {
    const cols = attrsOf(g, e);
    const ro = redshiftOptions(e.options, cols.map((a) => a.name));
    const lines = cols.map((a) => {
      const type = toRedshiftType(a.dataType);
      let l = `    ${rsIdent(a.name)} ${type}`;
      if (!a.nullable) l += " NOT NULL";
      if (a.defaultValue && !/identity/i.test(type)) l += ` DEFAULT ${a.defaultValue}`;
      const enc = ro.columnEncodings.get(a.name);
      if (enc) l += ` ENCODE ${enc}`;
      return l;
    });
    const pk = cols.filter((a) => a.isPrimaryKey);
    if (pk.length) lines.push(`    CONSTRAINT ${rsIdent(names.take(`pk_${e.name}`))} PRIMARY KEY (${pk.map((a) => rsIdent(a.name)).join(", ")})`);
    for (const u of cols.filter((a) => a.isUnique && !a.isPrimaryKey)) {
      lines.push(`    CONSTRAINT ${rsIdent(names.take(`uq_${e.name}_${u.name}`))} UNIQUE (${rsIdent(u.name)})`);
    }
    for (const k of consOf(g, e, "ak")) {
      const cn = colNames(g, k);
      if (cn.length) lines.push(`    CONSTRAINT ${rsIdent(names.take(k.name, `${k.name}_${e.name}`))} UNIQUE (${cn.map(rsIdent).join(", ")})`);
    }
    let stmt = `CREATE TABLE IF NOT EXISTS ${q(e)} (\n${lines.join(",\n")}\n)\nDISTSTYLE ${ro.distStyle}`;
    if (ro.distKey) stmt += `\nDISTKEY (${rsIdent(ro.distKey)})`;
    if (ro.sortKey === "AUTO") stmt += "\nSORTKEY AUTO";
    else if (ro.sortKey.length) stmt += `\n${ro.sortStyle === "INTERLEAVED" ? "INTERLEAVED " : "COMPOUND "}SORTKEY (${ro.sortKey.map(rsIdent).join(", ")})`;
    if (ro.encodeAuto) stmt += "\nENCODE AUTO";
    const head = ro.notes.map((n) => `-- ${e.name}: ${oneLine(n)}`);
    if (e.options?.["scdType"]) head.push(`-- ${e.name}: SCD type ${oneLine(e.options["scdType"])}`);
    body.push(...head, stmt + ";");
    if (e.definition) body.push(`COMMENT ON TABLE ${q(e)} IS ${sqlString(e.definition)};`);
    for (const a of cols) {
      if (a.definition) body.push(`COMMENT ON COLUMN ${q(e)}.${rsIdent(a.name)} IS ${sqlString(a.definition)};`);
    }
    body.push("");
    for (const a of cols) {
      const ck = columnCheck(a, rsIdent);
      if (ck) unsupported.push(`-- CHECK on ${e.name}.${a.name}: ${oneLine(ck)}`);
    }
    for (const k of consOf(g, e, "check")) if (k.expression) unsupported.push(`-- CHECK ${k.name} on ${e.name}: ${oneLine(k.expression)}`);
    for (const k of consOf(g, e, "ie")) {
      unsupported.push(`-- Index ${k.name} on ${e.name} (${colNames(g, k).join(", ")}): Redshift has no indexes; use a sort key or distribution key on these columns.`);
    }
  }

  const fks: string[] = [];
  for (const r of g.relationships) {
    const p = ents.get(r.parentEntityId);
    const c = ents.get(r.childEntityId);
    const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.parentAttributeId) && attrs.has(x.childAttributeId));
    if (!p || !c || !pairs.length) continue;
    const childCols = pairs.map((x) => attrs.get(x.childAttributeId)!.name);
    fks.push(
      `ALTER TABLE ${q(c)} ADD CONSTRAINT ${rsIdent(names.take(fkBaseName(g, r, c, p, childCols)))} FOREIGN KEY (${childCols.map(rsIdent).join(", ")}) REFERENCES ${q(p)} (${pairs.map((x) => rsIdent(attrs.get(x.parentAttributeId)!.name)).join(", ")});`,
    );
  }
  if (fks.length) body.push("-- Foreign keys (informational: Redshift does not enforce them, the planner trusts them)", ...fks, "");
  if (unsupported.length) body.push("-- Not supported by Redshift (enforce in the load or with data tests)", ...unsupported, "");
  return [
    `-- ${oneLine(title)}`,
    "-- Generated by Data Architect Studio for Amazon Redshift",
    "-- PRIMARY KEY, UNIQUE and FOREIGN KEY constraints are informational in Redshift; only NOT NULL is enforced.",
    "",
    ...warningLines("--", opts.criticalFindings),
    ...renameLines("--", names),
    ...body,
  ].join("\n");
}

// ---------------- S3 data lake: Amazon Athena and Amazon EMR (Glue catalog) ----------------

/** Bucket used for tables without a `location` option; the script header says to replace it. */
export const S3_PLACEHOLDER = "s3://your-data-lake-bucket";
export const S3_TABLE_FORMATS = ["iceberg", "parquet", "orc"] as const;
export type S3TableFormat = (typeof S3_TABLE_FORMATS)[number];
export const S3_COMPRESSIONS = ["snappy", "zstd", "gzip"] as const;

type S3Partition = { column: string; transform: null | { fn: "year" | "month" | "day" | "hour" | "bucket" | "truncate"; n?: number } };
export type S3Options = {
  format: S3TableFormat;
  partitions: S3Partition[];
  /** S3 URI of the table, ending in "/". */
  location: string;
  locationIsDefault: boolean;
  compression: (typeof S3_COMPRESSIONS)[number] | null;
  /** Why options were ignored, for comments and lint. */
  notes: string[];
};

/** Split on commas that are not inside parentheses. */
function topLevelSplit(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** Read the S3 lake table options (tableFormat, partitionBy, location, compression) against the table's columns. */
export function s3Options(e: { name: string; schemaName?: string | null; options?: Record<string, string> | null }, columns: string[]): S3Options {
  const o = e.options ?? {};
  const get = (...keys: string[]) => {
    for (const k of keys) for (const [key, v] of Object.entries(o)) if (key.toLowerCase() === k.toLowerCase() && v?.trim()) return v.trim();
    return "";
  };
  const notes: string[] = [];
  const byLower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  const col = (x: string) => byLower.get(x.trim().replace(/^[`"](.*)[`"]$/, "$1").toLowerCase()) ?? null;

  let format: S3TableFormat = "iceberg";
  const f = get("tableFormat", "format", "storage").toLowerCase();
  if (f) {
    if ((S3_TABLE_FORMATS as readonly string[]).includes(f)) format = f as S3TableFormat;
    else notes.push(`tableFormat ${f} is not iceberg, parquet or orc; using iceberg`);
  }

  const partitions: S3Partition[] = [];
  const part = get("partitionBy").replace(/^(range|list|hash)\s*\(([\s\S]*)\)\s*$/i, "$2");
  for (const item of topLevelSplit(part)) {
    const tm = item.match(/^(years?|months?|days?|hours?|date|bucket|truncate)\s*\(\s*(?:(\d+)\s*,\s*)?([^,()]+?)\s*(?:,\s*(\d+)\s*)?\)$/i);
    if (tm) {
      const fn0 = tm[1]!.toLowerCase().replace(/s$/, "");
      const fn = (fn0 === "date" ? "day" : fn0) as NonNullable<S3Partition["transform"]>["fn"];
      const c = col(tm[3]!);
      const n = Number(tm[2] ?? tm[4] ?? NaN);
      if (!c) notes.push(`partitionBy column ${tm[3]} is not a column of the table`);
      else if ((fn === "bucket" || fn === "truncate") && !(n > 0)) notes.push(`partitionBy ${item} needs a number, e.g. ${fn}(16, ${c})`);
      else if (format !== "iceberg") notes.push(`partitionBy ${item} is an Iceberg transform; ${format} tables partition by plain columns, so it is left out`);
      else partitions.push({ column: c, transform: { fn, ...(fn === "bucket" || fn === "truncate" ? { n } : {}) } });
      continue;
    }
    const c = /^[`"]?[A-Za-z_][A-Za-z0-9_$]*[`"]?$/.test(item) ? col(item) : null;
    if (c) partitions.push({ column: c, transform: null });
    else notes.push(`partitionBy ${item} is not a column of the table`);
  }
  if (format !== "iceberg" && partitions.length && partitions.length === columns.length) {
    notes.push("a Parquet/ORC table needs at least one column that is not a partition column; partitioning left out");
    partitions.length = 0;
  }

  const def = `${S3_PLACEHOLDER}/${(e.schemaName || "default").toLowerCase()}/${e.name.toLowerCase()}/`;
  let location = def;
  const loc = get("location", "s3Location", "path");
  if (loc) {
    if (/^s3a?:\/\/[^/\s]+(\/\S*)?$/i.test(loc)) location = loc.replace(/^s3a:/i, "s3:").replace(/\/?$/, "/");
    else notes.push(`location ${loc} is not an s3:// URI; using ${def}`);
  }

  let compression: S3Options["compression"] = null;
  const comp = get("compression", "codec").toLowerCase();
  if (comp) {
    if ((S3_COMPRESSIONS as readonly string[]).includes(comp)) compression = comp as S3Options["compression"];
    else notes.push(`compression ${comp} is not snappy, zstd or gzip`);
  }
  return { format, partitions, location, locationIsDefault: location === def, compression, notes };
}

/** Words Athena DDL reserves (quoted with backticks when used as names). */
const ATHENA_DDL_RESERVED = new Set([
  "all", "alter", "and", "array", "as", "authorization", "between", "bigint", "binary", "boolean", "both", "by", "case", "cashe",
  "cast", "char", "column", "conf", "constraint", "commit", "create", "cross", "cube", "current", "current_date",
  "current_timestamp", "cursor", "database", "date", "dayofweek", "decimal", "delete", "describe", "distinct", "div",
  "double", "drop", "else", "end", "exchange", "exists", "extended", "external", "extract", "false", "fetch", "float",
  "floor", "following", "for", "foreign", "from", "full", "function", "grant", "group", "grouping", "having", "if", "import",
  "in", "inner", "insert", "int", "integer", "intersect", "interval", "into", "is", "join", "lateral", "left", "less",
  "like", "local", "macro", "map", "more", "none", "not", "null", "numeric", "of", "on", "only", "or", "order", "out",
  "outer", "over", "partialscan", "partition", "percent", "preceding", "precision", "preserve", "primary", "procedure",
  "range", "reads", "reduce", "regexp", "references", "revoke", "right", "rlike", "rollback", "rollup", "row", "rows",
  "select", "set", "smallint", "start", "table", "tablesample", "then", "time", "timestamp", "to", "transform", "trigger",
  "true", "truncate", "unbounded", "union", "uniquejoin", "update", "user", "using", "utc_tmestamp", "values", "varchar",
  "views", "when", "where", "window", "with",
]);

export function isAthenaReserved(name: string) {
  return ATHENA_DDL_RESERVED.has(name.toLowerCase());
}

/** Glue catalog names are at most 255 characters. */
export const GLUE_NAME_CHARS = 255;

function athenaIdent(name: string) {
  return /^[a-z][a-z0-9_]*$/.test(name) && !ATHENA_DDL_RESERVED.has(name) ? name : `\`${name.replace(/`/g, "``")}\``;
}

/** Translate a type to Athena DDL. Iceberg has no SMALLINT, TINYINT, CHAR or VARCHAR; Hive-style tables do. */
export function toAthenaType(t: string, iceberg: boolean): string {
  const s = t.trim().toLowerCase().replace(/\s+/g, " ");
  const arr = s.match(/^(.*?)\s*\[\s*\d*\s*\]$/) ?? s.match(/^array\s*<(.*)>$/);
  if (arr) return `ARRAY<${toAthenaType(arr[1]!, iceberg)}>`;
  if (/^(map|struct)\s*</.test(s)) return t.trim().toUpperCase();
  const dec = s.match(/^(?:numeric|decimal|number)\s*\((\d+)\s*(?:,\s*(\d+))?\)/);
  if (dec) return `DECIMAL(${Math.min(38, Number(dec[1]))},${dec[2] ?? 0})`;
  if (/^(numeric|decimal|number|money|smallmoney|currency)\b/.test(s)) return "DECIMAL(19,4)";
  if (/^(bigint|bigserial|int8|long|biginteger)\b/.test(s)) return "BIGINT";
  if (/^(tinyint|byte)\b/.test(s)) return iceberg ? "INT" : "TINYINT";
  if (/^(smallint|int2|smallinteger)\b/.test(s)) return iceberg ? "INT" : "SMALLINT";
  if (/^(int|integer|int4|serial)\b/.test(s)) return "INT";
  if (/^(double|float8|float\b|float$)/.test(s)) return "DOUBLE";
  if (/^(real|float4)\b/.test(s)) return "FLOAT";
  if (/^(bool|boolean|bit$)/.test(s)) return "BOOLEAN";
  if (/^date$/.test(s)) return "DATE";
  if (/^(timestamp|timestamptz|datetime|datetime2|smalldatetime|datetimeoffset|timestamp_ntz)\b/.test(s)) return "TIMESTAMP";
  if (/^(bytea|binary|varbinary|varbyte|blob|image)\b/.test(s)) return "BINARY";
  if (!iceberg) {
    const vc = s.match(/^(?:n?varchar|character varying|varchar2)\s*\((\d+)\)/);
    if (vc) return `VARCHAR(${Math.min(65535, Number(vc[1]))})`;
    const ch = s.match(/^(?:n?char|character)\s*\((\d+)\)/);
    if (ch) return `CHAR(${Math.min(255, Number(ch[1]))})`;
  }
  return "STRING";
}

/** Translate a type to Spark SQL on EMR (arrays become ARRAY<...>; everything else as for Spark). */
export function toEmrType(t: string): string {
  const s = t.trim().toLowerCase();
  const arr = s.match(/^(.*?)\s*\[\s*\d*\s*\]$/) ?? s.match(/^array\s*<(.*)>$/);
  if (arr) return `ARRAY<${toEmrType(arr[1]!)}>`;
  if (/^(map|struct)\s*</.test(s)) return t.trim().toUpperCase();
  if (/^(super|variant|document)\b/.test(s)) return "STRING";
  if (/^(varbyte)\b/.test(s)) return "BINARY";
  if (/^(long|biginteger)\b/.test(s)) return "BIGINT";
  if (/^byte\b/.test(s)) return "TINYINT";
  if (/^(timestamp_ntz)\b/.test(s)) return "TIMESTAMP_NTZ";
  const mapped = toSparkType(t);
  if (/^DECIMAL\((\d+),/.test(mapped) && Number(mapped.match(/^DECIMAL\((\d+)/)![1]) > 38) return mapped.replace(/^DECIMAL\(\d+/, "DECIMAL(38");
  return /^[A-Z0-9_(), <>]+$/.test(mapped) && /^(STRING|INT|BIGINT|SMALLINT|TINYINT|DECIMAL|DOUBLE|FLOAT|BOOLEAN|DATE|TIMESTAMP|BINARY)/.test(mapped) ? mapped : "STRING";
}

const ONE_LINE = (x: string) => x.replace(/\s+/g, " ").trim();

/** Comment lines on what the lake does not enforce: keys, foreign keys, checks and indexes. */
function lakeKeyNotes(g: Graph, e: EntityRow): string[] {
  const { ents, attrs } = byId(g);
  const cols = attrsOf(g, e);
  const out: string[] = [];
  const pk = cols.filter((a) => a.isPrimaryKey);
  if (pk.length) out.push(`Primary key (not enforced): ${pk.map((a) => a.name).join(", ")}`);
  for (const u of cols.filter((a) => a.isUnique && !a.isPrimaryKey)) out.push(`Unique (not enforced): ${u.name}`);
  for (const k of consOf(g, e, "ak")) out.push(`Alternate key ${k.name} (not enforced): ${colNames(g, k).join(", ")}`);
  for (const r of g.relationships.filter((x) => x.childEntityId === e.id)) {
    const p = ents.get(r.parentEntityId);
    const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.childAttributeId) && attrs.has(x.parentAttributeId));
    if (!p || !pairs.length) continue;
    out.push(`FK (not enforced): (${pairs.map((x) => attrs.get(x.childAttributeId)!.name).join(", ")}) -> ${p.schemaName ? `${p.schemaName}.` : ""}${p.name}(${pairs.map((x) => attrs.get(x.parentAttributeId)!.name).join(", ")})`);
  }
  for (const a of cols) {
    const ck = columnCheck(a, (n) => n);
    if (ck) out.push(`Check on ${a.name} (enforce in the pipeline): ${ck}`);
  }
  for (const k of consOf(g, e, "check")) if (k.expression) out.push(`Check ${k.name} (enforce in the pipeline): ${k.expression}`);
  for (const k of consOf(g, e, "ie")) out.push(`Index ${k.name} (${colNames(g, k).join(", ")}): no indexes on S3 tables; partition, sort or bucket on these columns instead.`);
  if (e.options?.["scdType"]) out.push(`SCD type ${e.options["scdType"]}`);
  return out.map(ONE_LINE);
}

function lakeDatabases(g: Graph, ident: (s: string) => string): string[] {
  const dbs = [...new Set(g.entities.map((e) => e.schemaName).filter((s): s is string => !!s && s.toLowerCase() !== "default"))];
  return dbs.length ? [...dbs.map((d) => `CREATE DATABASE IF NOT EXISTS ${ident(d)};`), ""] : [];
}

function lakeHeader(title: string, platform: string, opts: GenerateOptions, extra: string[]): string[] {
  return [
    `-- ${ONE_LINE(title)}`,
    `-- Generated by Data Architect Studio for ${platform}`,
    ...extra,
    `-- Tables without a location option are placed under ${S3_PLACEHOLDER}/<database>/<table>/; replace the bucket with yours.`,
    "-- Keys, foreign keys and checks are not enforced on S3 tables; they are listed as comments above each table.",
    "",
    ...warningLines("--", opts.criticalFindings),
  ];
}

function athenaTransform(p: S3Partition): string {
  const c = athenaIdent(p.column);
  if (!p.transform) return c;
  return p.transform.n != null ? `${p.transform.fn}(${p.transform.n}, ${c})` : `${p.transform.fn}(${c})`;
}

function athenaDdl(g: Graph, title: string, opts: GenerateOptions): string {
  const q = (e: EntityRow) => (e.schemaName ? `${athenaIdent(e.schemaName)}.${athenaIdent(e.name)}` : athenaIdent(e.name));
  const body: string[] = [...lakeDatabases(g, athenaIdent)];
  for (const e of sortedEntities(g)) {
    const cols = attrsOf(g, e);
    const so = s3Options(e, cols.map((a) => a.name));
    const iceberg = so.format === "iceberg";
    const partCols = new Set(iceberg ? [] : so.partitions.map((p) => p.column));
    const colLine = (a: AttributeRow) => `    ${athenaIdent(a.name)} ${toAthenaType(a.dataType, iceberg)}${a.definition ? ` COMMENT ${sparkString(a.definition)}` : ""}`;
    const lines = cols.filter((a) => !partCols.has(a.name)).map(colLine);
    const head = [...so.notes.map((n) => `note: ${n}`), ...lakeKeyNotes(g, e)].map((n) => `-- ${e.name}: ${ONE_LINE(n)}`);
    if (iceberg && e.definition) head.unshift(`-- ${e.name}: ${ONE_LINE(e.definition)}`);
    let stmt: string;
    if (iceberg) {
      stmt = `CREATE TABLE IF NOT EXISTS ${q(e)} (\n${lines.join(",\n")}\n)`;
      if (so.partitions.length) stmt += `\nPARTITIONED BY (${so.partitions.map(athenaTransform).join(", ")})`;
      stmt += `\nLOCATION ${sqlString(so.location)}`;
      const props = [`'table_type' = 'ICEBERG'`, `'format' = 'parquet'`];
      if (so.compression) props.push(`'write_compression' = '${so.compression}'`);
      stmt += `\nTBLPROPERTIES (${props.join(", ")})`;
    } else {
      stmt = `CREATE EXTERNAL TABLE IF NOT EXISTS ${q(e)} (\n${lines.join(",\n")}\n)`;
      if (e.definition) stmt += `\nCOMMENT ${sparkString(e.definition)}`;
      if (so.partitions.length) {
        const pc = so.partitions.map((p) => cols.find((a) => a.name === p.column)!);
        stmt += `\nPARTITIONED BY (\n${pc.map(colLine).join(",\n")}\n)`;
      }
      stmt += `\nSTORED AS ${so.format.toUpperCase()}\nLOCATION ${sqlString(so.location)}`;
      if (so.compression) {
        const v = so.format === "orc" && so.compression === "gzip" ? "ZLIB" : so.compression.toUpperCase();
        stmt += `\nTBLPROPERTIES ('${so.format === "orc" ? "orc.compress" : "parquet.compression"}' = '${v}')`;
      }
    }
    body.push(...head, stmt + ";");
    if (!iceberg && so.partitions.length) body.push(`-- Register partitions after loading data: MSCK REPAIR TABLE ${q(e)}; (or ALTER TABLE ADD PARTITION, or partition projection)`);
    body.push("");
  }
  return [
    ...lakeHeader(title, "Amazon Athena (AWS Glue Data Catalog)", opts, [
      "-- Athena runs one statement per query: run the statements one at a time (or with the AWS CLI / SDK).",
      "-- Iceberg tables are created with CREATE TABLE ... 'table_type' = 'ICEBERG'; Parquet and ORC tables with CREATE EXTERNAL TABLE.",
    ]),
    ...body,
  ].join("\n");
}

function sparkTransform(p: S3Partition): string {
  const c = sparkIdent(p.column);
  if (!p.transform) return c;
  if (p.transform.n != null) return `${p.transform.fn}(${p.transform.n}, ${c})`;
  return `${p.transform.fn}s(${c})`;
}

type LakeTable = { name: string; notes: string[]; statements: string[] };

/** EMR Spark SQL, one entry per table (the PySpark script runs exactly these statements). */
function emrTables(g: Graph): LakeTable[] {
  return sortedEntities(g).map((e) => {
    const name = e.schemaName ? `${sparkIdent(e.schemaName)}.${sparkIdent(e.name)}` : sparkIdent(e.name);
    const cols = attrsOf(g, e);
    const so = s3Options(e, cols.map((a) => a.name));
    const iceberg = so.format === "iceberg";
    const lines = cols.map((a) => {
      let l = `    ${sparkIdent(a.name)} ${toEmrType(a.dataType)}`;
      if (!a.nullable && iceberg) l += " NOT NULL";
      if (a.definition) l += ` COMMENT ${sparkString(a.definition)}`;
      return l;
    });
    let s = `CREATE TABLE IF NOT EXISTS ${name} (\n${lines.join(",\n")}\n)\nUSING ${so.format}`;
    if (!iceberg && so.compression) s += `\nOPTIONS ('compression' = '${so.format === "orc" && so.compression === "gzip" ? "zlib" : so.compression}')`;
    if (so.partitions.length) s += `\nPARTITIONED BY (${so.partitions.map(sparkTransform).join(", ")})`;
    if (e.definition) s += `\nCOMMENT ${sparkString(e.definition)}`;
    s += `\nLOCATION ${sparkString(so.location)}`;
    const props: string[] = [];
    if (iceberg) props.push(`'format-version' = '2'`);
    if (iceberg && so.compression) props.push(`'write.parquet.compression-codec' = '${so.compression}'`);
    if (e.options?.["scdType"]) props.push(`'scd_type' = ${sparkString(e.options["scdType"])}`);
    const pk = cols.filter((a) => a.isPrimaryKey);
    if (pk.length) props.push(`'primary_key' = ${sparkString(pk.map((a) => a.name).join(","))}`);
    if (props.length) s += `\nTBLPROPERTIES (${props.join(", ")})`;
    const notes = [...so.notes.map((n) => `note: ${n}`), ...(!iceberg && cols.some((a) => !a.nullable) ? ["NOT NULL is not kept by Parquet/ORC tables; check it in the load"] : []), ...lakeKeyNotes(g, e)].map(ONE_LINE);
    return { name, notes, statements: [s] };
  });
}

const EMR_CONFIG = [
  ["spark.sql.extensions", "org.apache.iceberg.spark.extensions.IcebergSparkSessionExtensions"],
  ["spark.sql.catalog.spark_catalog", "org.apache.iceberg.spark.SparkSessionCatalog"],
  ["spark.sql.catalog.spark_catalog.catalog-impl", "org.apache.iceberg.aws.glue.GlueCatalog"],
  ["spark.sql.catalog.spark_catalog.io-impl", "org.apache.iceberg.aws.s3.S3FileIO"],
  ["spark.sql.catalog.spark_catalog.warehouse", `${S3_PLACEHOLDER}/warehouse/`],
  ["spark.hadoop.hive.metastore.client.factory.class", "com.amazonaws.glue.catalog.metastore.AWSGlueDataCatalogHiveClientFactory"],
] as const;

function emrSparkSql(g: Graph, title: string, opts: GenerateOptions): string {
  return [
    ...lakeHeader(title, "Amazon EMR (Spark SQL, AWS Glue Data Catalog)", opts, [
      "-- Run with Iceberg enabled and the Glue Data Catalog as metastore (EMR classification iceberg-defaults: iceberg.enabled=true), e.g.:",
      ...EMR_CONFIG.map(([k, v]) => `--   --conf ${k}=${v}`),
    ]),
    ...lakeDatabases(g, sparkIdent),
    ...emrTables(g).map((t) => [...t.notes.map((n) => `-- ${n}`), ...t.statements.map((x) => `${x};`)].join("\n") + "\n"),
  ].join("\n");
}

function emrPyspark(g: Graph, title: string, opts: GenerateOptions): string {
  const dbs = lakeDatabases(g, sparkIdent).filter(Boolean).map((x) => x.replace(/;$/, ""));
  const lines = [
    `# ${ONE_LINE(title)}`,
    "# Generated by Data Architect Studio - Amazon EMR PySpark script",
    "# Submit on an EMR cluster with Iceberg enabled: spark-submit create_tables.py",
    `# Tables without a location option are placed under ${S3_PLACEHOLDER}/<database>/<table>/; set S3_BUCKET to yours.`,
    "# Keys, foreign keys and checks are not enforced on S3 tables; they are listed as comments.",
    "",
    ...warningLines("#", opts.criticalFindings),
    "from pyspark.sql import SparkSession",
    "",
    `S3_BUCKET = ${JSON.stringify(S3_PLACEHOLDER)}`,
    "",
    "spark = (",
    `    SparkSession.builder.appName(${JSON.stringify(ONE_LINE(title).slice(0, 100) || "create tables")})`,
    ...EMR_CONFIG.map(([k, v]) => `    .config(${JSON.stringify(k)}, ${v.startsWith(S3_PLACEHOLDER) ? `S3_BUCKET + ${JSON.stringify(v.slice(S3_PLACEHOLDER.length))}` : JSON.stringify(v)})`),
    "    .enableHiveSupport()",
    "    .getOrCreate()",
    ")",
    "",
    "ddl_statements = [",
  ];
  for (const d of dbs) lines.push(`    (${JSON.stringify(d.replace(/^CREATE DATABASE IF NOT EXISTS /, ""))}, ${pyTripleQuoted(d)}),`);
  for (const t of emrTables(g)) {
    for (const n of t.notes) lines.push(`    # ${n}`);
    for (const stmt of t.statements) lines.push(`    (${JSON.stringify(t.name)}, ${pyTripleQuoted(stmt)}),`);
  }
  lines.push(
    "]",
    "",
    "for name, ddl in ddl_statements:",
    '    print(f"Creating {name}")',
    `    spark.sql(ddl.replace(${JSON.stringify(S3_PLACEHOLDER)}, S3_BUCKET))`,
    "",
    'spark.sql("SHOW DATABASES").show(truncate=False)',
  );
  return lines.join("\n");
}

/** The statements the EMR PySpark script runs, in order (databases first). Used by tests. */
export function emrStatementsFor(g: Graph): string[] {
  const dbs = lakeDatabases(g, sparkIdent).filter(Boolean).map((x) => x.replace(/;$/, ""));
  return [...dbs, ...emrTables(g).flatMap((t) => t.statements)];
}

// ---------------- Generic ----------------

function genericDdl(g: Graph, title: string, opts: GenerateOptions): string {
  const { ents, attrs } = byId(g);
  // Logical names may hold spaces or mixed punctuation; quote anything that is not a plain identifier.
  const q = (n: string) => (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(n) ? n : `"${n.replace(/"/g, '""')}"`);
  const lit = (t: string) => `'${t.replace(/'/g, "''")}'`;
  const out = [`-- ${title}`, "-- Logical model rendered as ANSI SQL (types are logical, not target-specific)", "", ...warningLines("--", opts.criticalFindings)];
  for (const e of sortedEntities(g)) {
    const cols = attrsOf(g, e);
    const lines = cols.map((a) => `    ${q(a.name)} ${a.dataType}${a.nullable ? "" : " NOT NULL"}`);
    const pk = cols.filter((a) => a.isPrimaryKey);
    if (pk.length) lines.push(`    PRIMARY KEY (${pk.map((a) => q(a.name)).join(", ")})`);
    for (const k of consOf(g, e, "ak")) lines.push(`    CONSTRAINT ${q(k.name)} UNIQUE (${colNames(g, k).map(q).join(", ")})`);
    for (const a of cols) {
      const ck = columnCheck(a, q);
      if (ck) lines.push(`    CHECK (${ck})`);
    }
    for (const k of consOf(g, e, "check")) if (k.expression) lines.push(`    CONSTRAINT ${q(k.name)} CHECK (${k.expression})`);
    out.push(`CREATE TABLE ${q(e.name)} (\n${lines.join(",\n")}\n);`);
    for (const k of consOf(g, e, "ie")) out.push(`CREATE INDEX ${q(k.name)} ON ${q(e.name)} (${colNames(g, k).map(q).join(", ")});`);
    if (e.definition) out.push(`COMMENT ON TABLE ${q(e.name)} IS ${lit(e.definition)};`);
    for (const a of cols) if (a.definition) out.push(`COMMENT ON COLUMN ${q(e.name)}.${q(a.name)} IS ${lit(a.definition)};`);
    out.push("");
  }
  for (const r of g.relationships) {
    const p = ents.get(r.parentEntityId);
    const c = ents.get(r.childEntityId);
    const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.parentAttributeId) && attrs.has(x.childAttributeId));
    if (!p || !c || !pairs.length) continue;
    out.push(
      `ALTER TABLE ${q(c.name)} ADD FOREIGN KEY (${pairs.map((x) => q(attrs.get(x.childAttributeId)!.name)).join(", ")}) REFERENCES ${q(p.name)} (${pairs.map((x) => q(attrs.get(x.parentAttributeId)!.name)).join(", ")});`,
    );
  }
  return out.join("\n");
}

/** Only the given tables, their columns and keys, and the relationships between them (links to other tables are left out). */
export function subsetGraph(g: Graph, entityIds: Set<number>): Graph {
  const entities = g.entities.filter((e) => entityIds.has(e.id));
  const ids = new Set(entities.map((e) => e.id));
  const attributes = g.attributes.filter((a) => ids.has(a.entityId));
  return {
    entities,
    attributes,
    relationships: g.relationships.filter((r) => ids.has(r.parentEntityId) && ids.has(r.childEntityId)),
    constraints: g.constraints?.filter((c) => ids.has(c.entityId)),
  };
}

/** A download name from its parts (model, diagram, subset, format), e.g. "sales-orders-postgres-ddl.sql". */
export function exportFileName(parts: (string | null | undefined)[], ext: string): string {
  const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const seen: string[] = [];
  for (const p of parts) {
    const s = p ? slug(p) : "";
    if (s && !seen.includes(s)) seen.push(s);
  }
  return `${seen.join("-") || "model"}.${ext}`;
}

export function generate(format: string, g: Graph, title: string, opts: GenerateOptions = {}): { content: string; ext: string } {
  const nosql = nosqlStyleOfFormat(format);
  if (nosql) return { content: nosqlOutput(nosql, g, title, opts.criticalFindings ?? []), ext: "json" };
  switch (format) {
    case "postgres-ddl":
      return { content: postgresDdl(g, title, opts), ext: "sql" };
    case "fabric-lakehouse-sparksql":
      return { content: sparkSqlDdl(g, title, opts), ext: "sql" };
    case "fabric-lakehouse-pyspark":
      return { content: pysparkNotebook(g, title, opts), ext: "py" };
    case "fabric-warehouse-tsql":
      return { content: warehouseDdl(g, title, opts), ext: "sql" };
    case "redshift-ddl":
      return { content: redshiftDdl(g, title, opts), ext: "sql" };
    case "athena-ddl":
      return { content: athenaDdl(g, title, opts), ext: "sql" };
    case "emr-sparksql":
      return { content: emrSparkSql(g, title, opts), ext: "sql" };
    case "emr-pyspark":
      return { content: emrPyspark(g, title, opts), ext: "py" };
    default:
      return { content: genericDdl(g, title, opts), ext: "sql" };
  }
}
