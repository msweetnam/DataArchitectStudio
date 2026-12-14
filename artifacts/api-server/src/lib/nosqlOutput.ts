/**
 * Output of the Time series, Document and Key-value design styles. DDL does not apply to them, so a logical model in
 * one of these styles is exported as a logical description: a JSON Schema per collection (Document), or a JSON
 * description of measurements and rollups (Time series) or of key-value tables, item types, keys and indexes (Key-value).
 */
import type { Graph } from "./generators";
import { columnList } from "./design/zones";
import { tsKindOf } from "./lintStyles";

export type NoSqlStyle = "timeseries" | "document" | "keyvalue";

export const NOSQL_FORMATS: Record<NoSqlStyle, { id: string; label: string; language: string }> = {
  timeseries: { id: "timeseries-json", label: "Time series description (JSON)", language: "json" },
  document: { id: "document-json-schema", label: "JSON Schema per collection", language: "json" },
  keyvalue: { id: "keyvalue-json", label: "Key-value access model (JSON)", language: "json" },
};

/** The NoSQL style a format belongs to, or null for any other format. */
export function nosqlStyleOfFormat(format: string): NoSqlStyle | null {
  return (Object.keys(NOSQL_FORMATS) as NoSqlStyle[]).find((s) => NOSQL_FORMATS[s].id === format) ?? null;
}

export function isNoSqlStyle(style: string | null | undefined): style is NoSqlStyle {
  return style === "timeseries" || style === "document" || style === "keyvalue";
}

type Attr = Graph["attributes"][number];
type Ent = Graph["entities"][number];

const opts = (e: Ent) => (e.options ?? {}) as Record<string, string>;
const colsOf = (g: Graph, e: Ent) => g.attributes.filter((a) => a.entityId === e.id).sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || a.id - b.id);
const byName = (e: Ent[]) => [...e].sort((a, b) => a.name.localeCompare(b.name));
const list = (raw: string | undefined) => (raw ?? "").split(/;|\n/).map((s) => s.trim()).filter(Boolean);
const text = (s: string | null | undefined) => (s?.trim() ? s.trim() : undefined);

/** A logical type as a JSON Schema fragment (without nullability). */
export function jsonSchemaType(logical: string): Record<string, unknown> {
  const t = logical.trim();
  let m: RegExpExecArray | null;
  if (/^(integer|biginteger|bigint|int|smallint|tinyint)$/i.test(t)) return { type: "integer" };
  if ((m = /^(?:string|varchar|char)\s*\(\s*(\d+)\s*\)$/i.exec(t))) return { type: "string", maxLength: Number(m[1]) };
  if (/^(string|text|varchar|char)$/i.test(t)) return { type: "string" };
  if (/^(decimal|numeric|float|double|real|number)/i.test(t)) return { type: "number" };
  if (/^bool/i.test(t)) return { type: "boolean" };
  if (/^date$/i.test(t)) return { type: "string", format: "date" };
  if (/^(datetime|timestamp)/i.test(t)) return { type: "string", format: "date-time" };
  if (/^(uuid|guid)$/i.test(t)) return { type: "string", format: "uuid" };
  if (/^(object|struct|map)$/i.test(t)) return { type: "object" };
  if ((m = /^array\s*<\s*(.+)\s*>$/i.exec(t))) return { type: "array", items: jsonSchemaType(m[1]!) };
  if (/^array$/i.test(t)) return { type: "array" };
  return { "x-logicalType": t };
}

type Node = { attr: Attr | null; schema: Record<string, unknown>; children: Map<string, Node> };

/** Build a JSON Schema object from dotted column paths: `lines` (Array<Object>) and `lines.qty` give an array of objects. */
function documentSchema(cols: Attr[]): Record<string, unknown> {
  const root: Node = { attr: null, schema: { type: "object" }, children: new Map() };
  for (const a of cols) {
    const parts = a.name.split(".");
    let at = root;
    for (const [i, p] of parts.entries()) {
      let n = at.children.get(p);
      if (!n) {
        n = { attr: null, schema: i === parts.length - 1 ? {} : { type: "object" }, children: new Map() };
        at.children.set(p, n);
      }
      if (i === parts.length - 1) {
        n.attr = a;
        n.schema = jsonSchemaType(a.dataType);
      }
      at = n;
    }
  }
  const render = (n: Node): Record<string, unknown> => {
    const s: Record<string, unknown> = { ...n.schema };
    if (n.attr?.definition) s.description = n.attr.definition;
    if (n.children.size) {
      const props: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [k, c] of n.children) {
        props[k] = render(c);
        if (c.attr && !c.attr.nullable) required.push(k);
      }
      const obj: Record<string, unknown> = { type: "object", properties: props, ...(required.length ? { required } : {}), additionalProperties: false };
      if (s.type === "array") {
        s.items = obj;
      } else {
        Object.assign(s, obj);
        delete s["x-logicalType"];
      }
    }
    if (n.attr?.nullable && typeof s.type === "string") s.type = [s.type, "null"];
    return s;
  };
  return render(root);
}

function documentOutput(g: Graph, title: string, warnings: string[]) {
  const ents = new Map(g.entities.map((e) => [e.id, e]));
  const attrs = new Map(g.attributes.map((a) => [a.id, a]));
  const defs: Record<string, unknown> = {};
  for (const e of byName(g.entities)) {
    const o = opts(e);
    defs[e.name] = {
      title: e.name,
      ...(text(e.definition) ? { description: e.definition } : {}),
      ...documentSchema(colsOf(g, e)),
      "x-accessPatterns": list(o.accessPatterns),
      ...(text(o.embedding) ? { "x-embedding": o.embedding!.trim() } : {}),
    };
  }
  const references = g.relationships.flatMap((r) => {
    const p = ents.get(r.parentEntityId);
    const c = ents.get(r.childEntityId);
    if (!p || !c) return [];
    const pairs = (r.columnPairs ?? []).filter((x) => attrs.has(x.parentAttributeId) && attrs.has(x.childAttributeId));
    return pairs.length
      ? pairs.map((x) => ({ from: `${c.name}.${attrs.get(x.childAttributeId)!.name}`, to: `${p.name}.${attrs.get(x.parentAttributeId)!.name}` }))
      : [{ from: c.name, to: p.name }];
  });
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title,
    description: "Logical document model: one schema per collection in $defs. Embedded objects and arrays are nested; references to other collections are listed in x-references.",
    ...(warnings.length ? { "x-warnings": warnings } : {}),
    $defs: defs,
    "x-references": references,
  };
}

function timeseriesOutput(g: Graph, title: string, warnings: string[]) {
  const describe = (e: Ent) => {
    const o = opts(e);
    const cols = colsOf(g, e);
    const time = text(o.timeColumn) ?? cols.find((a) => /^(date|datetime|timestamp)/i.test(a.dataType))?.name;
    const seriesKey = columnList(o.seriesKey);
    const tagNames = columnList(o.tags).length ? columnList(o.tags) : seriesKey;
    const lower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));
    const tagSet = lower(tagNames);
    const fieldNames = columnList(o.fields).length
      ? columnList(o.fields)
      : cols.filter((a) => !tagSet.has(a.name.toLowerCase()) && a.name.toLowerCase() !== time?.toLowerCase()).map((a) => a.name);
    const col = (n: string) => cols.find((a) => a.name.toLowerCase() === n.toLowerCase());
    const shape = (n: string) => ({ name: n, type: col(n)?.dataType ?? null, ...(col(n)?.definition ? { description: col(n)!.definition } : {}) });
    return {
      name: e.name,
      ...(text(e.definition) ? { description: e.definition } : {}),
      timeColumn: time ?? null,
      seriesKey,
      tags: tagNames.map(shape),
      fields: fieldNames.map(shape),
      ...(text(o.interval) ? { interval: o.interval!.trim() } : {}),
    };
  };
  const measurements = byName(g.entities.filter((e) => tsKindOf(e) === "measurement"));
  const rollups = byName(g.entities.filter((e) => tsKindOf(e) === "rollup"));
  const series = byName(g.entities.filter((e) => tsKindOf(e) === "series"));
  return {
    title,
    style: "timeseries",
    description: "Logical time series model: measurements keyed by series (tags) and time, with retention, downsampling and the rollups built from them.",
    ...(warnings.length ? { warnings } : {}),
    measurements: measurements.map((e) => ({
      ...describe(e),
      retention: text(opts(e).retention) ?? null,
      downsampling: text(opts(e).downsampling) ?? null,
      rollups: rollups.filter((r) => opts(r).rollupOf?.trim().toLowerCase() === e.name.toLowerCase()).map((r) => r.name),
    })),
    rollups: rollups.map((e) => ({ ...describe(e), rollupOf: text(opts(e).rollupOf) ?? null })),
    series: series.map((e) => ({
      name: e.name,
      ...(text(e.definition) ? { description: e.definition } : {}),
      key: colsOf(g, e).filter((a) => a.isPrimaryKey).map((a) => a.name),
      attributes: colsOf(g, e).map((a) => ({ name: a.name, type: a.dataType })),
    })),
    unclassified: byName(g.entities.filter((e) => !tsKindOf(e))).map((e) => e.name),
  };
}

function keyvalueOutput(g: Graph, title: string, warnings: string[]) {
  const tables = new Map<string, Ent[]>();
  for (const e of byName(g.entities)) {
    const t = text(opts(e).kvTable) ?? "(no table stated)";
    tables.set(t, [...(tables.get(t) ?? []), e]);
  }
  const keyRole = (o: Record<string, string>, a: Attr) => {
    const n = a.name.toLowerCase();
    if (n === "pk" || n === "partition_key") return "partition";
    if (n === "sk" || n === "sort_key") return "sort";
    if (/^gsi\d*_?pk$|^lsi\d*_?pk$/.test(n)) return "index-partition";
    if (/^gsi\d*_?sk$|^lsi\d*_?sk$/.test(n)) return "index-sort";
    return a.isPrimaryKey ? (o.sortKey ? "key" : "partition") : null;
  };
  return {
    title,
    style: "keyvalue",
    description: "Logical key-value model: item types in key-value tables, with composite partition and sort key formats, the access patterns each serves and secondary indexes.",
    ...(warnings.length ? { warnings } : {}),
    tables: [...tables.entries()].map(([name, ents]) => ({
      name,
      itemTypes: ents.map((e) => {
        const o = opts(e);
        return {
          name: e.name,
          ...(text(e.definition) ? { description: e.definition } : {}),
          partitionKey: text(o.partitionKey) ?? null,
          sortKey: text(o.sortKey) ?? null,
          ...(text(o.keyFormat) ? { keyFormat: o.keyFormat!.trim() } : {}),
          accessPatterns: list(o.accessPatterns),
          secondaryIndexes: list(o.secondaryIndexes),
          attributes: colsOf(g, e).map((a) => ({ name: a.name, type: a.dataType, required: !a.nullable, key: keyRole(o, a), ...(a.definition ? { description: a.definition } : {}) })),
        };
      }),
    })),
    accessPatterns: byName(g.entities).flatMap((e) => list(opts(e).accessPatterns).map((p) => ({ pattern: p, itemType: e.name }))),
  };
}

/** The logical description of a model in a NoSQL design style, as pretty-printed JSON. */
export function nosqlOutput(style: NoSqlStyle, g: Graph, title: string, warnings: string[] = []): string {
  const doc = style === "document" ? documentOutput(g, title, warnings) : style === "timeseries" ? timeseriesOutput(g, title, warnings) : keyvalueOutput(g, title, warnings);
  return `${JSON.stringify(doc, null, 2)}\n`;
}
