/**
 * Logical -> physical conversion as a durable, stepped job: the logical tables are split into groups of related tables
 * sized to the AI model's limits; each step converts one group (with the whole model as a summary, the decisions so
 * far, the naming and type choices earlier steps made, and a lookup for detail on other tables) and writes its tables
 * into the physical model. A finishing step adds the relationships, layout, submodels, transformations, a cross-step
 * consistency check and a coverage report.
 */
import { and, eq, inArray } from "drizzle-orm";
import {
  db,
  designsTable,
  diagramsTable,
  entitiesTable,
  submodelsTable,
  transformationsTable,
  relationshipsTable,
  type ArchitectJobRow,
  type ArchitectJobStepRow,
  type CoverageGap,
  type EntityRow,
  type TargetRow,
} from "@workspace/db";
import { estimateTokens, requestLimits, type AiUsage } from "./ai";
import {
  architectSystem,
  knowledgePack,
  loadTarget,
  describeGraph,
  resolveSource,
  saveDecisions,
  saveArchitectFindings,
  addMessage,
  findEntity,
  copySubmodels,
  ROLES,
  CARDS,
  type AiDecision,
  type AiFinding,
} from "./architect";
import { loadDiagramGraph, getDiagramRow, stringOptions, listSubmodels } from "./modelStore";
import { persistGraph, autoLayout, setPositions, type GraphTableSpec, type GraphRelSpec } from "./persist";
import { relinkConstraints, clearOutOfSyncCache } from "./compare";
import { runLint } from "./lint";
import { logger } from "./logger";
import { asLayer, createLayerSubmodels, insertTransformations, medallionPositions, resolveAiTransformation, layerOf, type AiTransformation } from "./medallion";
import { createJob, registerJobHandler, startJob, stopJob, runningJob, fingerprint, updateJob, type StepPlan } from "./jobs/engine";
import { batchBy, splitRun, relatedOrder } from "./jobs/split";
import { GraphIndex, LOOKUP_SPEC, answerLookup, askWithLookup, decisionDigest, modelSummary, type Graph } from "./jobs/context";
import { checkConsistency } from "./consistency";

/**
 * At most how many conversion steps run at once after the first. How many actually run is set by the shared limit,
 * which adapts to the AI provider's rate limits (see jobs/pace.ts).
 */
const CONCURRENCY = Math.max(1, Number(process.env["ARCHITECT_STEP_CONCURRENCY"]) || 16);
/** The first step runs alone (later steps follow its choices), so it is kept small to start the side-by-side work sooner. */
const FIRST_STEP_TABLES = 12;

type CompactColumn = [string, string, string?, (string | null)?, (string | null)?];
type StepTable = {
  name: string;
  schema?: string | null;
  layer?: string;
  role?: string;
  definition?: string;
  source?: string | null;
  options?: Record<string, string>;
  columns?: (CompactColumn | { name: string; type: string; pk?: boolean; nullable?: boolean; unique?: boolean; default?: string | null; definition?: string; source?: string | null })[];
  keys?: { name?: string | null; kind?: string; columns?: string[]; expression?: string | null; source?: string | null }[];
};
type StepRel = { parent: string; child: string; identifying?: boolean; cardinality?: string; parentOptional?: boolean; columns?: [string, string][] };
type StepReply = {
  summary?: string;
  approach?: string;
  tables?: StepTable[];
  relationships?: StepRel[];
  decisions?: AiDecision[];
  findings?: AiFinding[];
  transformations?: AiTransformation[];
};
type StepResult = {
  entityIds: number[];
  replies: StepReply[];
  left: CoverageGap[];
  splits: number;
  usage: AiUsage;
};
type ConvState = { names?: Record<string, string>; types?: Record<string, Record<string, number>>; shared?: string[]; approach?: string; summary?: string };
type ConvInput = { logicalDiagramId: number; targetId: string; instructions?: string };

const outWeight = (cols: number, medallion: boolean) => Math.round((70 + cols * 20) * (medallion ? 2.8 : 1));

/** Plan and start a conversion. Returns the job (with its estimate) at once. */
export async function startConversion(opts: { physicalDiagramId: number; logicalDiagramId: number; target: TargetRow; instructions?: string }) {
  const d = (await getDiagramRow(opts.physicalDiagramId))!;
  const logical = await loadDiagramGraph(opts.logicalDiagramId);
  if (!logical.entities.length) {
    await db.update(diagramsTable).set({ status: "failed", statusMessage: "The logical model is empty. Add entities before converting." }).where(eq(diagramsTable.id, d.id));
    return null;
  }
  const medallion = d.architecture === "medallion";
  const limits = await requestLimits();
  const ix = new GraphIndex(logical);
  const subs = await listSubmodels(opts.logicalDiagramId);
  const areaOf = new Map<number, string>();
  for (const s of subs) for (const m of s.members) if (!areaOf.has(m.entityId)) areaOf.set(m.entityId, s.name);
  const ordered = relatedOrder(logical.entities, logical.relationships.map((r) => ({ a: r.parentEntityId, b: r.childEntityId })), (e) => areaOf.get(e.id) ?? "");
  // each step's reply must fit well inside the output limit, and its detail inside a share of the input limit
  const outBudget = Math.max(800, Math.min(Math.round(limits.output * 0.45), 20000));
  const inBudget = Math.max(1500, Math.round(limits.input * 0.3));
  const detail = new Map(ordered.map((e) => [e.id, estimateTokens(describeGraph(ix.sub([e.id])))]));
  const w = (e: EntityRow) => Math.max(outWeight(ix.attrsOf.get(e.id)?.length ?? 0, medallion), Math.round(((detail.get(e.id) ?? 0) * outBudget) / inBudget));
  const [firstBatch = []] = batchBy(ordered, w, Math.round(outBudget / 3), FIRST_STEP_TABLES);
  const batches = ordered.length ? [firstBatch, ...batchBy(ordered.slice(firstBatch.length), w, outBudget, 40)] : [];
  const digestHash = fingerprint(await decisionDigest(opts.logicalDiagramId, 1_000_000));
  // the design style changes what the architect is asked; star schema keeps its earlier fingerprints
  const style = await logicalStyle(opts.logicalDiagramId);
  const steps: StepPlan[] = batches.map((b, i) => ({
    label: `Converting ${b.length === 1 ? b[0]!.name : `${b[0]!.name} and ${b.length - 1} related table${b.length === 2 ? "" : "s"}`} (step ${i + 1} of ${batches.length})`,
    input: { entityIds: b.map((e) => e.id) },
    fingerprint: fingerprint("conversion", opts.target.id, { persona: opts.target.persona, naming: opts.target.namingConventions, types: opts.target.typeMappings }, d.architecture, d.outputFormat, opts.instructions ?? "", describeGraph(ix.sub(b.map((e) => e.id))), digestHash, ...(style && style !== "star" ? [style] : [])),
    weight: b.reduce((a, e) => a + outWeight(ix.attrsOf.get(e.id)?.length ?? 0, medallion), 0),
  }));
  const job = await createJob({
    kind: "conversion",
    modelId: d.modelId,
    diagramId: d.id,
    input: { logicalDiagramId: opts.logicalDiagramId, targetId: opts.target.id, instructions: opts.instructions ?? "" } satisfies ConvInput,
    steps,
    reuseFrom: { modelId: d.modelId, diagramIds: [] },
  });
  await db
    .update(diagramsTable)
    .set({ status: "converting", statusMessage: `The ${opts.target.name} architect is converting ${logical.entities.length} tables in ${steps.length} step${steps.length === 1 ? "" : "s"} (about ${Math.max(1, Math.round(job.estimate.seconds / 60))} min)` })
    .where(eq(diagramsTable.id, d.id));
  void startJob(job.id);
  return job;
}

/** Stop a running conversion: finished steps are kept and pulled together. */
export async function cancelConversion(physicalDiagramId: number): Promise<boolean> {
  const job = await runningJob("conversion", { diagramId: physicalDiagramId });
  if (job) {
    await stopJob(job.id, { wait: false });
    return true;
  }
  const [row] = await db
    .update(diagramsTable)
    .set({ status: "cancelled", statusMessage: "You cancelled the conversion." })
    .where(and(eq(diagramsTable.id, physicalDiagramId), eq(diagramsTable.status, "converting")))
    .returning();
  return !!row;
}

/** The design style of a logical diagram designed from sources (null when drawn by hand). */
async function logicalStyle(logicalDiagramId: number): Promise<string | null> {
  const [row] = await db.select({ style: designsTable.style, designedAt: designsTable.designedAt }).from(designsTable).where(eq(designsTable.diagramId, logicalDiagramId));
  return row?.designedAt ? row.style : null;
}

export function asks(target: TargetRow, dimensional: boolean, medallion: boolean, style: string | null = null) {
  if (style === "oltp") {
    const oltpAsk = `The logical model was designed by the OLTP logical architect as a NORMALIZED (3NF) operational model: its entities, surrogate primary keys, natural keys (unique keys), reference tables, associative entities for many-to-many relationships, relationship optionality and auditing columns are design decisions. Implement it as designed on ${target.name}: one table per logical entity, the surrogate keys as the platform's identity/sequence (or generated) keys, every unique key as a unique constraint, every relationship as a foreign key with the stated nullability, indexes on foreign keys, and defaults for the auditing columns (e.g. created_at / updated_at set to the current time). Do not turn it into a star schema or add facts and dimensions; the Kimball implementation practices do not apply. Change the shape only where the platform requires it, and record a decision when you do.`;
    const medallionOltp = `Build a MEDALLION design with three layers, following the medallion practices above: bronze tables for the source feeds, silver tables that implement the normalized logical model (one silver table per logical entity, reference table and associative entity, with source = the logical entity), and a gold layer of consumption-ready tables built from silver where reporting clearly needs them. Give every table "layer" and use the layer as its schema. Record a transformation for every table.`;
    return `${oltpAsk}${medallion ? `\n${medallionOltp}` : ""}`;
  }
  if (style === "lakehouse") {
    const ask = `The logical model was designed by the Lakehouse logical architect as LAYERED tables: each logical table states its layer in options.zone (raw, cleaned or serving), and cleaned and serving tables state their merge keys (options.mergeKeys), partitioning (options.partitionBy) and history (options.history); serving tables are modeled for the consumers in options.consumers, with facts at their stated grain. These are design decisions. Implement every logical table as designed on ${target.name}: keep its layer (use the layer as the schema name unless medallion layers apply), carry partitionBy into the platform's partitioning (or its sort, distribution or clustering equivalent where the platform has no partitions), keep mergeKeys in the table options and as the (informational where keys are not enforced) primary or unique key, add the history columns SCD2 needs, keep raw tables append-only without keys or relationships, and implement serving facts and dimensions with your Kimball implementation practices. Do not collapse the layers into one or normalize raw tables. Change the shape only where the platform requires it, and record a decision when you do.`;
    const med = `Build a MEDALLION design with three layers, following the medallion practices above, mapped from the logical layers: each logical raw table becomes a BRONZE table, each logical cleaned table a SILVER table (merge load pattern on its merge keys, scd2 where its history says so) and each logical serving table a GOLD table, each with source = the logical table it implements. Give every table "layer" and use the layer as its schema. Record a transformation for every table.`;
    return `${ask}${medallion ? `\n${med}` : ""}`;
  }
  if (style === "datalake") {
    const ask = `The logical model was designed by the Data lake logical architect as file-oriented DATASETS in two zones: each logical table states its zone in options.zone (raw or curated), its file format (options.format), its partitioning (options.partitionBy) and, for raw datasets, schema-on-read notes (options.schemaOnRead). These are design decisions. Implement every dataset as designed on ${target.name}: keep its zone (use the zone as the schema name unless medallion layers apply), raw datasets exactly as the source lands them (source field names, loose types, everything nullable, no keys, no relationships, ingestion columns kept), curated datasets typed with their business key, and carry partitionBy into the platform's partitioning (or its sort, distribution or clustering equivalent where the platform has no partitions). Keep format and the schema-on-read notes in the table options or definition. Do not design a star schema or normalize the datasets; the Kimball implementation practices do not apply. Change the shape only where the platform requires it, and record a decision when you do.`;
    const med = `Build a MEDALLION design with three layers, following the medallion practices above, mapped from the zones: each logical raw dataset becomes a BRONZE table, each curated dataset a SILVER table (source = the logical dataset it implements), and a GOLD layer of consumption-ready tables built from silver only where the demand behind the curated datasets clearly needs them. Give every table "layer" and use the layer as its schema. Record a transformation for every table.`;
    return `${ask}${medallion ? `\n${med}` : ""}`;
  }
  if (style === "timeseries") {
    const ask = `The logical model was designed by the Time series logical architect as MEASUREMENTS keyed by series and time: each logical table states in its options whether it is a measurement, a rollup or a series table (options.tsKind), its time column (options.timeColumn), the tags that identify a series (options.seriesKey, options.tags), its measured fields (options.fields), and for measurements their retention and downsampling, for rollups the measurement they aggregate and their interval. These are design decisions. Implement every table as designed on ${target.name}: one table per measurement, rollup and series table, the time column and series key as the (informational where keys are not enforced) primary key, partitioning, sort or distribution by time (and by a tag where the platform needs a second key), retention and downsampling kept in the table options (and as the platform's retention or lifecycle settings where it has them), rollups as tables (or materialized views where the platform has them) at their interval. Do not design a star schema or normalize the series; the Kimball implementation practices do not apply. Change the shape only where the platform requires it, and record a decision when you do.`;
    const med = `Build a MEDALLION design with three layers, following the medallion practices above: bronze tables for the source feeds as landed, silver tables that implement the measurements and series tables (source = the logical table), and gold tables that implement the rollups. Give every table "layer" and use the layer as its schema. Record a transformation for every table.`;
    return `${ask}${medallion ? `\n${med}` : ""}`;
  }
  if (style === "document" || style === "keyvalue") {
    const ask =
      style === "document"
        ? `The logical model was designed by the Document logical architect as COLLECTIONS of JSON documents: embedded objects and arrays are written as dotted column paths under an Object or Array<Object> column (e.g. shipping_address.city, lines.product_id), referenced collections are linked by relationships, and options.accessPatterns and options.embedding say why. ${target.name} is not a document database, so implement the collections as tables: one table per collection keyed by _id, each embedded object either flattened into prefixed columns or kept as the platform's JSON/struct type, and each embedded array either as the platform's array/JSON type or as a child table keyed by the parent key and a position; choose by the access patterns and record a decision per embedded structure.`
        : `The logical model was designed by the Key-value logical architect as ITEM TYPES: each logical table states its key-value table (options.kvTable), its partition and sort key formats (options.partitionKey, options.sortKey, e.g. CUSTOMER#<customer_id>), the access patterns it serves and its secondary indexes. ${target.name} is not a key-value database, so implement each item type as a table keyed by the attributes its keys are built from (keep the composed pk / sk columns only where consumers need them), the secondary indexes as indexes (or sort keys) on their key attributes where the platform has them, and keep the key formats and access patterns in the table options.`;
    return `${ask} Do not design a star schema; the Kimball implementation practices do not apply. Change the shape only where the platform requires it, and record a decision when you do.${medallion ? `\nBuild a MEDALLION design with three layers, following the medallion practices above: bronze tables for the source feeds as landed, silver tables that implement the logical model (source = the logical table), and gold tables only where the access patterns clearly need consumption-ready tables. Give every table "layer" and use the layer as its schema. Record a transformation for every table.` : ""}`;
  }
  const kimballAsk = dimensional
    ? `The logical model was designed by the Kimball logical architect: its facts, dimensions, bridges, grains, conformed dimensions and history (SCD) choices are design decisions. Implement that Kimball model properly on ${target.name}, whatever that takes on this platform: surrogate key generation, SCD2 columns where the logical model asks for history, Unknown members, the date dimension and role-playing date keys, fact keys and measure types, and the platform's indexing, partitioning or distribution for facts and dimensions. Follow your Kimball implementation practices. Keep every fact at its stated grain and every conformed dimension as one shared table; change the shape only where the platform requires it, and record a decision when you do.`
    : `This logical model has no facts or dimensions (it is normalized). Implement it as designed with physical best practices; do not invent a dimensional design.`;
  const medallionAsk = `Build a MEDALLION design with three layers, following the medallion practices above: bronze tables for the source feeds, silver tables for the cleansed and conformed business entities, and a gold layer that ${dimensional ? "implements the Kimball logical model (one gold table per logical fact, dimension and bridge)" : "holds consumption-ready tables; for this normalized logical model silver has one table per logical entity"}. Give every table "layer" and use the layer as its schema. Record a transformation for every table.`;
  return `${kimballAsk}${medallion ? `\n${medallionAsk}` : ""}`;
}

function carried(state: ConvState): string {
  const out: string[] = [];
  const names = Object.entries(state.names ?? {});
  if (names.length) {
    out.push(`NAMES EARLIER STEPS GAVE (logical -> physical; follow the same naming style)${names.length > 80 ? `, ${names.length} in all, the latest 80` : ""}:`);
    out.push(names.slice(-80).map(([l, p]) => `${l}->${p}`).join(", "));
  }
  const types = Object.entries(state.types ?? {});
  if (types.length) {
    out.push("TYPE MAPPINGS EARLIER STEPS USED (logical type -> physical type; use the same unless the data needs otherwise):");
    out.push(types.map(([l, m]) => `${l} -> ${Object.entries(m).sort((a, b) => b[1] - a[1])[0]![0]}`).join("; "));
  }
  if (state.shared?.length) out.push(`SHARED TABLES ALREADY CREATED (do not create them again; point relationships at them): ${state.shared.join(", ")}`);
  if (state.approach) out.push(`APPROACH CHOSEN IN THE FIRST STEP: ${state.approach}`);
  return out.join("\n");
}

async function runStep(job: ArchitectJobRow, step: ArchitectJobStepRow, signal: AbortSignal, note: (m: string) => Promise<void>): Promise<StepResult> {
  const input = job.input as ConvInput;
  const target = await loadTarget(input.targetId);
  if (!target) throw new Error("The target platform no longer exists.");
  const d = (await getDiagramRow(job.diagramId!))!;
  const logical = await loadDiagramGraph(input.logicalDiagramId);
  const ix = new GraphIndex(logical);
  const medallion = d.architecture === "medallion";
  const dimensional = logical.entities.some((e) => ["fact", "dimension", "bridge"].includes(e.role));
  const style = await logicalStyle(input.logicalDiagramId);
  const limits = await requestLimits();
  const pack = await knowledgePack(target);
  const system = architectSystem(target, pack, d);
  const summary = await modelSummary(input.logicalDiagramId, logical, Math.round(limits.input * 0.15), ix);
  const digest = await decisionDigest(d.id, Math.round(limits.input * 0.1));
  const state = job.state as ConvState;
  const ids = ((step.input as { entityIds?: number[] }).entityIds ?? []).filter((id) => ix.byId.has(id));
  const first = !state.approach;
  const ask = async (part: number[]) => {
    const names = part.map((id) => ix.byId.get(id)!.name);
    const prompt = `Convert part of this LOGICAL model into a PHYSICAL model for ${target.name}. The model is converted in steps; this step converts ONLY the ${part.length} logical table${part.length === 1 ? "" : "s"} listed in detail below. Other tables are converted in other steps with the same rules.

${asks(target, dimensional, medallion, style)}
${input.instructions ? `\nAdditional instructions from the user:\n${input.instructions}\n` : ""}
${summary}

${digest}
${carried(state)}

LOGICAL TABLES TO CONVERT NOW (full detail; tables they relate to are shown with their keys):
${describeGraph(ix.sub(part))}

${LOOKUP_SPEC}

Return JSON:
{
  ${first ? `"approach": "one sentence: normalized vs dimensional and why",\n  "summary": "Markdown message to the user (5-12 lines): the approach and key decisions for the whole model",\n  ` : ""}"tables": [{"name":"physical_name",${medallion ? `"layer":"bronze|silver|gold",` : ""}"schema":"schema or null","role":"entity|fact|dimension|bridge|reference|staging|associative","definition":"short","source":"LogicalEntityName or null if new","options":{},"columns":[["column_name","physical type","flags","LogicalAttribute or LogicalEntity.LogicalAttribute or null","definition (only for new columns with no logical source)"]],"keys":[{"name":"unique name","kind":"ak|ie|check","columns":["col"],"expression":"check only","source":"LogicalEntity.KeyName or null"}]}],
  "relationships": [{"parent":"physical or logical parent table name","child":"physical child table name","identifying":false,"cardinality":"zero-or-more","parentOptional":false,"columns":[["parent_col","child_col"]]}],
  "decisions": [{"object":"table or table.column","title":"short decision","rationale":"why, 1-2 sentences","practice":"practice title or null"}],
  "findings": [{"object":"table or table.column","severity":"info|warning|critical","message":"open question or risk","suggestion":"..."}]${medallion ? `,
  "transformations": [{"name":"short name","from":"source|bronze|silver","to":"bronze|silver|gold","target":"layer.table","sources":["layer.table"],"sourceSystem":"upstream system, source -> bronze only","loadPattern":"append|overwrite|merge|scd2|incremental","logic":"short Markdown","columns":[{"column":"target_col","expression":"Spark SQL"}]}]` : ""}
}
Column flags: "P" primary key, "N" not null, "U" unique, combine as needed (e.g. "PN"); empty for nullable. Every column must be listed, including foreign key columns. Give tables for EVERY logical table listed in detail (${names.join(", ")}), and only those (plus a shared table such as a date dimension when no earlier step created it). Relationships: list those whose child is one of your tables; the parent may be any table in the model (use the physical name if an earlier step gave one, else the logical name). If you set partitionBy on a PostgreSQL table, add the partition column to its primary key and every unique key. Give every key and index a name unique across the model. Carry logical alternate keys, indexes and checks into "keys". Record decisions only for choices that matter (type mappings with precision implications, keys, naming changes, SCD, partitioning); do not repeat decisions already recorded. Only add findings for genuine open questions.${medallion ? " Bronze tables have no relationships. Relationships stay within one layer." : ""}`;
    const r = await askWithLookup<StepReply>({
      system,
      prompt,
      maxOutputTokens: limits.output,
      abortSignal: signal,
      lookup: (req) => answerLookup(ix, (g) => describeGraph(g), req, Math.round(limits.input * 0.2)),
    });
    return { reply: r.value, usage: r.usage };
  };
  const out = await splitRun(ids, (id) => ix.byId.get(id)?.name ?? `#${id}`, ask, { onSplit: (n) => void note(`the reply was too long; retrying in smaller steps of ${n} tables`) });
  const usage = out.results.reduce<AiUsage>((a, r) => ({ inputTokens: (a.inputTokens ?? 0) + (r.usage.inputTokens ?? 0), outputTokens: (a.outputTokens ?? 0) + (r.usage.outputTokens ?? 0) }), { inputTokens: 0, outputTokens: 0 });
  return { entityIds: ids, replies: out.results.map((r) => r.reply), left: out.left, splits: out.splits, usage };
}

function columnSpec(c: NonNullable<StepTable["columns"]>[number]) {
  if (Array.isArray(c)) {
    const [name, type, flags, source, definition] = c;
    const f = String(flags ?? "").toUpperCase();
    return { name: String(name ?? ""), type: String(type ?? "text"), pk: f.includes("P"), nullable: !(f.includes("N") || f.includes("P")), unique: f.includes("U"), default: null as string | null, definition: definition ? String(definition) : "", source: source ? String(source) : null };
  }
  return { name: c.name, type: c.type, pk: !!c.pk, nullable: c.nullable ?? !c.pk, unique: !!c.unique, default: c.default ?? null, definition: c.definition ?? "", source: c.source ?? null };
}

/** Turn a step's tables into specs, resolving column sources against the logical model. */
function tableSpecs(replies: StepReply[], logical: Graph, ix: GraphIndex, medallion: boolean): GraphTableSpec[] {
  const specs: GraphTableSpec[] = [];
  for (const reply of replies) {
    for (const t of reply.tables ?? []) {
      if (!t || typeof t.name !== "string" || !t.name.trim()) continue;
      const src = t.source ? ix.find(t.source) : null;
      const options = stringOptions(t.options);
      const layer = medallion ? (asLayer(t.layer) ?? asLayer(options.layer) ?? asLayer(t.schema)) : null;
      if (layer) options.layer = layer;
      specs.push({
        name: t.name.trim(),
        schemaName: t.schema ?? layer ?? null,
        definition: t.definition ?? src?.definition ?? "",
        role: ROLES.includes(t.role ?? "") ? t.role : "entity",
        options,
        sourceEntityId: src?.id ?? null,
        columns: (t.columns ?? []).map(columnSpec).filter((c) => c.name).map((c) => {
          let sa = null as (typeof logical.attributes)[number] | null;
          if (c.source) {
            const parts = c.source.split(".");
            const se = parts.length > 1 ? ix.find(parts.slice(0, -1).join(".")) : src;
            const an = parts[parts.length - 1]!.toLowerCase();
            sa = se ? (ix.attrsOf.get(se.id) ?? []).find((a) => a.name.toLowerCase() === an) ?? null : null;
          }
          return {
            name: c.name,
            dataType: c.type,
            nullable: c.nullable,
            isPrimaryKey: c.pk,
            isUnique: c.unique,
            defaultValue: c.default,
            definition: c.definition || sa?.definition || "",
            sourceAttributeId: sa?.id ?? null,
            checkExpression: sa?.checkExpression ?? null,
            allowedValues: sa?.allowedValues ?? [],
            domainId: sa?.domainId ?? null,
          };
        }),
        constraints: (t.keys ?? [])
          .filter((k) => k && ["ak", "ie", "check"].includes(k.kind ?? ""))
          .map((k) => ({ name: k.name ?? null, kind: k.kind as "ak" | "ie" | "check", columns: k.columns ?? [], expression: k.expression ?? null, sourceConstraintId: resolveSource(logical, k.source).constraintId })),
      });
    }
  }
  return specs;
}

const keyOf = (t: { name: string; schemaName: string | null }) => (t.schemaName ? `${t.schemaName}.${t.name}` : t.name).toLowerCase();

/** Write a finished step's tables into the physical model. Safe to repeat: the step's own tables are replaced. */
async function applyStep(job: ArchitectJobRow, _step: ArchitectJobStepRow, raw: Record<string, unknown>) {
  const result = raw as unknown as StepResult;
  const input = job.input as ConvInput;
  const d = (await getDiagramRow(job.diagramId!))!;
  const medallion = d.architecture === "medallion";
  const logical = await loadDiagramGraph(input.logicalDiagramId);
  const ix = new GraphIndex(logical);
  const specs = tableSpecs(result.replies, logical, ix, medallion);
  const mine = new Set(result.entityIds);
  const existing = await db.select().from(entitiesTable).where(eq(entitiesTable.diagramId, d.id));
  // this step's tables from an earlier attempt (a crash between writing and marking it written) are replaced
  // only this step's own earlier tables are replaced; a table another step made is never deleted here
  const stale = existing.filter((e) => e.sourceEntityId != null && mine.has(e.sourceEntityId) && specs.some((s) => keyOf(s) === keyOf(e) || s.sourceEntityId === e.sourceEntityId));
  if (stale.length) await db.delete(entitiesTable).where(inArray(entitiesTable.id, stale.map((e) => e.id)));
  const taken = new Set(existing.filter((e) => !stale.includes(e)).map((e) => keyOf(e)));
  // a shared table an earlier step already created is not created twice
  const fresh: GraphTableSpec[] = [];
  for (const s of specs) {
    if (taken.has(keyOf(s))) continue;
    taken.add(keyOf(s));
    fresh.push(s);
  }
  // new tables go below what is there; the finishing step lays the whole model out
  const baseY = existing.length ? Math.max(...existing.map((e) => e.y)) + 400 : 60;
  await persistGraph(d.id, fresh, [], fresh.map((_, i) => ({ x: 60 + (i % 8) * 370, y: baseY + Math.floor(i / 8) * 420 })));
  const g = await loadDiagramGraph(d.id);
  for (const r of result.replies) {
    await saveDecisions(d.id, g, r.decisions);
    await saveArchitectFindings(d.id, g, r.findings);
  }
  // carry the choices forward to later steps
  const state = { ...(job.state as ConvState) };
  const names = { ...(state.names ?? {}) };
  const types: Record<string, Record<string, number>> = JSON.parse(JSON.stringify(state.types ?? {}));
  const shared = new Set(state.shared ?? []);
  const lAttr = new Map(logical.attributes.map((a) => [a.id, a]));
  for (const s of specs) {
    const src = s.sourceEntityId ? ix.byId.get(s.sourceEntityId) : null;
    if (src && (!medallion || s.options?.layer !== "bronze")) names[src.name] = s.schemaName ? `${s.schemaName}.${s.name}` : s.name;
    if (!src) shared.add(s.schemaName ? `${s.schemaName}.${s.name}` : s.name);
    for (const c of s.columns) {
      const la = c.sourceAttributeId ? lAttr.get(c.sourceAttributeId) : null;
      if (!la) continue;
      const k = la.dataType.replace(/\s+/g, " ").trim();
      types[k] = types[k] ?? {};
      types[k]![c.dataType] = (types[k]![c.dataType] ?? 0) + 1;
    }
  }
  const firstReply = result.replies.find((r) => r.approach || r.summary);
  await updateJob(job.id, {
    state: {
      names,
      types,
      shared: [...shared].slice(0, 200),
      approach: state.approach ?? firstReply?.approach ?? "",
      summary: state.summary ?? firstReply?.summary ?? "",
    },
  });
}

/** Find the physical table a relationship end names: a physical name, or a logical name the conversion mapped. */
function endFor(g: Graph, ref: string, logicalIx: GraphIndex, layer: string | null): EntityRow | null {
  const direct = findEntity(g, ref);
  if (direct) return direct;
  const l = logicalIx.find(ref);
  if (!l) return null;
  const cands = g.entities.filter((e) => e.sourceEntityId === l.id);
  return cands.find((e) => layerOf(e) === layer) ?? cands[0] ?? null;
}

async function finish(job: ArchitectJobRow, steps: ArchitectJobStepRow[], how: { stopped: boolean }) {
  const input = job.input as ConvInput;
  const d = (await getDiagramRow(job.diagramId!))!;
  const target = await loadTarget(input.targetId);
  const medallion = d.architecture === "medallion";
  const logical = await loadDiagramGraph(input.logicalDiagramId);
  const lix = new GraphIndex(logical);
  const results = steps.filter((s) => (s.status === "done" || s.status === "reused") && s.result).map((s) => s.result as unknown as StepResult);
  const replies = results.flatMap((r) => r.replies);
  let g = await loadDiagramGraph(d.id);
  const warnings: string[] = [];

  // relationships: what the architect said, then any logical relationship it left out, from column lineage
  const have = new Set(g.relationships.map((r) => `${r.parentEntityId}>${r.childEntityId}`));
  const attrsOf = new GraphIndex(g).attrsOf;
  const rels: { parent: EntityRow; child: EntityRow; spec: GraphRelSpec }[] = [];
  for (const r of replies.flatMap((x) => x.relationships ?? [])) {
    if (!r || typeof r.parent !== "string" || typeof r.child !== "string") continue;
    const child = endFor(g, r.child, lix, null);
    const parent = child ? endFor(g, r.parent, lix, layerOf(child)) : null;
    if (!child || !parent) {
      warnings.push(`Relationship ${r.parent} -> ${r.child} skipped: table not found`);
      continue;
    }
    const k = `${parent.id}>${child.id}`;
    if (have.has(k)) continue;
    have.add(k);
    rels.push({ parent, child, spec: { name: null, parentTable: parent.name, childTable: child.name, parentColumns: (r.columns ?? []).map((c) => c[0]), childColumns: (r.columns ?? []).map((c) => c[1]), identifying: r.identifying, cardinality: CARDS.includes(r.cardinality ?? "") ? r.cardinality : "zero-or-more", parentOptional: r.parentOptional } });
  }
  if (!medallion) {
    for (const lr of logical.relationships) {
      const ps = g.entities.filter((e) => e.sourceEntityId === lr.parentEntityId);
      const cs = g.entities.filter((e) => e.sourceEntityId === lr.childEntityId);
      if (!ps.length || !cs.length || ps.some((p) => cs.some((c) => have.has(`${p.id}>${c.id}`)))) continue;
      const p = ps[0]!;
      const c = cs[0]!;
      const pairs = (lr.columnPairs ?? []).map((x) => [
        (attrsOf.get(p.id) ?? []).find((a) => a.sourceAttributeId === x.parentAttributeId)?.name,
        (attrsOf.get(c.id) ?? []).find((a) => a.sourceAttributeId === x.childAttributeId)?.name,
      ]);
      if (!pairs.length || pairs.some(([a, b]) => !a || !b)) continue;
      have.add(`${p.id}>${c.id}`);
      rels.push({ parent: p, child: c, spec: { name: lr.name, parentTable: p.name, childTable: c.name, parentColumns: pairs.map((x) => x[0]!), childColumns: pairs.map((x) => x[1]!), identifying: lr.identifying, cardinality: lr.cardinality, parentOptional: lr.parentOptional } });
    }
  }
  for (const r of rels) await insertRelationship(d.id, r.parent, r.child, attrsOf, r.spec, warnings);

  // layout, submodels and transformations for the whole model (replacing any from an earlier finish)
  g = await loadDiagramGraph(d.id);
  const gix = new GraphIndex(g);
  const specs: GraphTableSpec[] = g.entities.map((e) => ({ name: e.name, schemaName: e.schemaName, definition: "", options: stringOptions(e.options), columns: (gix.attrsOf.get(e.id) ?? []).map((a) => ({ name: a.name, dataType: "", nullable: true, isPrimaryKey: false, isUnique: false, defaultValue: null, definition: "" })) }));
  const relSpecs: GraphRelSpec[] = g.relationships.map((r) => ({ name: null, parentTable: keyOf(gix.byId.get(r.parentEntityId)!), childTable: keyOf(gix.byId.get(r.childEntityId)!), parentColumns: [], childColumns: [] }));
  await db.delete(submodelsTable).where(eq(submodelsTable.diagramId, d.id));
  let transformCount = 0;
  if (medallion) {
    const layout = medallionPositions(specs, relSpecs);
    await setPositions(g.entities.map((e, i) => ({ id: e.id, ...layout.main[i]! })));
    const byEntity = new Map<number, { x: number; y: number }>();
    g.entities.forEach((e, i) => {
      const p = layout.perLayer.get(i);
      if (p) byEntity.set(e.id, p);
    });
    await createLayerSubmodels(d.id, g.entities, byEntity);
    await db.delete(transformationsTable).where(eq(transformationsTable.diagramId, d.id));
    const rows = replies.flatMap((r) => r.transformations ?? []).filter((t) => t && typeof t === "object").map((t) => resolveAiTransformation(t, (ref) => findEntity(g, ref), warnings));
    await insertTransformations(d.id, rows);
    transformCount = rows.length;
  } else {
    const pos = autoLayout(specs, relSpecs);
    await setPositions(g.entities.map((e, i) => ({ id: e.id, ...pos[i]! })));
  }
  g = await loadDiagramGraph(d.id);
  await copySubmodels(input.logicalDiagramId, d.id, g.entities);

  // coverage: every logical table is in the physical model or listed with the reason
  const covered = new Set(g.entities.map((e) => e.sourceEntityId).filter((x): x is number => x != null));
  const left: CoverageGap[] = [];
  const leftNames = new Set<string>();
  for (const r of results) for (const l of r.left) if (!leftNames.has(l.name)) {
    leftNames.add(l.name);
    left.push(l);
  }
  const notRun = new Set(steps.filter((s) => s.status !== "done" && s.status !== "reused").flatMap((s) => (s.input as { entityIds?: number[] }).entityIds ?? []));
  for (const e of logical.entities) {
    if (covered.has(e.id) || leftNames.has(e.name)) continue;
    leftNames.add(e.name);
    left.push({ name: e.name, reason: notRun.has(e.id) ? (how.stopped ? "Not converted yet: the conversion was stopped before its step" : "Its step did not finish") : "The architect returned no physical table for it" });
  }
  const coverage = {
    unit: "logical tables",
    total: logical.entities.length,
    covered: logical.entities.filter((e) => covered.has(e.id)).length,
    left,
    counts: { "physical tables": g.entities.length, relationships: g.relationships.length, columns: g.attributes.length, steps: steps.length, "steps split after a cut-off reply": results.reduce((a, r) => a + r.splits, 0) },
  };

  const consistency = await checkConsistency(d.id);
  await relinkConstraints(d.id);
  const state = job.state as ConvState;
  const summary =
    (state.summary || `I converted the logical model into ${g.entities.length} tables for ${target?.name ?? "the target"}.`) +
    (state.approach ? `\n\n**Approach:** ${state.approach}` : "") +
    `\n\n**Coverage:** ${coverage.covered} of ${coverage.total} logical tables converted${left.length ? `; ${left.length} not converted (see the coverage report)` : ""}.` +
    (consistency ? `\n\n_The consistency check raised ${consistency} finding${consistency === 1 ? "" : "s"} across the steps._` : "") +
    (warnings.length ? `\n\n_Notes: ${warnings.slice(0, 5).join("; ")}${warnings.length > 5 ? ` (+${warnings.length - 5} more)` : ""}_` : "");
  await addMessage(d.id, "assistant", how.stopped ? `**Stopped.** ${summary}` : summary, [
    `Created ${g.entities.length} tables and ${g.relationships.length} relationships in ${steps.length} step${steps.length === 1 ? "" : "s"}`,
    ...(medallion ? [`Recorded ${transformCount} layer-to-layer transformations`] : []),
  ]);
  return {
    coverage,
    message: how.stopped
      ? `Stopped: ${coverage.covered} of ${coverage.total} logical tables converted. Continue to convert the rest.`
      : left.length
        ? `${coverage.covered} of ${coverage.total} logical tables converted; ${left.length} left out (see coverage).`
        : `All ${coverage.total} logical tables converted.`,
  };
}

async function insertRelationship(diagramId: number, parent: EntityRow, child: EntityRow, attrsOf: Map<number, { id: number; name: string; isPrimaryKey: boolean; nullable: boolean }[]>, r: GraphRelSpec, warnings: string[]) {
  const pAttrs = attrsOf.get(parent.id) ?? [];
  const cAttrs = attrsOf.get(child.id) ?? [];
  const parentCols = r.parentColumns.length ? r.parentColumns : pAttrs.filter((a) => a.isPrimaryKey).map((a) => a.name);
  const childCols = r.childColumns.length ? r.childColumns : parentCols;
  const pairs: { parentAttributeId: number; childAttributeId: number }[] = [];
  for (let k = 0; k < Math.min(parentCols.length, childCols.length); k++) {
    const pa = pAttrs.find((a) => a.name.toLowerCase() === parentCols[k]!.toLowerCase());
    const ca = cAttrs.find((a) => a.name.toLowerCase() === childCols[k]!.toLowerCase());
    if (pa && ca) pairs.push({ parentAttributeId: pa.id, childAttributeId: ca.id });
    else warnings.push(`Relationship ${parent.name} -> ${child.name}: column ${pa ? childCols[k] : parentCols[k]} not found`);
  }
  const childPk = new Set(cAttrs.filter((a) => a.isPrimaryKey).map((a) => a.id));
  await db.insert(relationshipsTable).values({
    diagramId,
    name: r.name ?? `${parent.name}_${child.name}`,
    parentEntityId: parent.id,
    childEntityId: child.id,
    identifying: r.identifying ?? (pairs.length > 0 && pairs.every((p) => childPk.has(p.childAttributeId))),
    cardinality: r.cardinality ?? "zero-or-more",
    parentOptional: r.parentOptional ?? (pairs.length > 0 && pairs.every((p) => cAttrs.find((a) => a.id === p.childAttributeId)?.nullable)),
    columnPairs: pairs,
  });
}

registerJobHandler("conversion", {
  concurrency: CONCURRENCY,
  async run(ctx) {
    await db.update(diagramsTable).set({ status: "converting" }).where(and(eq(diagramsTable.id, ctx.job.diagramId!), inArray(diagramsTable.status, ["ready", "failed", "cancelled"])));
    return (await runStep(ctx.job, ctx.step, ctx.signal, ctx.note)) as unknown as Record<string, unknown>;
  },
  apply: applyStep,
  finish,
  async ended(job, status, message) {
    const d = await getDiagramRow(job.diagramId!);
    if (!d) return;
    const g = await loadDiagramGraph(d.id);
    const ok = status === "done" || (status === "stopped" && g.entities.length > 0);
    await db
      .update(diagramsTable)
      .set(ok ? { status: "ready", statusMessage: status === "done" ? (job.coverage?.left.length ? message : null) : message, lastSyncedAt: new Date() } : { status: status === "stopped" ? "cancelled" : "failed", statusMessage: message })
      .where(eq(diagramsTable.id, d.id));
    clearOutOfSyncCache(d.id);
    if (ok) {
      const target = await loadTarget(d.targetId ?? "");
      await runLint((await getDiagramRow(d.id))!, target?.family ?? null);
    }
    logger.info({ diagramId: d.id, status }, "conversion job ended");
  },
});
