import type { EntityRow, AttributeRow, RelationshipRow, ConstraintRow } from "@workspace/db";

type Graph = { entities: EntityRow[]; attributes: AttributeRow[]; relationships: RelationshipRow[]; constraints?: ConstraintRow[] };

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
function columnCheck(a: AttributeRow, ident: (s: string) => string): string | null {
  const parts: string[] = [];
  if (a.allowedValues?.length) parts.push(`${ident(a.name)} IN (${a.allowedValues.map(sqlString).join(", ")})`);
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

function postgresDdl(g: Graph, title: string): string {
  const { ents, attrs } = byId(g);
  const out: string[] = [`-- ${title}`, `-- Generated by Data Architect Studio for PostgreSQL`, ""];
  const q = (e: EntityRow) => (e.schemaName ? `${pgIdent(e.schemaName)}.${pgIdent(e.name)}` : pgIdent(e.name));
  const schemas = [...new Set(g.entities.map((e) => e.schemaName).filter((s): s is string => !!s && s !== "public"))];
  for (const s of schemas) out.push(`CREATE SCHEMA IF NOT EXISTS ${pgIdent(s)};`);
  if (schemas.length) out.push("");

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
    if (pk.length) lines.push(`    CONSTRAINT ${pgIdent(`pk_${e.name}`)} PRIMARY KEY (${pk.map((a) => pgIdent(a.name)).join(", ")})`);
    for (const u of cols.filter((a) => a.isUnique && !a.isPrimaryKey)) {
      lines.push(`    CONSTRAINT ${pgIdent(`uq_${e.name}_${u.name}`)} UNIQUE (${pgIdent(u.name)})`);
    }
    for (const k of consOf(g, e, "ak")) {
      const cn = colNames(g, k);
      if (cn.length) lines.push(`    CONSTRAINT ${pgIdent(k.name)} UNIQUE (${cn.map(pgIdent).join(", ")})`);
    }
    for (const a of cols) {
      const ck = columnCheck(a, pgIdent);
      if (ck) lines.push(`    CONSTRAINT ${pgIdent(`ck_${e.name}_${a.name}`.slice(0, 63))} CHECK (${ck})`);
    }
    for (const k of consOf(g, e, "check")) {
      if (k.expression) lines.push(`    CONSTRAINT ${pgIdent(k.name)} CHECK (${k.expression})`);
    }
    let stmt = `CREATE TABLE ${q(e)} (\n${lines.join(",\n")}\n)`;
    const part = e.options?.["partitionBy"];
    if (part) stmt += `\nPARTITION BY ${/^(range|list|hash)\s*\(/i.test(part) ? part : `RANGE (${part})`}`;
    out.push(stmt + ";");
    if (e.definition) out.push(`COMMENT ON TABLE ${q(e)} IS ${sqlString(e.definition)};`);
    for (const a of cols) {
      if (a.definition) out.push(`COMMENT ON COLUMN ${q(e)}.${pgIdent(a.name)} IS ${sqlString(a.definition)};`);
    }
    out.push("");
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
      userIdx.push(`CREATE INDEX ${pgIdent(k.name)} ON ${q(e)} (${cn.map(pgIdent).join(", ")});`);
    }
    // Leading columns of AKs are already indexed by their unique index.
    for (const k of consOf(g, e, "ak")) indexed.add(`${e.id}:${(k.attributeIds ?? []).join(",")}`);
  }
  for (const r of g.relationships) {
    const p = ents.get(r.parentEntityId);
    const c = ents.get(r.childEntityId);
    const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.parentAttributeId) && attrs.has(x.childAttributeId));
    if (!p || !c || !pairs.length) continue;
    const cc = pairs.map((x) => pgIdent(attrs.get(x.childAttributeId)!.name)).join(", ");
    const pc = pairs.map((x) => pgIdent(attrs.get(x.parentAttributeId)!.name)).join(", ");
    fks.push(
      `ALTER TABLE ${q(c)}\n    ADD CONSTRAINT ${pgIdent(`fk_${c.name}_${p.name}`.slice(0, 63))} FOREIGN KEY (${cc}) REFERENCES ${q(p)} (${pc});`,
    );
    const childPk = attrsOf(g, c).filter((a) => a.isPrimaryKey);
    const leadsPk = childPk.length > 0 && childPk[0]!.id === pairs[0]!.childAttributeId;
    const alreadyIndexed = [...indexed].some((key) => {
      const [eid, ids] = key.split(":");
      return Number(eid) === c.id && ids!.split(",")[0] === String(pairs[0]!.childAttributeId);
    });
    if (!leadsPk && !alreadyIndexed) {
      const colNames = pairs.map((x) => attrs.get(x.childAttributeId)!.name);
      idx.push(`CREATE INDEX ${pgIdent(`ix_${c.name}_${colNames.join("_")}`.slice(0, 63))} ON ${q(c)} (${cc});`);
    }
  }
  if (fks.length) out.push("-- Foreign keys", ...fks, "");
  if (userIdx.length) out.push("-- Indexes (inversion entries)", ...userIdx, "");
  if (idx.length) out.push("-- Indexes on foreign key columns", ...idx, "");
  return out.join("\n");
}

// ---------------- Fabric Lakehouse (Spark SQL) ----------------

function sparkStatements(g: Graph): { name: string; sql: string }[] {
  const { ents, attrs } = byId(g);
  return sortedEntities(g).map((e) => {
    const name = e.schemaName ? `${sparkIdent(e.schemaName)}.${sparkIdent(e.name)}` : sparkIdent(e.name);
    const cols = attrsOf(g, e).map((a) => {
      let l = `    ${sparkIdent(a.name)} ${toSparkType(a.dataType)}`;
      if (!a.nullable) l += " NOT NULL";
      if (a.definition) l += ` COMMENT ${sqlString(a.definition)}`;
      return l;
    });
    let s = `CREATE TABLE IF NOT EXISTS ${name} (\n${cols.join(",\n")}\n)\nUSING DELTA`;
    const part = e.options?.["partitionBy"];
    if (part) s += `\nPARTITIONED BY (${part.replace(/^range\s*\(|\)$/gi, "")})`;
    if (e.definition) s += `\nCOMMENT ${sqlString(e.definition)}`;
    const props: string[] = [];
    if (e.options?.["scdType"]) props.push(`'scd_type' = ${sqlString(e.options["scdType"])}`);
    const pk = attrsOf(g, e).filter((a) => a.isPrimaryKey);
    if (pk.length) props.push(`'primary_key' = ${sqlString(pk.map((a) => a.name).join(","))}`);
    const aks = consOf(g, e, "ak").map((k) => `${k.name}(${colNames(g, k).join(",")})`);
    if (aks.length) props.push(`'alternate_keys' = ${sqlString(aks.join(";"))}`);
    if (props.length) s += `\nTBLPROPERTIES (${props.join(", ")})`;
    s += ";";
    const checks: string[] = [];
    for (const a of attrsOf(g, e)) {
      const ck = columnCheck(a, sparkIdent);
      if (ck) checks.push(`ALTER TABLE ${name} ADD CONSTRAINT ${sparkIdent(`ck_${e.name}_${a.name}`)} CHECK (${ck});`);
    }
    for (const k of consOf(g, e, "check")) {
      if (k.expression) checks.push(`ALTER TABLE ${name} ADD CONSTRAINT ${sparkIdent(k.name)} CHECK (${k.expression});`);
    }
    const ies = consOf(g, e, "ie").map((k) => `-- Index ${k.name} (${colNames(g, k).join(", ")}): Delta has no secondary indexes; consider Z-ORDER / liquid clustering on these columns.`);
    if (checks.length || ies.length) s += "\n" + [...checks, ...ies].join("\n");
    const fkNotes = g.relationships
      .filter((r) => r.childEntityId === e.id)
      .map((r) => {
        const p = ents.get(r.parentEntityId);
        const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.childAttributeId) && attrs.has(x.parentAttributeId));
        if (!p || !pairs.length) return null;
        return `-- FK (not enforced): (${pairs.map((x) => attrs.get(x.childAttributeId)!.name).join(", ")}) -> ${p.name}(${pairs.map((x) => attrs.get(x.parentAttributeId)!.name).join(", ")})`;
      })
      .filter(Boolean);
    return { name, sql: (fkNotes.length ? fkNotes.join("\n") + "\n" : "") + s };
  });
}

function sparkSqlDdl(g: Graph, title: string): string {
  return [
    `-- ${title}`,
    "-- Generated by Data Architect Studio for Microsoft Fabric Lakehouse (Delta)",
    "-- Key constraints are not enforced in Delta; they are recorded as table properties/comments.",
    "",
    ...sparkStatements(g).map((s) => s.sql + "\n"),
  ].join("\n");
}

function pysparkNotebook(g: Graph, title: string): string {
  const stmts = sparkStatements(g);
  const lines = [
    `# ${title}`,
    "# Generated by Data Architect Studio - Microsoft Fabric Lakehouse notebook",
    "# Attach this notebook to the target Lakehouse and run all cells.",
    "",
    "ddl_statements = [",
  ];
  for (const s of stmts) {
    // One spark.sql() call per statement; comment lines are dropped.
    const parts = s.sql
      .split(/;\s*(?:\n|$)/)
      .map((p) => p.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").trim())
      .filter(Boolean);
    for (const p of parts) {
      lines.push(`    ("${s.name}", """`);
      lines.push(p);
      lines.push('"""),');
    }
  }
  lines.push("]", "", "for table_name, ddl in ddl_statements:", "    print(f\"Creating {table_name}\")", "    spark.sql(ddl)", "");
  lines.push('spark.sql("SHOW TABLES").show(truncate=False)');
  return lines.join("\n");
}

// ---------------- Fabric Warehouse (T-SQL) ----------------

function warehouseDdl(g: Graph, title: string): string {
  const { ents, attrs } = byId(g);
  const q = (e: EntityRow) => `${tsqlIdent(e.schemaName || "dbo")}.${tsqlIdent(e.name)}`;
  const out = [
    `-- ${title}`,
    "-- Generated by Data Architect Studio for Microsoft Fabric Warehouse (T-SQL)",
    "-- Fabric Warehouse constraints must be NONCLUSTERED and NOT ENFORCED.",
    "",
  ];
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
        `ALTER TABLE ${q(e)} ADD CONSTRAINT ${tsqlIdent(`pk_${e.name}`)} PRIMARY KEY NONCLUSTERED (${pk.map((a) => tsqlIdent(a.name)).join(", ")}) NOT ENFORCED;`,
      );
    }
    for (const u of cols.filter((a) => a.isUnique && !a.isPrimaryKey)) {
      constraints.push(
        `ALTER TABLE ${q(e)} ADD CONSTRAINT ${tsqlIdent(`uq_${e.name}_${u.name}`)} UNIQUE NONCLUSTERED (${tsqlIdent(u.name)}) NOT ENFORCED;`,
      );
    }
    for (const k of consOf(g, e, "ak")) {
      const cn = colNames(g, k);
      if (cn.length)
        constraints.push(
          `ALTER TABLE ${q(e)} ADD CONSTRAINT ${tsqlIdent(k.name)} UNIQUE NONCLUSTERED (${cn.map(tsqlIdent).join(", ")}) NOT ENFORCED;`,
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
    constraints.push(
      `ALTER TABLE ${q(c)} ADD CONSTRAINT ${tsqlIdent(`fk_${c.name}_${p.name}`)} FOREIGN KEY (${pairs.map((x) => tsqlIdent(attrs.get(x.childAttributeId)!.name)).join(", ")}) REFERENCES ${q(p)} (${pairs.map((x) => tsqlIdent(attrs.get(x.parentAttributeId)!.name)).join(", ")}) NOT ENFORCED;`,
    );
  }
  if (constraints.length) out.push("-- Informational constraints", ...constraints, "");
  if (unsupported.length) out.push("-- Not supported by Fabric Warehouse (enforce in pipelines or semantic layer)", ...unsupported, "");
  return out.join("\n");
}

// ---------------- Generic ----------------

function genericDdl(g: Graph, title: string): string {
  const { ents, attrs } = byId(g);
  const out = [`-- ${title}`, "-- Logical model rendered as ANSI SQL (types are logical, not target-specific)", ""];
  for (const e of sortedEntities(g)) {
    const cols = attrsOf(g, e);
    const lines = cols.map((a) => `    ${a.name} ${a.dataType}${a.nullable ? "" : " NOT NULL"}`);
    const pk = cols.filter((a) => a.isPrimaryKey);
    if (pk.length) lines.push(`    PRIMARY KEY (${pk.map((a) => a.name).join(", ")})`);
    for (const k of consOf(g, e, "ak")) lines.push(`    CONSTRAINT ${k.name} UNIQUE (${colNames(g, k).join(", ")})`);
    for (const a of cols) {
      const ck = columnCheck(a, (x) => x);
      if (ck) lines.push(`    CHECK (${ck})`);
    }
    for (const k of consOf(g, e, "check")) if (k.expression) lines.push(`    CONSTRAINT ${k.name} CHECK (${k.expression})`);
    out.push(`CREATE TABLE ${e.name} (\n${lines.join(",\n")}\n);`);
    for (const k of consOf(g, e, "ie")) out.push(`CREATE INDEX ${k.name} ON ${e.name} (${colNames(g, k).join(", ")});`);
    out.push("");
  }
  for (const r of g.relationships) {
    const p = ents.get(r.parentEntityId);
    const c = ents.get(r.childEntityId);
    const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.parentAttributeId) && attrs.has(x.childAttributeId));
    if (!p || !c || !pairs.length) continue;
    out.push(
      `ALTER TABLE ${c.name} ADD FOREIGN KEY (${pairs.map((x) => attrs.get(x.childAttributeId)!.name).join(", ")}) REFERENCES ${p.name} (${pairs.map((x) => attrs.get(x.parentAttributeId)!.name).join(", ")});`,
    );
  }
  return out.join("\n");
}

export function generate(format: string, g: Graph, title: string): { content: string; ext: string } {
  switch (format) {
    case "postgres-ddl":
      return { content: postgresDdl(g, title), ext: "sql" };
    case "fabric-lakehouse-sparksql":
      return { content: sparkSqlDdl(g, title), ext: "sql" };
    case "fabric-lakehouse-pyspark":
      return { content: pysparkNotebook(g, title), ext: "py" };
    case "fabric-warehouse-tsql":
      return { content: warehouseDdl(g, title), ext: "sql" };
    default:
      return { content: genericDdl(g, title), ext: "sql" };
  }
}
