/**
 * Review rules that depend on a logical model's design style. Star schema checks (facts state their grain) run only
 * for Star schema designs; normalization checks run only for OLTP designs. Each style's checks are also the
 * "normalization issues" / star checks shown on the Design page. Lakehouse and Data lake check zones, raw-as-is landing,
 * partitioning, merge keys, history and serving consumers.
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

/** The checks of a design style. */
export function styleIssues(g: Graph, style: string | null | undefined): StyleIssue[] {
  if (style === "oltp") return oltpIssues(g);
  if (style === "lakehouse") return lakehouseIssues(g);
  if (style === "datalake") return datalakeIssues(g);
  if (style === "star") return starIssues(g);
  return [];
}
