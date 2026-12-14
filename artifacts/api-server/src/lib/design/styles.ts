/**
 * Logical design styles. Each style has its own logical architect (a knowledge pack editable in Settings), its own
 * design task, result format, table roles and review rules. Star schema (Kimball) is the default and the original
 * behavior. Lakehouse and Data lake add zones (options.zone) with merge keys, partitioning, formats and history.
 */
import { eq } from "drizzle-orm";
import { db, designsTable } from "@workspace/db";
import { DATA_RULE } from "./context";

export type DesignStyleId = "star" | "oltp" | "lakehouse" | "datalake";

export type DesignStyleDef = {
  id: DesignStyleId;
  /** Shown to the user. */
  label: string;
  /** One line for pickers. */
  description: string;
  /** The knowledge pack (targets table, family "logical") whose persona and practices drive the architect. */
  architectId: string;
  /** Fallback persona if the pack is missing. */
  persona: string;
  /** Table roles the architect may use; anything else becomes the first role that fits ("entity"). */
  roles: string[];
  /** The design task given to the architect for every design run. */
  task: string;
  /** What a design step returns. */
  resultSpec: string;
  /** What one design step should cover (appended to the step prompt). */
  stepAsk: string;
  /** Example of coherent automatic updates for the proposal prompt. */
  updateExamples: string;
  /** Role list in revision operations. */
  roleList: string;
  /** Options a table may carry in revision operations. */
  optionsExample: string;
  /** Short chat persona line for the logical diagram. */
  chatTask: string;
  /** Table fields of a design result (snake_case) copied into the table's options (camelCase), in this order. */
  optionFields: [string, string][];
  /** Extra revision operations for this style (one line each, starting with "- "). */
  reviseOps?: string;
  /** A sentence appended to the revision rules. */
  reviseNote?: string;
};

const TYPES = "Use platform-neutral logical types: Integer, BigInteger, String(n), Text, Decimal(p,s), Boolean, Date, DateTime, UUID.";

const LINEAGE_RULES = `- Every column must list the source fields it comes from in "from" (F<id> or T<id>.field).
- Every table lists its source tables in lineage.from, every join it needs between source tables (with the link handle when a link exists), and any filters.
- Every demand item (D<id>) must be served by at least one table or column ("serves") or be listed in "left_out" with the reason.
- Use only handles that appear in the data. Give every relationship explicit column pairs; the child must already have the column.
- Assumptions that shaped tables must name them in "tables".`;

const COMMON_TAIL = `  "assumptions": [{"kind":"merge|interpretation|other","title":"what you assumed","reason":"why","tables":["table"],"columns":["table.column"],"items":["D4"],"sources":["T1","T2"]}],
  "left_out": [{"item":"D9","reason":"why it is not in the target"}],
  "decisions": [{"object":"table or table.column","title":"short decision","rationale":"why","practice":null}],
  "findings": [{"object":"table or table.column","severity":"info|warning|critical","message":"open question","suggestion":"..."}]
}`;

const STAR: DesignStyleDef = {
  id: "star",
  label: "Star schema (OLAP)",
  description: "Facts at a stated grain, conformed dimensions and a bus matrix, for reporting and analysis. Designed by the Kimball architect.",
  architectId: "kimball",
  persona: "You are a senior dimensional modeling architect trained in the Kimball method.",
  roles: ["fact", "dimension", "bridge", "reference", "entity", "associative"],
  task: `You design and maintain the LOGICAL target model in Data Architect Studio from the user's source files (what data they have, including any DDL or logical models of other systems, which are evidence, not the design) and demand files (what reports and analyses use). Apply Kimball dimensional modeling as your practices below describe: business processes, facts with an explicitly stated grain, measures, conformed dimensions shared across facts, surrogate keys, and a stated history approach (SCD type 1 or 2) per dimension. Keep reference data normalized where no analysis needs it. ${TYPES}`,
  resultSpec: `Return JSON:
{
  "summary": "Markdown for the user, 5-12 lines: the processes, facts and grains, conformed dimensions, the main assumptions",
  "processes": [{"name":"business process","grain":"one row per ...","fact":"fact table name","description":"..."}],
  "tables": [{
    "name":"snake_case name","role":"fact|dimension|bridge|reference|entity","definition":"business definition",
    "grain":"facts: one row per ...","history":"dimensions: SCD1|SCD2|none","process":"facts: process name",
    "lineage":{"from":["T1","T2"],"joins":[{"left":["F10"],"right":["F22"],"kind":"inner|left|full","link":"L3 or null","note":"why"}],"filters":["T1.status <> 'cancelled'"],"notes":"how the table is built: dedupe, merge rules","serves":["D4","D7"]},
    "columns":[{"name":"...","type":"logical type","pk":false,"nullable":true,"definition":"...","from":["F10"],"expression":"calculation over F/T handles, or empty when copied","serves":["D4"]}]
  }],
  "relationships": [{"parent":"dimension table","child":"fact table","columns":[["parent_pk_col","child_fk_col"]]}],
${COMMON_TAIL}
Rules:
- Every column must list the source fields it comes from in "from" (F<id> or T<id>.field). Surrogate keys list the natural key fields they are generated from; date dimension columns list the source date fields; measures list the fields they are calculated from. Foreign key columns list the natural key fields they look up.
${LINEAGE_RULES.split("\n").slice(1).join("\n")}`,
  stepAsk: "design every table these sources need (facts, dimensions, references)",
  updateExamples: "one new dimension attribute, one new measure, one new dimension",
  roleList: "fact|dimension|bridge|reference|entity",
  optionsExample: `{"grain":"...","history":"SCD1|SCD2"}`,
  chatTask:
    "You are the Kimball logical architect in Data Architect Studio, an ER/Studio-style modeling tool. You own this LOGICAL model together with the user: you designed it as a star schema from the model's sources and demand, and the platform architects implement it physically.",
  optionFields: [["grain", "grain"], ["history", "history"], ["process", "process"]],
};

const OLTP: DesignStyleDef = {
  id: "oltp",
  label: "OLTP (normalized)",
  description: "A normalized (3NF) model of entities, keys, reference tables and associations, for applications that record transactions. Designed by the OLTP architect.",
  architectId: "oltp",
  persona: "You are a senior relational data architect who designs normalized operational (OLTP) databases.",
  roles: ["entity", "reference", "associative"],
  task: `You design and maintain the LOGICAL target model in Data Architect Studio from the user's source files (what data they have, including any DDL or logical models of other systems, which are evidence, not the design) and demand files (what the application and its reports need). Design a NORMALIZED operational (OLTP) model in third normal form as your practices below describe: one entity per business thing, every non-key attribute depending on the key, the whole key and nothing but the key; a surrogate primary key per entity plus its natural key as a unique key; reference (lookup) tables for coded values; associative entities for many-to-many relationships; auditing columns; explicit optionality and cardinality on every relationship; entities grouped into subject areas. Never design facts, dimensions, grains or slowly changing dimensions. ${TYPES}`,
  resultSpec: `Return JSON:
{
  "summary": "Markdown for the user, 5-12 lines: the subject areas, the main entities and their keys, the main assumptions",
  "subject_areas": [{"name":"subject area","description":"...","entities":["entity name"]}],
  "tables": [{
    "name":"snake_case singular name","role":"entity|reference|associative","definition":"business definition","subject_area":"subject area name",
    "lineage":{"from":["T1","T2"],"joins":[{"left":["F10"],"right":["F22"],"kind":"inner|left|full","link":"L3 or null","note":"why"}],"filters":["..."],"notes":"how the table is built: dedupe, merge rules","serves":["D4","D7"]},
    "columns":[{"name":"...","type":"logical type","pk":false,"nullable":true,"unique":false,"definition":"...","from":["F10"],"expression":"calculation over F/T handles, or empty when copied","serves":["D4"]}],
    "keys":[{"name":"ak_<table>_<cols>","columns":["natural key column"]}]
  }],
  "relationships": [{"parent":"referenced table","child":"referencing table","columns":[["parent_pk_col","child_fk_col"]],"cardinality":"zero-or-more|one-or-more|zero-or-one|exactly-one","identifying":false,"parentOptional":false}],
${COMMON_TAIL}
Rules:
- Every entity has a surrogate primary key "<entity>_id" (BigInteger) listing the natural key fields it is generated from, and its natural key as a unique key in "keys" (or "unique":true for a single column).
- Repeating groups and multi-valued fields become child entities; values that depend on another entity's key live on that entity (no copies of a parent's attributes on a child).
- Coded values (status, type, category) become reference tables with a code and a description, referenced by foreign key.
- A many-to-many relationship becomes an associative entity with a foreign key to each side and a unique key over them.
- Entities (not reference tables) carry created_at and updated_at (DateTime, NOT NULL); these audit columns may have an empty "from".
- Foreign key columns list the natural key fields they look up, and keep the referenced primary key's type.
${LINEAGE_RULES}`,
  stepAsk: "design every entity, reference table and association these sources need",
  updateExamples: "one new attribute, one new reference table, one new entity with its relationship",
  roleList: "entity|reference|associative",
  optionsExample: `{"subjectArea":"..."}`,
  chatTask:
    "You are the OLTP logical architect in Data Architect Studio, an ER/Studio-style modeling tool. You own this LOGICAL model together with the user: you designed it as a normalized (3NF) operational model from the model's sources and demand, and the platform architects implement it physically. Keep it normalized; do not introduce facts or dimensions.",
  optionFields: [],
  reviseOps: `- {"op":"add_key","table":"name","name":"ak_<table>_<cols>","columns":["col"]}`,
  reviseNote: "Keep the model normalized (3NF): no facts or dimensions.",
};

const LAKE_LINEAGE = `- Every column must list the source fields it comes from in "from" (F<id> or T<id>.field). Ingestion columns (_ingested_at, _source_file, _batch_id) may have an empty "from".
${LINEAGE_RULES.split("\n").slice(1).join("\n")}`;

const DATALAKE: DesignStyleDef = {
  id: "datalake",
  label: "Data lake",
  description: "Raw and curated zones of file-oriented datasets with partitioning and schema-on-read notes; sources land as-is. Designed by the Data lake architect.",
  architectId: "datalake",
  persona: "You are a senior data lake architect who designs file-based raw and curated zones on object storage.",
  roles: ["staging", "entity", "reference"],
  task: `You design and maintain the LOGICAL target model in Data Architect Studio from the user's source files (what data they have, including any DDL or logical models of other systems, which are evidence, not the design) and demand files (what reports, analyses and data consumers need). Design a DATA LAKE as your practices below describe: a RAW zone where every source table lands AS-IS as one file-oriented dataset (same fields and names, nothing joined, filtered or reshaped, schema applied on read), and a CURATED zone of cleaned, typed, deduplicated datasets built from the raw zone for the demand. Every dataset states its zone, its file format and its partitioning (by load date in raw, by the columns consumers filter on in curated), and raw datasets carry schema-on-read notes (how the reader types and parses the files, what can drift). Do not design star schemas, grains or slowly changing dimensions, and do not normalize raw data. ${TYPES}`,
  resultSpec: `Return JSON:
{
  "summary": "Markdown for the user, 5-12 lines: what lands in the raw zone, the curated datasets and who reads them, formats and partitioning, the main assumptions",
  "tables": [{
    "name":"snake_case dataset name (raw: raw_<source>_<table>)","role":"staging|entity|reference","zone":"raw|curated","definition":"what the dataset holds",
    "format":"parquet|delta|json|csv|avro","partition_by":"comma-separated partition columns (e.g. ingest_date)","schema_on_read":"raw: how the files are read and typed, what can drift",
    "lineage":{"from":["T1"],"joins":[{"left":["F10"],"right":["F22"],"kind":"inner|left|full","link":"L3 or null","note":"why"}],"filters":["..."],"notes":"how the dataset is built","serves":["D4","D7"]},
    "columns":[{"name":"...","type":"logical type","pk":false,"nullable":true,"definition":"...","from":["F10"],"expression":"calculation over F/T handles, or empty when copied","serves":["D4"]}]
  }],
  "relationships": [],
${COMMON_TAIL}
Rules:
- Raw zone: role "staging", exactly one source table per dataset ("lineage.from" has one handle), every field of that source table as a column with its source name, no expressions, no joins, no filters, everything nullable, no primary key. Add ingestion columns _ingested_at (DateTime), _source_file (String(500)) and ingest_date (Date) and partition by ingest_date.
- Curated zone: role "entity" (or "reference" for small lookup datasets), built from the sources the raw zone lands, typed, deduplicated on the business key (state it as "pk"), partitioned by the columns consumers filter on most (a date, a region) and never by a high-cardinality key.
- Relationships are optional; give them only between curated datasets that share a key.
${LAKE_LINEAGE}`,
  stepAsk: "land every one of these source tables as-is in the raw zone, and design the curated datasets they feed",
  updateExamples: "one new field landed in a raw dataset and carried into a curated dataset, one new curated dataset",
  roleList: "staging|entity|reference",
  optionsExample: `{"zone":"raw|curated","format":"parquet","partitionBy":"ingest_date","schemaOnRead":"..."}`,
  chatTask:
    "You are the Data lake logical architect in Data Architect Studio, an ER/Studio-style modeling tool. You own this LOGICAL model together with the user: you designed it as a data lake of raw and curated zones from the model's sources and demand, and the platform architects implement it physically. Raw datasets land sources as-is; keep every dataset's zone, format and partitioning stated in its options.",
  optionFields: [["zone", "zone"], ["format", "format"], ["partition_by", "partitionBy"], ["schema_on_read", "schemaOnRead"]],
  reviseNote: "Every new dataset states options.zone (raw|curated), format and partitionBy; raw datasets land one source table as-is (no expressions, joins or filters) and carry schemaOnRead notes.",
};

const LAKEHOUSE: DesignStyleDef = {
  id: "lakehouse",
  label: "Lakehouse",
  description: "Layered tables (raw, cleaned, serving) with merge keys, partitioning and history, the serving layer modeled for its consumers. Designed by the Lakehouse architect.",
  architectId: "lakehouse",
  persona: "You are a senior lakehouse architect who designs layered open-table-format (Delta, Iceberg) tables.",
  roles: ["staging", "entity", "reference", "associative", "fact", "dimension", "bridge"],
  task: `You design and maintain the LOGICAL target model in Data Architect Studio from the user's source files (what data they have, including any DDL or logical models of other systems, which are evidence, not the design) and demand files (what reports, analyses and data consumers need). Design a LAKEHOUSE of layered tables in an open table format as your practices below describe: a RAW layer that lands each source table as-is (append-only, ingestion columns), a CLEANED layer of typed, deduplicated, conformed business entities, each with its MERGE KEYS (the columns an upsert matches on), its partitioning and the history it keeps (none, SCD2, or append-only snapshots), and a SERVING layer modeled for its consumers from the demand: star schemas (facts at a stated grain, dimensions) for reporting, wide or aggregated tables for a particular consumer, each naming the consumers it serves. ${TYPES}`,
  resultSpec: `Return JSON:
{
  "summary": "Markdown for the user, 5-12 lines: what lands raw, the cleaned entities and their merge keys, the serving tables and their consumers, the main assumptions",
  "tables": [{
    "name":"snake_case name (raw_<source>_<table>, <entity>, fact_/dim_/<consumer>_<what> for serving)","role":"staging|entity|reference|associative|fact|dimension|bridge","zone":"raw|cleaned|serving","definition":"business definition",
    "merge_keys":"cleaned/serving: comma-separated columns an upsert matches on","partition_by":"comma-separated partition columns, or empty for small tables","history":"none|scd1|scd2|append|snapshot","grain":"serving facts: one row per ...","consumers":"serving: who reads it (report, dashboard, team)",
    "lineage":{"from":["T1","T2"],"joins":[{"left":["F10"],"right":["F22"],"kind":"inner|left|full","link":"L3 or null","note":"why"}],"filters":["..."],"notes":"how the table is built: dedupe, merge rules","serves":["D4","D7"]},
    "columns":[{"name":"...","type":"logical type","pk":false,"nullable":true,"definition":"...","from":["F10"],"expression":"calculation over F/T handles, or empty when copied","serves":["D4"]}]
  }],
  "relationships": [{"parent":"referenced table","child":"referencing table","columns":[["parent_col","child_col"]]}],
${COMMON_TAIL}
Rules:
- Raw layer: role "staging", one source table per table ("lineage.from" has one handle), its fields as-is (no expressions, joins or filters), everything nullable, no primary key, plus _ingested_at (DateTime) and _batch_id (String(50)); history "append"; partition large feeds by an ingestion date column.
- Cleaned layer: one table per business entity, typed and deduplicated, the business key as "pk" and as "merge_keys", history stated (scd2 tables carry effective_from, effective_to, is_current), _updated_at (DateTime) as an audit column.
- Serving layer: build only what the demand needs and say who it serves in "consumers"; every serving table serves at least one demand item. Facts state their "grain"; dimensions use surrogate keys. Relationships only inside the cleaned or the serving layer.
- Partition only large tables, by a low-cardinality column (a date or month), never by a key.
${LAKE_LINEAGE}`,
  stepAsk: "land these source tables in the raw layer, design the cleaned entities they feed, and the serving tables the demand needs from them",
  updateExamples: "one new field carried from raw through cleaned into a serving table, one new cleaned entity, one new serving table for a report",
  roleList: "staging|entity|reference|associative|fact|dimension|bridge",
  optionsExample: `{"zone":"raw|cleaned|serving","mergeKeys":"col","partitionBy":"col","history":"none|scd2|append","grain":"...","consumers":"..."}`,
  chatTask:
    "You are the Lakehouse logical architect in Data Architect Studio, an ER/Studio-style modeling tool. You own this LOGICAL model together with the user: you designed it as a layered lakehouse (raw, cleaned, serving) from the model's sources and demand, and the platform architects implement it physically. Keep each table's layer, merge keys, partitioning and history stated in its options, and model the serving layer for its consumers.",
  optionFields: [["zone", "zone"], ["merge_keys", "mergeKeys"], ["partition_by", "partitionBy"], ["history", "history"], ["grain", "grain"], ["consumers", "consumers"]],
  reviseNote: "Every new table states options.zone (raw|cleaned|serving); cleaned and serving tables state mergeKeys and history; serving tables say which consumers they serve. A change carried through the layers changes raw, cleaned and serving in step.",
};

export const DESIGN_STYLES: DesignStyleDef[] = [STAR, OLTP, LAKEHOUSE, DATALAKE];
export const DEFAULT_STYLE: DesignStyleId = "star";

export function isDesignStyle(id: unknown): id is DesignStyleId {
  return typeof id === "string" && DESIGN_STYLES.some((s) => s.id === id);
}

/** The style definition for an id; unknown or missing ids are Star schema (the original behavior). */
export function styleDef(id: string | null | undefined): DesignStyleDef {
  return DESIGN_STYLES.find((s) => s.id === id) ?? STAR;
}

/** The design style of a model (Star schema when it has no design yet). */
export async function styleOfModel(modelId: number): Promise<DesignStyleDef> {
  const [row] = await db.select({ style: designsTable.style }).from(designsTable).where(eq(designsTable.modelId, modelId));
  return styleDef(row?.style);
}

/** The system prompt core for design runs in a style. */
export function designTask(style: DesignStyleDef) {
  return `${style.task}
Where sources overlap (the same thing held in two files) or demand can be read more than one way (the same measure calculated two ways), make the call you think right and carry on without asking. Record every such call as an assumption.
${DATA_RULE}
Respond with a single JSON object only.`;
}

/** Revision operations for a style (the first five lines are the reply wrapper; proposals reuse the rest). */
export function reviseSpec(style: DesignStyleDef) {
  return `Return JSON:
{"reply":"Markdown for the user: what you changed and why",
 "operations":[...operations...],
 "assumptions":[{"kind":"merge|interpretation|other","title":"...","reason":"...","tables":["..."],"items":["D4"],"sources":["T1"]}],
 "left_out":[{"item":"D9","reason":"..."}]}
Operations (applied in order; tables and columns by name):
- {"op":"add_table","table":"name","role":"${style.roleList}","definition":"...","options":${style.optionsExample},"lineage":{"from":["T1"],"joins":[{"left":["F1"],"right":["F2"],"kind":"inner","link":"L3"}],"filters":["..."],"notes":"...","serves":["D4"]},"columns":[{"name":"...","type":"logical type","pk":false,"nullable":true,"definition":"...","from":["F10"],"expression":"","serves":["D4"]}]}
- {"op":"update_table","table":"name","set":{"name?":"...","role?":"...","definition?":"...","options?":{},"lineage?":{...full table lineage...}}}
- {"op":"drop_table","table":"name"}
- {"op":"add_column","table":"name","column":{...as above}}
- {"op":"update_column","table":"name","column":"name","set":{"name?":"...","type?":"...","definition?":"...","from?":["F10"],"expression?":"...","serves?":["D4"]}}
- {"op":"drop_column","table":"name","column":"name"}
- {"op":"add_relationship","parent":"table","child":"table","columns":[["parent_col","child_col"]]}
- {"op":"drop_relationship","parent":"table","child":"table"}${style.reviseOps ? `
${style.reviseOps}` : ""}
Every new column lists its source fields. Change only what the request needs; keep every other table, column and name exactly as it is (the user may have edited them).${style.reviseNote ? ` ${style.reviseNote}` : ""}`;
}
