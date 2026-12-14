/**
 * Review rules that depend on a logical model's design style. Star schema checks (facts state their grain) run only
 * for Star schema designs; normalization checks run only for OLTP designs. Each style's checks are also the
 * "normalization issues" / star checks shown on the Design page. Lakehouse and Data lake check zones, raw-as-is landing,
 * partitioning, merge keys, history and serving consumers. Time series checks series keys, tags, retention and rollups;
 * Document checks embedded structures (dotted paths) and access patterns; Key-value checks key formats and access patterns.
 */
import type { Graph } from "./generators";
import { columnList, normalizeZone, zonesOf } from "./design/zones";

export type StyleIssue = {
  entityId: number | null;
  attributeId: number | null;
  severity: "info" | "warning" | "critical";
  ruleId: string;
  message: string;
  suggestion: string | null;
};

const AUDIT = /^(created|updated|modified|changed|deleted|inserted)_(at|by|on|date|time|ts)$/i;
const STAR_ROLES = new Set(["fact", "dimension", "bridge"]);

/** Star schema: every fact states its grain. */
export function starIssues(g: Graph): StyleIssue[] {
  const issues: StyleIssue[] = [];
  for (const e of g.entities) {
    if (e.role !== "fact") continue;
    const o = (e.options ?? {}) as Record<string, unknown>;
    if (!String(o.grain ?? "").trim())
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "star-fact-no-grain",
        message: `Fact ${e.name} does not state its grain.`,
        suggestion: "State what one row means (one row per ...) in the table's grain option, or ask the architect to.",
      });
  }
  return issues;
}

/** OLTP (3NF): star roles, repeating groups, entities without a natural key, copied parent attributes, audit columns. */
export function oltpIssues(g: Graph): StyleIssue[] {
  const issues: StyleIssue[] = [];
  const constraints = g.constraints ?? [];
  const colsOf = (id: number) => g.attributes.filter((a) => a.entityId === id);
  const ents = new Map(g.entities.map((e) => [e.id, e]));
  for (const e of g.entities) {
    const cols = colsOf(e.id);
    if (STAR_ROLES.has(e.role ?? ""))
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "oltp-star-role",
        message: `${e.name} is a ${e.role}, which a normalized (OLTP) model does not use.`,
        suggestion: "Make it an entity, a reference table or an associative entity, or redesign the model as a star schema.",
      });
    // repeating groups: phone1, phone2 / address_line_1, address_line_2
    const stems = new Map<string, typeof cols>();
    for (const a of cols) {
      const m = /^(.*?)[_]?(\d+)$/.exec(a.name);
      if (!m || !m[1]) continue;
      const k = m[1].toLowerCase();
      stems.set(k, [...(stems.get(k) ?? []), a]);
    }
    for (const [stem, list] of stems) {
      if (list.length < 3 || /address_line|line/.test(stem)) continue;
      issues.push({
        entityId: e.id, attributeId: list[0]!.id, severity: "warning", ruleId: "oltp-repeating-group",
        message: `${e.name} repeats ${stem} in ${list.map((a) => a.name).join(", ")} (a repeating group).`,
        suggestion: `Move ${stem} into a child entity with one row per value and a foreign key to ${e.name}.`,
      });
    }
    if (e.role === "entity" || e.role === "associative") {
      const pk = cols.filter((a) => a.isPrimaryKey);
      const hasAk = cols.some((a) => a.isUnique && !a.isPrimaryKey) || constraints.some((c) => c.entityId === e.id && c.kind === "ak");
      if (pk.length === 1 && !hasAk)
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "oltp-no-natural-key",
          message: `${e.name} has only its key ${pk[0]!.name}; nothing stops the same ${e.name.replace(/_/g, " ")} being stored twice.`,
          suggestion: e.role === "associative" ? "Add a unique key over the foreign keys it associates." : "Add its natural (business) key as a unique key.",
        });
    }
    if (e.role === "entity" && cols.length && !cols.some((a) => AUDIT.test(a.name)))
      issues.push({
        entityId: e.id, attributeId: null, severity: "info", ruleId: "oltp-no-audit-columns",
        message: `${e.name} has no auditing columns.`,
        suggestion: "Add created_at and updated_at (and created_by / updated_by where users are known).",
      });
  }
  // a child carrying a copy of a parent's non-key attribute (a transitive dependency)
  for (const r of g.relationships) {
    const parent = ents.get(r.parentEntityId);
    const child = ents.get(r.childEntityId);
    if (!parent || !child || parent.id === child.id) continue;
    const fkIds = new Set((r.columnPairs ?? []).map((p) => p.childAttributeId));
    const pcols = colsOf(parent.id).filter((a) => !a.isPrimaryKey && !AUDIT.test(a.name));
    const names = new Map<string, string>();
    for (const a of pcols) {
      names.set(a.name.toLowerCase(), a.name);
      if (!a.name.toLowerCase().startsWith(`${parent.name.toLowerCase()}_`)) names.set(`${parent.name}_${a.name}`.toLowerCase(), a.name);
    }
    for (const a of colsOf(child.id)) {
      if (a.isPrimaryKey || fkIds.has(a.id) || AUDIT.test(a.name)) continue;
      const hit = names.get(a.name.toLowerCase());
      if (!hit || /^(name|code|description|status|type)$/i.test(a.name)) continue;
      issues.push({
        entityId: child.id, attributeId: a.id, severity: "warning", ruleId: "oltp-copied-attribute",
        message: `${child.name}.${a.name} copies ${parent.name}.${hit}, which depends on ${parent.name}'s key, not on ${child.name}'s.`,
        suggestion: `Remove it and read it through the relationship to ${parent.name}, or record why it is kept (e.g. the value at the time of the transaction).`,
      });
    }
  }
  return issues;
}

const INGEST = /^(_ingested_at|_source_file|_source_system|_batch_id|_loaded_at|ingest_date|ingest_ts|_ingest_date|load_date|_updated_at)$/i;
const DATEISH = /(^|_)(date|day|month|year|period)$|_at$|_on$/i;

/** Checks Lakehouse and Data lake share: every table states its zone, raw lands as-is, partition columns exist. */
function zoneIssues(g: Graph, style: "lakehouse" | "datalake"): { issues: StyleIssue[]; zoneOf: Map<number, string | null> } {
  const issues: StyleIssue[] = [];
  const zoneOf = new Map<number, string | null>();
  const zones = zonesOf(style).map((z) => z.id).join(", ");
  const colsOf = (id: number) => g.attributes.filter((a) => a.entityId === id);
  const inRels = new Set(g.relationships.flatMap((r) => [r.parentEntityId, r.childEntityId]));
  const word = style === "lakehouse" ? "layer" : "zone";
  for (const e of g.entities) {
    const o = (e.options ?? {}) as Record<string, string>;
    const zone = normalizeZone(style, o.zone);
    zoneOf.set(e.id, zone);
    const cols = colsOf(e.id);
    if (!zone)
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: `${style}-no-zone`,
        message: `${e.name} does not say which ${word} it belongs to.`,
        suggestion: `Set its zone option to one of: ${zones}.`,
      });
    if (zone === "raw") {
      const l = e.lineage;
      const shaped = cols.filter((a) => (a.lineage?.expression ?? "").trim() && !INGEST.test(a.name));
      const many = (l?.sourceTableIds.length ?? 0) > 1;
      if (shaped.length || many || (l?.joins.length ?? 0) || (l?.filters.length ?? 0))
        issues.push({
          entityId: e.id, attributeId: shaped[0]?.id ?? null, severity: "warning", ruleId: `${style}-raw-reshaped`,
          message: `${e.name} is in the raw ${word} but ${many ? `combines ${l!.sourceTableIds.length} source tables` : l?.joins.length ? "joins source tables" : l?.filters.length ? "filters its source" : `calculates ${shaped.map((a) => a.name).join(", ")}`}; raw data should land as-is.`,
          suggestion: `Land each source table as-is in its own raw table and do the shaping in the ${style === "lakehouse" ? "cleaned layer" : "curated zone"}.`,
        });
      if (inRels.has(e.id) || cols.some((a) => a.isPrimaryKey))
        issues.push({
          entityId: e.id, attributeId: null, severity: "info", ruleId: `${style}-raw-keys`,
          message: `${e.name} is in the raw ${word} but has ${cols.some((a) => a.isPrimaryKey) ? "a primary key" : "relationships"}; raw tables never reject or link rows.`,
          suggestion: `Move keys and relationships to the ${style === "lakehouse" ? "cleaned layer" : "curated zone"}.`,
        });
    }
    const part = columnList(o.partitionBy);
    const names = new Set(cols.map((a) => a.name.toLowerCase()));
    const missing = part.filter((p) => !names.has(p.toLowerCase()));
    if (missing.length)
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: `${style}-partition-column-missing`,
        message: `${e.name} is partitioned by ${missing.join(", ")}, which ${missing.length === 1 ? "is not a column" : "are not columns"} of the table.`,
        suggestion: "Partition by an existing low-cardinality column (a date or month), or clear partitionBy.",
      });
    const keyPart = part.map((p) => cols.find((a) => a.name.toLowerCase() === p.toLowerCase())).filter((a) => a?.isPrimaryKey && !DATEISH.test(a.name));
    if (keyPart.length)
      issues.push({
        entityId: e.id, attributeId: keyPart[0]!.id, severity: "warning", ruleId: `${style}-partition-by-key`,
        message: `${e.name} is partitioned by its key ${keyPart.map((a) => a!.name).join(", ")}, which makes one tiny partition per row.`,
        suggestion: "Partition by a low-cardinality column such as a date or month, or not at all.",
      });
  }
  return { issues, zoneOf };
}

/** Data lake: zones, raw lands as-is with schema-on-read notes and a load-date partition, datasets state a file format. */
export function datalakeIssues(g: Graph): StyleIssue[] {
  const { issues, zoneOf } = zoneIssues(g, "datalake");
  for (const e of g.entities) {
    const o = (e.options ?? {}) as Record<string, string>;
    const zone = zoneOf.get(e.id);
    if (!zone) continue;
    if (!o.format?.trim())
      issues.push({
        entityId: e.id, attributeId: null, severity: "info", ruleId: "datalake-no-format",
        message: `${e.name} does not state its file format.`,
        suggestion: zone === "raw" ? "State the format the files land in (json, csv, parquet...)." : "State the format consumers read (parquet or delta).",
      });
    if (zone === "raw" && !o.schemaOnRead?.trim())
      issues.push({
        entityId: e.id, attributeId: null, severity: "info", ruleId: "datalake-no-schema-on-read",
        message: `${e.name} has no schema-on-read notes.`,
        suggestion: "Say how readers parse and type the files and which fields can drift or arrive late.",
      });
    if (!o.partitionBy?.trim() && (zone === "raw" || g.attributes.some((a) => a.entityId === e.id && DATEISH.test(a.name))))
      issues.push({
        entityId: e.id, attributeId: null, severity: "info", ruleId: "datalake-no-partitioning",
        message: `${e.name} is not partitioned.`,
        suggestion: zone === "raw" ? "Partition raw datasets by load date (ingest_date) so loads can be replayed and pruned." : "Partition by the date or region consumers filter on most, unless the dataset is small.",
      });
  }
  return issues;
}

/** Lakehouse: layers, merge keys on cleaned and serving tables, stated history, serving tables built for a consumer. */
export function lakehouseIssues(g: Graph): StyleIssue[] {
  const { issues, zoneOf } = zoneIssues(g, "lakehouse");
  for (const e of g.entities) {
    const o = (e.options ?? {}) as Record<string, string>;
    const zone = zoneOf.get(e.id);
    if (zone !== "cleaned" && zone !== "serving") continue;
    const cols = g.attributes.filter((a) => a.entityId === e.id);
    const keys = columnList(o.mergeKeys);
    const names = new Set(cols.map((a) => a.name.toLowerCase()));
    if (!keys.length && !cols.some((a) => a.isPrimaryKey))
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "lakehouse-no-merge-key",
        message: `${e.name} has no merge key, so loads cannot upsert it without duplicating rows.`,
        suggestion: "State the business key columns in the mergeKeys option (and as the primary key).",
      });
    const missing = keys.filter((k) => !names.has(k.toLowerCase()));
    if (missing.length)
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "lakehouse-merge-key-missing",
        message: `${e.name} merges on ${missing.join(", ")}, which ${missing.length === 1 ? "is not a column" : "are not columns"} of the table.`,
        suggestion: "Point mergeKeys at existing columns.",
      });
    if (zone === "cleaned" && !o.history?.trim())
      issues.push({
        entityId: e.id, attributeId: null, severity: "info", ruleId: "lakehouse-no-history",
        message: `${e.name} does not say what history it keeps.`,
        suggestion: "Set history to none (latest only), scd2 (versions with effective dates) or append (every load kept).",
      });
    if (/^scd2$/i.test(o.history?.trim() ?? "") && !["effective_from", "effective_to"].every((c) => names.has(c)))
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "lakehouse-scd2-columns",
        message: `${e.name} keeps SCD2 history but lacks effective_from / effective_to.`,
        suggestion: "Add effective_from, effective_to and is_current, and include effective_from in the merge keys.",
      });
    if (zone === "serving") {
      const serves = (e.lineage?.demandItemIds.length ?? 0) > 0 || cols.some((a) => (a.lineage?.demandItemIds.length ?? 0) > 0);
      if (!serves && !o.consumers?.trim())
        issues.push({
          entityId: e.id, attributeId: null, severity: "info", ruleId: "lakehouse-serving-no-consumer",
          message: `${e.name} is in the serving layer but serves no demand and names no consumer.`,
          suggestion: "Say who reads it in the consumers option, or move it to the cleaned layer.",
        });
      if (e.role === "fact" && !o.grain?.trim())
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "lakehouse-fact-no-grain",
          message: `Fact ${e.name} does not state its grain.`,
          suggestion: "State what one row means (one row per ...) in the table's grain option.",
        });
    }
  }
  return issues;
}

const opt = (e: { options?: unknown }) => (e.options ?? {}) as Record<string, string>;
const issue = (entityId: number, attributeId: number | null, severity: StyleIssue["severity"], ruleId: string, message: string, suggestion: string | null): StyleIssue => ({ entityId, attributeId, severity, ruleId, message, suggestion });
const TIME_TYPE = /^(date|datetime|timestamp)/i;
const NOT_TAG_TYPE = /^(decimal|numeric|float|double|real|datetime|timestamp|date\b|text|uuid)/i;

/** The kind of a time series table: measurement, rollup or series (from options.tsKind, else from the role). */
export function tsKindOf(e: { role?: string | null; options?: unknown }): "measurement" | "rollup" | "series" | null {
  const k = (opt(e).tsKind ?? "").trim().toLowerCase();
  if (k === "measurement" || k === "rollup" || k === "series") return k;
  if (opt(e).rollupOf?.trim()) return "rollup";
  return null;
}

/** Time series: kind, time column, series key, tags that cannot be tags, fields, retention, downsampling and rollups. */
export function timeseriesIssues(g: Graph): StyleIssue[] {
  const issues: StyleIssue[] = [];
  const names = new Set(g.entities.map((e) => e.name.toLowerCase()));
  for (const e of g.entities) {
    const o = opt(e);
    const kind = tsKindOf(e);
    const cols = g.attributes.filter((a) => a.entityId === e.id);
    const col = (n: string) => cols.find((a) => a.name.toLowerCase() === n.toLowerCase());
    if (!kind) {
      issues.push(issue(e.id, null, "warning", "ts-no-kind", `${e.name} does not say whether it is a measurement, a rollup or a series table.`, "Set its tsKind option to measurement, rollup or series."));
      continue;
    }
    if (kind === "series") continue;
    const time = o.timeColumn?.trim();
    const tc = time ? col(time) : undefined;
    if (!time) issues.push(issue(e.id, null, "warning", "ts-no-time-column", `${e.name} does not name its time column.`, "Set the timeColumn option to the DateTime column each point is stamped with."));
    else if (!tc) issues.push(issue(e.id, null, "warning", "ts-time-column-missing", `${e.name} is stamped by ${time}, which is not a column of the table.`, "Point timeColumn at an existing DateTime column."));
    else if (!TIME_TYPE.test(tc.dataType)) issues.push(issue(e.id, tc.id, "warning", "ts-time-column-type", `${e.name}.${tc.name} is the time column but is ${tc.dataType}.`, "Make it DateTime."));
    const key = columnList(o.seriesKey);
    if (!key.length) issues.push(issue(e.id, null, "warning", "ts-no-series-key", `${e.name} does not say which tags identify a series.`, "Set the seriesKey option to the tag columns that identify one series (e.g. host, region)."));
    const missing = [...key, ...columnList(o.tags), ...columnList(o.fields)].filter((n) => !col(n));
    if (missing.length) issues.push(issue(e.id, null, "warning", "ts-column-missing", `${e.name} lists ${[...new Set(missing)].join(", ")} as tags, series key or fields, but ${missing.length === 1 ? "it is not a column" : "they are not columns"} of the table.`, "List existing columns, or add them."));
    for (const n of new Set([...key, ...columnList(o.tags)])) {
      const a = col(n);
      if (a && (NOT_TAG_TYPE.test(a.dataType) || /(^|_)(uuid|guid)$/i.test(a.name)))
        issues.push(issue(e.id, a.id, "warning", "ts-tag-high-cardinality", `${e.name}.${a.name} is a tag but holds ${a.dataType} values, which makes almost every point its own series.`, "Keep it as a field, or move it to a series table; tags are low-cardinality strings."));
    }
    if (!columnList(o.fields).length) issues.push(issue(e.id, null, "info", "ts-no-fields", `${e.name} does not list its fields (the measured values).`, "Set the fields option to the value columns."));
    if (kind === "measurement") {
      if (!o.retention?.trim()) issues.push(issue(e.id, null, "warning", "ts-no-retention", `${e.name} does not say how long its points are kept.`, "Set the retention option (e.g. 30 days) from what the demand still reads."));
      if (!o.downsampling?.trim()) issues.push(issue(e.id, null, "info", "ts-no-downsampling", `${e.name} does not say how its points are downsampled.`, "Say when and to what interval points are aggregated (e.g. after 7 days to 1h averages), or that they are not."));
    } else {
      const of = o.rollupOf?.trim();
      if (!of) issues.push(issue(e.id, null, "warning", "ts-rollup-no-source", `Rollup ${e.name} does not say which measurement it aggregates.`, "Set the rollupOf option to the measurement."));
      else if (!names.has(of.toLowerCase())) issues.push(issue(e.id, null, "warning", "ts-rollup-source-missing", `Rollup ${e.name} aggregates ${of}, which is not a table of the model.`, "Point rollupOf at a measurement of the model."));
      if (!o.interval?.trim()) issues.push(issue(e.id, null, "warning", "ts-rollup-no-interval", `Rollup ${e.name} does not state its interval.`, "Set the interval option (e.g. 1h, 1d)."));
      const serves = (e.lineage?.demandItemIds.length ?? 0) > 0 || cols.some((a) => (a.lineage?.demandItemIds.length ?? 0) > 0);
      if (!serves) issues.push(issue(e.id, null, "info", "ts-rollup-no-demand", `Rollup ${e.name} serves no demand item.`, "Link it to the report or dashboard that reads it, or drop it."));
    }
  }
  return issues;
}

const STRUCT = /^(object|array\s*<\s*object\s*>|array<.*>|array|map|struct)/i;

/** Document: embedded members need an Object/Array parent, structures need members, collections state access patterns. */
export function documentIssues(g: Graph): StyleIssue[] {
  const issues: StyleIssue[] = [];
  const collections = new Set(g.entities.flatMap((e) => [e.name.toLowerCase(), e.name.toLowerCase().replace(/s$/, "")]));
  for (const e of g.entities) {
    const o = opt(e);
    const cols = g.attributes.filter((a) => a.entityId === e.id);
    const byName = new Map(cols.map((a) => [a.name.toLowerCase(), a]));
    if (!o.accessPatterns?.trim())
      issues.push(issue(e.id, null, "warning", "doc-no-access-patterns", `${e.name} does not say which access patterns it serves.`, "Set the accessPatterns option to the reads and writes the collection is shaped for."));
    for (const a of cols) {
      const n = a.name.toLowerCase();
      if (n.includes(".")) {
        const parent = n.slice(0, n.lastIndexOf("."));
        const p = byName.get(parent);
        if (!p) issues.push(issue(e.id, a.id, "warning", "doc-orphan-member", `${e.name}.${a.name} is embedded in ${parent}, which is not a field of the collection.`, `Add ${parent} as an Object (or Array<Object>) field.`));
        else if (!/^(object|array|map|struct)/i.test(p.dataType)) issues.push(issue(e.id, p.id, "warning", "doc-parent-not-structure", `${e.name}.${p.name} has embedded fields but is ${p.dataType}.`, "Make it Object for an embedded object or Array<Object> for an embedded array."));
      }
      if (/^(object|array\s*<\s*object\s*>|struct)/i.test(a.dataType) && !cols.some((c) => c.name.toLowerCase().startsWith(`${n}.`)))
        issues.push(issue(e.id, a.id, "info", "doc-empty-structure", `${e.name}.${a.name} is ${a.dataType} but lists none of its fields.`, `Add its fields as ${a.name}.<field>.`));
      if (/^array/i.test(a.dataType)) {
        const last = n.split(".").at(-1)!;
        if (collections.has(last) && last !== e.name.toLowerCase())
          issues.push(issue(e.id, a.id, "warning", "doc-array-also-collection", `${e.name}.${a.name} embeds ${last}, which is also its own collection; the embedded copies drift and the array can grow without limit.`, "Reference the collection (an array of ids) or embed only a bounded summary, and record why."));
      }
    }
    if (!o.embedding?.trim() && cols.some((a) => STRUCT.test(a.dataType)))
      issues.push(issue(e.id, null, "info", "doc-no-embedding-rationale", `${e.name} embeds structures but does not say why.`, "Set the embedding option: what is embedded and what is referenced, from the access patterns."));
  }
  return issues;
}

/** Placeholders of a composite key format: `CUSTOMER#<customer_id>#<order_date>` gives customer_id, order_date. */
export function keyPlaceholders(format: string | null | undefined): string[] {
  return [...(format ?? "").matchAll(/<\s*([A-Za-z_][A-Za-z0-9_.]*)\s*>|\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}/g)].map((m) => (m[1] ?? m[2])!);
}

const HOT = /(^|_)(status|state|type|kind|category|flag|date|day|month|year|country)$/i;

/** Key-value: partition key and its format, attributes the keys are built from, access patterns, hot partitions. */
export function keyvalueIssues(g: Graph): StyleIssue[] {
  const issues: StyleIssue[] = [];
  for (const e of g.entities) {
    const o = opt(e);
    const cols = g.attributes.filter((a) => a.entityId === e.id);
    const names = new Set(cols.map((a) => a.name.toLowerCase()));
    const pk = o.partitionKey?.trim();
    if (!pk) issues.push(issue(e.id, null, "warning", "kv-no-partition-key", `${e.name} does not state its partition key.`, "Set the partitionKey option to its key format (e.g. CUSTOMER#<customer_id>)."));
    for (const [label, f] of [["partition key", pk], ["sort key", o.sortKey?.trim()]] as const) {
      const missing = keyPlaceholders(f).filter((n) => !names.has(n.toLowerCase()));
      if (missing.length)
        issues.push(issue(e.id, null, "warning", "kv-key-attribute-missing", `The ${label} of ${e.name} (${f}) is built from ${missing.join(", ")}, which ${missing.length === 1 ? "is not an attribute" : "are not attributes"} of the item.`, "Keep the attributes a key is built from on the item, or fix the key format."));
    }
    if (pk) {
      const parts = keyPlaceholders(pk);
      if (!parts.length) issues.push(issue(e.id, null, "warning", "kv-constant-partition-key", `Every ${e.name} item has the partition key ${pk}, so they all land in one partition.`, "Build the partition key from an attribute with many values (e.g. <customer_id>)."));
      else if (parts.every((p) => HOT.test(p))) issues.push(issue(e.id, null, "warning", "kv-hot-partition", `The partition key of ${e.name} (${pk}) has only a few distinct values, so busy patterns hit a few hot partitions.`, "Add a high-cardinality part (an id) or a shard suffix, and serve the pattern from a secondary index."));
    }
    if (!o.accessPatterns?.trim())
      issues.push(issue(e.id, null, "warning", "kv-no-access-patterns", `${e.name} does not say which access patterns it serves.`, "Set the accessPatterns option: each pattern and how it is served (key lookup, range on the sort key, index)."));
    if (!o.kvTable?.trim()) issues.push(issue(e.id, null, "info", "kv-no-table", `${e.name} does not say which key-value table it lives in.`, "Set the kvTable option."));
  }
  return issues;
}

/** The checks of a design style. */
export function styleIssues(g: Graph, style: string | null | undefined): StyleIssue[] {
  if (style === "oltp") return oltpIssues(g);
  if (style === "lakehouse") return lakehouseIssues(g);
  if (style === "datalake") return datalakeIssues(g);
  if (style === "timeseries") return timeseriesIssues(g);
  if (style === "document") return documentIssues(g);
  if (style === "keyvalue") return keyvalueIssues(g);
  if (style === "star") return starIssues(g);
  return [];
}
