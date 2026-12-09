import { eq } from "drizzle-orm";
import { db, targetsTable, practicesTable, type TypeMappingRow } from "@workspace/db";
import { logger } from "./logger";

export type OutputFormatDef = { id: string; label: string; language: string };

/** Output generators are tied to a target family. New targets reuse or add a family. */
export const FAMILY_FORMATS: Record<string, OutputFormatDef[]> = {
  postgres: [{ id: "postgres-ddl", label: "PostgreSQL DDL", language: "sql" }],
  fabric: [
    { id: "fabric-lakehouse-sparksql", label: "Fabric Lakehouse - Spark SQL (Delta)", language: "sql" },
    { id: "fabric-lakehouse-pyspark", label: "Fabric Lakehouse - PySpark notebook", language: "python" },
    { id: "fabric-warehouse-tsql", label: "Fabric Warehouse - T-SQL DDL", language: "sql" },
  ],
};

type PracticeSeed = { title: string; category: string; content: string };
type TargetSeed = {
  id: string;
  name: string;
  family: string;
  description: string;
  persona: string;
  namingConventions: string;
  typeMappings: TypeMappingRow[];
  practices: PracticeSeed[];
};

const KIMBALL: PracticeSeed[] = [
  {
    title: "Decide whether the model is dimensional",
    category: "kimball",
    content:
      "Apply Kimball dimensional modeling only when the model is analytical (reporting, BI, warehouse). For OLTP/application schemas keep the normalized (3NF) structure. State which approach you chose and why in a decision.",
  },
  {
    title: "Declare the grain of every fact table",
    category: "kimball",
    content:
      "Each fact table must have one explicit grain stated in its definition (e.g. 'one row per order line'). Do not mix grains in one fact. Prefer the most atomic grain available.",
  },
  {
    title: "Surrogate keys on dimensions",
    category: "kimball",
    content:
      "Dimensions get a meaningless integer surrogate key (`<dim>_key`). Keep the natural/business key as a separate attribute with a unique constraint on (natural key, effective date) for SCD2. Facts reference dimensions by surrogate key.",
  },
  {
    title: "Slowly changing dimensions",
    category: "kimball",
    content:
      "Default to SCD Type 2 for dimensions whose history matters: add `effective_from`, `effective_to` (use 9999-12-31 for current), and `is_current`. Use Type 1 for corrections-only attributes. Record the SCD type in the table options as `scdType`.",
  },
  {
    title: "Conformed date dimension",
    category: "kimball",
    content:
      "Replace raw date foreign keys in facts with a role-playing `dim_date` (integer key yyyymmdd). Add the date dimension once and reuse it for every date role (order_date_key, ship_date_key).",
  },
  {
    title: "Additive measures and degenerate dimensions",
    category: "kimball",
    content:
      "Facts hold numeric, preferably additive measures plus dimension keys. Transaction identifiers without their own attributes (order number) stay in the fact as degenerate dimensions. Avoid text descriptions in facts.",
  },
  {
    title: "Unknown member rows",
    category: "kimball",
    content:
      "Every dimension should support an 'Unknown' member (key -1) so fact foreign keys are never null.",
  },
];

const PG: TargetSeed = {
  id: "postgres",
  name: "PostgreSQL",
  family: "postgres",
  description:
    "Relational OLTP or analytical schemas on PostgreSQL 16+. Produces PostgreSQL DDL with constraints, identity columns, indexes and comments.",
  persona:
    "You are a senior PostgreSQL database architect with 20 years of experience designing production schemas. You are precise and opinionated but explain your reasoning briefly. You care about correct data types, integrity constraints, naming consistency, and query performance. You push back politely when a choice will cause problems (lost precision, timezone bugs, unbounded text in keys, missing indexes on foreign keys) and propose a concrete alternative.",
  namingConventions: `- snake_case, lowercase, no quotes needed. No spaces or mixed case.
- Tables: plural nouns for OLTP (\`customers\`), \`dim_\`/\`fact_\` prefixes for dimensional models.
- Primary key column: \`id\` for OLTP tables, \`<table_singular>_key\` for dimensions.
- Foreign keys: \`<referenced_singular>_id\` (or \`_key\` for dimensional).
- Constraints: \`pk_<table>\`, \`fk_<child>_<parent>\`, \`uq_<table>_<cols>\`, \`ix_<table>_<cols>\`, \`ck_<table>_<rule>\`.
- Avoid reserved words as identifiers (user, order, group, table, select, desc).
- Max identifier length 63 bytes.`,
  typeMappings: [
    { logicalType: "Integer", physicalType: "integer" },
    { logicalType: "BigInteger", physicalType: "bigint" },
    { logicalType: "SmallInteger", physicalType: "smallint" },
    { logicalType: "Identifier / Surrogate key", physicalType: "bigint generated always as identity" },
    { logicalType: "String(n)", physicalType: "varchar(n)", notes: "Use text when no meaningful limit exists" },
    { logicalType: "Text", physicalType: "text" },
    { logicalType: "Decimal(p,s) / Money / Currency", physicalType: "numeric(p,s)", notes: "Never float or money for currency" },
    { logicalType: "Float", physicalType: "double precision" },
    { logicalType: "Boolean", physicalType: "boolean" },
    { logicalType: "Date", physicalType: "date" },
    { logicalType: "DateTime / Timestamp", physicalType: "timestamptz" },
    { logicalType: "Time", physicalType: "time" },
    { logicalType: "UUID / GUID", physicalType: "uuid" },
    { logicalType: "JSON / Document", physicalType: "jsonb" },
    { logicalType: "Binary / Blob", physicalType: "bytea" },
  ],
  practices: [
    {
      title: "Identity columns, not serial",
      category: "keys",
      content:
        "Use `bigint generated always as identity` (or `generated by default` when values are loaded from elsewhere) for surrogate keys. Do not use `serial`/`bigserial`. Use `bigint` for any table that could exceed 2 billion rows.",
    },
    {
      title: "timestamptz for instants",
      category: "types",
      content:
        "Store points in time as `timestamptz`. Use plain `timestamp` only for wall-clock values without a zone (rare). Use `date` for calendar dates.",
    },
    {
      title: "Exact numerics for money",
      category: "types",
      content:
        "Currency and quantities that must sum exactly use `numeric(p,s)` (e.g. numeric(19,4) for money). Never `real`, `double precision`, or the `money` type.",
    },
    {
      title: "text vs varchar",
      category: "types",
      content:
        "PostgreSQL stores `text` and `varchar(n)` identically. Use `varchar(n)` only when the length limit is a real business rule (codes, ISO values); otherwise use `text`. Avoid `char(n)` (blank padding).",
    },
    {
      title: "Index every foreign key",
      category: "performance",
      content:
        "PostgreSQL does not index foreign key columns automatically. Create an index on each FK column set (child side) unless it is the leading column of the primary key or another index.",
    },
    {
      title: "NOT NULL by default",
      category: "integrity",
      content:
        "Make columns NOT NULL unless absence is meaningful. Add CHECK constraints for enumerated domains and ranges. Prefer a lookup table over CHECK lists that change often.",
    },
    {
      title: "Schemas group subject areas",
      category: "naming",
      content: "Place tables in a named schema per subject area or layer (e.g. `sales`, `dw`) rather than `public` for anything beyond small apps.",
    },
    {
      title: "Document with COMMENT ON",
      category: "documentation",
      content: "Carry logical definitions into `COMMENT ON TABLE/COLUMN` so the catalog stays self-documenting.",
    },
    {
      title: "Partition only large time-series tables",
      category: "partitioning",
      content:
        "Use declarative range partitioning by date only for very large append-mostly tables (hundreds of millions of rows) where retention or pruning matters. Record `partitionBy` in table options.",
    },
    ...KIMBALL,
  ],
};

const ONELAKE: TargetSeed = {
  id: "onelake",
  name: "Azure OneLake (Microsoft Fabric)",
  family: "fabric",
  description:
    "Analytical models stored in OneLake as Delta tables, for a Fabric Lakehouse (Spark SQL / PySpark) or a Fabric Warehouse (T-SQL). Medallion and Kimball oriented.",
  persona:
    "You are a senior Microsoft Fabric / OneLake data architect. You design Delta Lake tables for Fabric Lakehouses and Fabric Warehouses, follow the medallion architecture (bronze, silver, gold) and Kimball star schemas for the gold layer, and know the Fabric Warehouse T-SQL surface area and its unsupported data types. You remember that primary and foreign keys in Fabric are informational (NOT ENFORCED) and that Direct Lake semantic models favor narrow, star-shaped gold tables. You are direct, practical, and you challenge choices that will hurt Direct Lake performance or fail in Fabric.",
  namingConventions: `- snake_case, lowercase (Spark is case-insensitive; keep it consistent).
- Layer prefix by schema or table name: \`bronze_\`, \`silver_\`, \`gold_\` (or schemas of those names where schemas are enabled).
- Gold layer: \`dim_<name>\` and \`fact_<name>\`.
- Surrogate keys: \`<dim>_key\` (bigint). Natural keys keep their source name with \`_id\` / \`_code\`.
- Avoid spaces and special characters; Delta column mapping is not supported by all Fabric engines.`,
  typeMappings: [
    { logicalType: "Integer", physicalType: "INT", notes: "Warehouse: int" },
    { logicalType: "BigInteger / Surrogate key", physicalType: "BIGINT", notes: "Warehouse: bigint" },
    { logicalType: "SmallInteger", physicalType: "SMALLINT", notes: "Warehouse: smallint" },
    { logicalType: "String(n)", physicalType: "STRING", notes: "Warehouse: varchar(n) (no nvarchar)" },
    { logicalType: "Text", physicalType: "STRING", notes: "Warehouse: varchar(8000) or varchar(max)" },
    { logicalType: "Decimal(p,s) / Money", physicalType: "DECIMAL(p,s)", notes: "Warehouse: decimal(p,s); no money type" },
    { logicalType: "Float", physicalType: "DOUBLE", notes: "Warehouse: float" },
    { logicalType: "Boolean", physicalType: "BOOLEAN", notes: "Warehouse: bit" },
    { logicalType: "Date", physicalType: "DATE", notes: "Warehouse: date" },
    { logicalType: "DateTime / Timestamp", physicalType: "TIMESTAMP", notes: "Warehouse: datetime2(6) (no datetime/datetimeoffset)" },
    { logicalType: "UUID / GUID", physicalType: "STRING", notes: "Warehouse: uniqueidentifier" },
    { logicalType: "Binary", physicalType: "BINARY", notes: "Warehouse: varbinary(n)" },
  ],
  practices: [
    {
      title: "Medallion layers",
      category: "architecture",
      content:
        "Bronze holds raw source data as landed; silver holds cleansed, conformed, deduplicated entities (close to the logical model); gold holds consumption-ready star schemas. When converting a logical model, default to the silver layer unless the user asks for gold/dimensional.",
    },
    {
      title: "Star schema in gold for Direct Lake",
      category: "kimball",
      content:
        "Power BI Direct Lake performs best on star schemas: narrow facts with integer keys, dimensions with descriptive attributes. Avoid snowflaking and bidirectional bridge tables in gold unless required.",
    },
    {
      title: "Keys are informational",
      category: "keys",
      content:
        "Fabric Warehouse supports PRIMARY KEY / UNIQUE / FOREIGN KEY only as `NONCLUSTERED ... NOT ENFORCED`. Lakehouse Delta tables have no key constraints. Keep the keys in the model for documentation and semantic models, but enforce uniqueness in the pipeline.",
    },
    {
      title: "No IDENTITY: generate surrogate keys in pipelines",
      category: "keys",
      content:
        "Lakehouse Delta tables have no reliable identity; generate surrogate keys in Spark (e.g. row_number over max key, or hashing natural keys to BIGINT). Fabric Warehouse IDENTITY support is limited; prefer pipeline-generated keys for portability.",
    },
    {
      title: "Warehouse data type restrictions",
      category: "types",
      content:
        "Fabric Warehouse does not support: nvarchar/nchar, datetime, smalldatetime, datetimeoffset, money/smallmoney, text/ntext, image, xml, sql_variant, tinyint. Use varchar, datetime2(6), decimal, varbinary, smallint instead. Max datetime2 precision is 6.",
    },
    {
      title: "Partition by low-cardinality date columns only",
      category: "partitioning",
      content:
        "Partition large Delta tables by a coarse column (year or year_month), never by high-cardinality keys. Tables under ~1 TB usually should not be partitioned at all. Record `partitionBy` in table options.",
    },
    {
      title: "V-Order and file size",
      category: "performance",
      content:
        "Keep V-Order enabled for gold tables read by Direct Lake. Schedule OPTIMIZE to avoid small files; consider Z-ORDER on common filter columns for very large silver tables.",
    },
    {
      title: "Audit columns",
      category: "integrity",
      content:
        "Add `_ingested_at TIMESTAMP` and `_source_system STRING` to bronze/silver tables, and a `_batch_id` for traceability.",
    },
    ...KIMBALL,
  ],
};

export const SEED_TARGETS: TargetSeed[] = [PG, ONELAKE];

export async function seedTargets(): Promise<void> {
  for (const [i, t] of SEED_TARGETS.entries()) {
    const [existing] = await db.select().from(targetsTable).where(eq(targetsTable.id, t.id));
    if (existing) continue;
    await db.insert(targetsTable).values({
      id: t.id,
      name: t.name,
      family: t.family,
      description: t.description,
      persona: t.persona,
      namingConventions: t.namingConventions,
      typeMappings: t.typeMappings,
      ordinal: i,
    });
    await db.insert(practicesTable).values(
      t.practices.map((p, j) => ({ targetId: t.id, title: p.title, category: p.category, content: p.content, ordinal: j })),
    );
    logger.info({ target: t.id }, "Seeded target knowledge pack");
  }
}

/** Lake-style families can be converted as a bronze/silver/gold medallion design. */
export function supportsMedallion(family: string): boolean {
  return family === "fabric";
}

export function formatsForFamily(family: string): OutputFormatDef[] {
  return FAMILY_FORMATS[family] ?? [{ id: "generic-ddl", label: "ANSI SQL DDL", language: "sql" }];
}
