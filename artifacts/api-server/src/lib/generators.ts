import type { EntityRow, AttributeRow, RelationshipRow, ConstraintRow } from "@workspace/db";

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

export function generate(format: string, g: Graph, title: string, opts: GenerateOptions = {}): { content: string; ext: string } {
  switch (format) {
    case "postgres-ddl":
      return { content: postgresDdl(g, title, opts), ext: "sql" };
    case "fabric-lakehouse-sparksql":
      return { content: sparkSqlDdl(g, title, opts), ext: "sql" };
    case "fabric-lakehouse-pyspark":
      return { content: pysparkNotebook(g, title, opts), ext: "py" };
    case "fabric-warehouse-tsql":
      return { content: warehouseDdl(g, title, opts), ext: "sql" };
    default:
      return { content: genericDdl(g, title, opts), ext: "sql" };
  }
}
