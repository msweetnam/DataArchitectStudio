/**
 * Medallion (bronze / silver / gold) physical designs for lake targets.
 * Tables carry their layer in `options.layer` (and the layer as schema name); each layer has a submodel;
 * transformations record how data moves from one layer to the next.
 */
import { and, asc, eq } from "drizzle-orm";
import {
  db,
  entitiesTable,
  submodelsTable,
  submodelMembersTable,
  transformationsTable,
  type ColumnMappingRow,
  type EntityRow,
  type TransformationRow,
} from "@workspace/db";
import { autoLayout, type GraphRelSpec, type GraphTableSpec } from "./persist";

export const LAYERS = ["bronze", "silver", "gold"] as const;
export type Layer = (typeof LAYERS)[number];
export const FROM_LAYERS = ["source", "bronze", "silver"] as const;
export const LOAD_PATTERNS = ["append", "overwrite", "merge", "scd2", "incremental"] as const;

const LAYER_INFO: Record<Layer, { name: string; definition: string }> = {
  bronze: { name: "Bronze", definition: "Raw data as landed from source systems, append-only, with ingestion audit columns." },
  silver: { name: "Silver", definition: "Cleansed, typed, deduplicated and conformed entities, close to the logical model." },
  gold: { name: "Gold", definition: "Consumption-ready star schemas and aggregates for reporting and Direct Lake." },
};

export function asLayer(v: unknown): Layer | null {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return (LAYERS as readonly string[]).includes(s) ? (s as Layer) : null;
}

/** The layer of a table: its `layer` option, else a bronze/silver/gold schema name. */
export function layerOf(e: { options?: Record<string, string> | null; schemaName?: string | null }): Layer | null {
  return asLayer(e.options?.layer) ?? asLayer(e.schemaName);
}

/** Best practices given to the architect for medallion conversions and chat. Kept in code so every target gets them. */
export const MEDALLION_GUIDE = `## Medallion architecture (this diagram uses bronze, silver and gold layers)
Every table belongs to exactly one layer. Put the layer in the table's schema ("bronze", "silver" or "gold") AND in options.layer. Table names must be unique across the whole model (prefix or rename when needed, e.g. bronze \`crm_customer_raw\`, silver \`customer\`, gold \`dim_customer\`).

### Bronze (raw, as landed)
- One table per source feed / logical entity. Keep source column names and loose types (STRING for most columns, source numeric/date types only when the feed is typed). Everything nullable.
- role "staging". No primary keys, no relationships, no unique keys or checks: bronze must never reject a row.
- Append-only. Add audit columns: \`_ingested_at TIMESTAMP\`, \`_source_system STRING\`, \`_source_file STRING\`, \`_batch_id STRING\`. Partition large feeds by ingestion date (options.partitionBy).
- Lineage: source = the logical entity the feed carries.

### Silver (cleansed, conformed)
- Close to the logical model (3NF): one table per logical entity, physical types from the type mappings, business keys as primary key (informational), relationships between silver tables, AK/IE/checks carried from the logical model.
- Deduplicate on the business key (latest record wins by \`_ingested_at\`), standardize codes and casing, cast types, reject or quarantine rows that fail checks.
- Audit columns: \`_ingested_at\`, \`_updated_at TIMESTAMP\`, \`_batch_id\`, and \`_is_deleted BOOLEAN\` when sources send deletes. Load pattern usually "merge" (upsert on the business key).
- Lineage: source = logical entity; columns source = LogicalEntity.LogicalAttribute.

### Gold (consumption)
- Star schemas (Kimball) when dimensional modeling applies: dimensions with BIGINT surrogate keys generated in the pipeline, SCD type 2 columns (\`effective_from\`, \`effective_to\`, \`is_current\`) where history matters, facts at a declared grain with dimension keys and additive measures, a date dimension, and relationships fact -> dimension.
- Narrow, Direct Lake friendly. Aggregates only when a clear reporting need exists.
- Lineage: source = the logical entity the dimension/fact mostly comes from, or null.

### Transformations
- Record one transformation for every table: source -> bronze (ingest), bronze -> silver (cleanse/conform), silver -> gold (model).
- "name": short and readable (e.g. "Ingest CRM customers", "Conform customer", "Build dim_customer").
- "target": the table it loads; "sources": the upstream tables (empty for source -> bronze, use "sourceSystem" instead).
- "loadPattern": append | overwrite | merge | scd2 | incremental.
- "logic": Markdown describing filters, joins, dedupe rule, conformance, surrogate key generation and data quality rules.
- "columns": a mapping for every target column: {"column":"target_col","expression":"SQL expression over the sources (Spark SQL)"}.`;

export type AiTransformation = {
  name?: string;
  from?: string;
  to?: string;
  target?: string | null;
  sources?: string[];
  sourceSystem?: string | null;
  loadPattern?: string;
  logic?: string;
  columns?: { column?: string; expression?: string }[];
};

export const TRANSFORMATION_OPS_SPEC = `- {"op":"add_transformation","name":"...","from":"source|bronze|silver","to":"bronze|silver|gold","target":"table","sources":["table"],"sourceSystem":"for source -> bronze only","loadPattern":"append|overwrite|merge|scd2|incremental","logic":"Markdown","columns":[{"column":"target_col","expression":"SQL"}]}
- {"op":"update_transformation","name":"existing name","set":{"name?":"...","target?":"table","sources?":["table"],"loadPattern?":"...","logic?":"...","columns?":[...]}}
- {"op":"drop_transformation","name":"existing name"}
When you add, rename or drop a table or column in a medallion diagram, also keep the transformations that load it (and those it feeds) in step. New tables need options.layer and the layer as schema.`;

export function serializeTransformation(t: TransformationRow) {
  return {
    id: t.id,
    diagramId: t.diagramId,
    name: t.name,
    fromLayer: t.fromLayer as "source",
    toLayer: t.toLayer as Layer,
    targetEntityId: t.targetEntityId,
    sourceEntityIds: t.sourceEntityIds ?? [],
    sourceSystem: t.sourceSystem,
    loadPattern: t.loadPattern as "merge",
    logic: t.logic,
    columnMappings: t.columnMappings ?? [],
    updatedAt: t.updatedAt,
  };
}

export async function listTransformations(diagramId: number) {
  const rows = await db
    .select()
    .from(transformationsTable)
    .where(eq(transformationsTable.diagramId, diagramId))
    .orderBy(asc(transformationsTable.ordinal), asc(transformationsTable.id));
  return rows;
}

function cleanMappings(cols: { column?: unknown; expression?: unknown }[] | undefined): ColumnMappingRow[] {
  return (cols ?? [])
    .filter((c) => c && typeof c.column === "string" && c.column.trim())
    .map((c) => ({ column: String(c.column).trim(), expression: c.expression == null ? "" : String(c.expression) }));
}

const pick = <T extends string>(list: readonly T[], v: unknown, fallback: T): T =>
  (list as readonly string[]).includes(String(v ?? "").toLowerCase()) ? (String(v).toLowerCase() as T) : fallback;

type EntityLookup = (ref: string | null | undefined) => EntityRow | null;

/** Turn an AI transformation into row values, resolving table names. Unknown tables are reported, not fatal. */
export function resolveAiTransformation(t: AiTransformation, find: EntityLookup, warnings: string[]) {
  const target = t.target ? find(t.target) : null;
  if (t.target && !target) warnings.push(`transformation "${t.name}": table ${t.target} not found`);
  const to = asLayer(t.to) ?? (target ? layerOf(target) : null) ?? "silver";
  const sources: number[] = [];
  for (const s of t.sources ?? []) {
    const e = find(s);
    if (e) sources.push(e.id);
    else warnings.push(`transformation "${t.name}": source ${s} not found`);
  }
  const defaultFrom = to === "bronze" ? "source" : to === "silver" ? "bronze" : "silver";
  return {
    name: (t.name ?? "").trim() || `Load ${target?.name ?? t.target ?? to}`,
    fromLayer: pick(FROM_LAYERS, t.from, defaultFrom),
    toLayer: to,
    targetEntityId: target?.id ?? null,
    sourceEntityIds: sources,
    sourceSystem: t.sourceSystem ? String(t.sourceSystem) : null,
    loadPattern: pick(LOAD_PATTERNS, t.loadPattern, to === "bronze" ? "append" : "merge"),
    logic: t.logic ? String(t.logic) : "",
    columnMappings: cleanMappings(t.columns),
  };
}

export async function insertTransformations(diagramId: number, rows: ReturnType<typeof resolveAiTransformation>[]) {
  if (!rows.length) return;
  const order = (r: { toLayer: string }) => LAYERS.indexOf(r.toLayer as Layer);
  const sorted = [...rows].sort((a, b) => order(a) - order(b));
  await db.insert(transformationsTable).values(sorted.map((r, i) => ({ ...r, diagramId, ordinal: i })));
}

/** Describe transformations for the architect prompt. */
export function describeTransformations(rows: TransformationRow[], entities: EntityRow[]): string {
  if (!rows.length) return "(no transformations recorded)";
  const name = (id: number | null) => {
    const e = id ? entities.find((x) => x.id === id) : undefined;
    return e ? (e.schemaName ? `${e.schemaName}.${e.name}` : e.name) : "(missing table)";
  };
  return rows
    .map((t) => {
      const src = t.fromLayer === "source" ? t.sourceSystem || "source system" : t.sourceEntityIds.map(name).join(", ") || "(none)";
      const cols = t.columnMappings.map((c) => `${c.column} = ${c.expression}`).join("; ");
      return `TRANSFORM "${t.name}" ${t.fromLayer} -> ${t.toLayer}: ${src} => ${name(t.targetEntityId)} [${t.loadPattern}]${t.logic ? `\n    logic: ${t.logic.replace(/\s+/g, " ").slice(0, 400)}` : ""}${cols ? `\n    columns: ${cols.slice(0, 800)}` : ""}`;
    })
    .join("\n");
}

/**
 * Lay a fresh medallion model out: each layer is laid out on its own, and in the main diagram the
 * layers sit side by side (bronze, silver, gold from left to right).
 */
export function medallionPositions(tables: GraphTableSpec[], rels: GraphRelSpec[]) {
  const key = (t: GraphTableSpec) => (t.schemaName ? `${t.schemaName}.${t.name}` : t.name).toLowerCase();
  const main: { x: number; y: number }[] = tables.map(() => ({ x: 0, y: 0 }));
  const perLayer = new Map<number, { x: number; y: number }>();
  let offset = 0;
  const groups: (Layer | null)[] = [...LAYERS, null];
  for (const layer of groups) {
    const idx = tables.map((t, i) => (layerOf(t) === layer ? i : -1)).filter((i) => i >= 0);
    if (!idx.length) continue;
    const sub = idx.map((i) => tables[i]!);
    const names = new Set(sub.flatMap((t) => [key(t), t.name.toLowerCase()]));
    const subRels = rels.filter((r) => names.has(r.parentTable.toLowerCase()) && names.has(r.childTable.toLowerCase()));
    const pos = autoLayout(sub, subRels);
    let maxX = 0;
    idx.forEach((ti, j) => {
      perLayer.set(ti, pos[j]!);
      main[ti] = { x: pos[j]!.x + offset, y: pos[j]!.y };
      maxX = Math.max(maxX, pos[j]!.x);
    });
    offset += maxX + 280 + 240;
  }
  return { main, perLayer };
}

/** Create the Bronze / Silver / Gold submodels with each layer's own layout. */
export async function createLayerSubmodels(diagramId: number, entities: EntityRow[], layerPos: Map<number, { x: number; y: number }>) {
  for (const layer of LAYERS) {
    const members = entities.filter((e) => layerOf(e) === layer);
    const [sm] = await db
      .insert(submodelsTable)
      .values({ diagramId, name: LAYER_INFO[layer].name, definition: LAYER_INFO[layer].definition, layer })
      .returning();
    if (members.length)
      await db.insert(submodelMembersTable).values(
        members.map((e) => {
          const p = layerPos.get(e.id) ?? { x: e.x, y: e.y };
          return { submodelId: sm!.id, entityId: e.id, x: p.x, y: p.y };
        }),
      );
  }
}

/** Put a table into its layer's submodel (used when tables are added after conversion). */
export async function addToLayerSubmodel(diagramId: number, e: EntityRow) {
  const layer = layerOf(e);
  if (!layer) return;
  const [sm] = await db
    .select()
    .from(submodelsTable)
    .where(and(eq(submodelsTable.diagramId, diagramId), eq(submodelsTable.layer, layer)));
  if (!sm) return;
  const [existing] = await db
    .select()
    .from(submodelMembersTable)
    .where(and(eq(submodelMembersTable.submodelId, sm.id), eq(submodelMembersTable.entityId, e.id)));
  if (existing) return;
  await db.insert(submodelMembersTable).values({ submodelId: sm.id, entityId: e.id, x: e.x, y: e.y });
}
