/**
 * Compare a physical diagram with its logical source diagram.
 *
 * Matching: manual pairs first, then lineage (source ids recorded at conversion/sync), then normalized names
 * (and, for keys/indexes, the same column set).
 *
 * Expected vs real drift: a property difference is "expected" when neither side changed that property since the
 * last conversion or sync of that object (the architect made the difference on purpose), or when the difference is
 * only a naming-convention or type-mapping difference. Physical-only objects that existed at conversion (audit
 * columns, surrogate keys, date dimensions, indexes) are expected too.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  diagramsTable,
  changesTable,
  constraintsTable,
  attributesTable,
  entitiesTable,
  targetsTable,
  type DiagramRow,
  type EntityRow,
  type AttributeRow,
  type RelationshipRow,
  type ConstraintRow,
  type ChangeRow,
  type SyncState,
  type SyncPair,
  type TypeMappingRow,
} from "@workspace/db";
import { loadDiagramGraph, getDiagramRow, listDomains } from "./modelStore";
import { layerOf, type Layer } from "./medallion";

export type Graph = Awaited<ReturnType<typeof loadDiagramGraph>>;
export type DiffKind = "entity" | "attribute" | "relationship" | "constraint";
export type DiffStatus = "only_logical" | "only_physical" | "changed";
export type MatchedBy = "lineage" | "name" | "pair" | "columns" | "endpoints";
type ChangedOn = "logical" | "physical" | "both" | "none";

export type DiffProp = {
  prop: string;
  label: string;
  logical: string | null;
  physical: string | null;
  expected: boolean;
  changedOn: ChangedOn;
};

export type DiffSideRef = { id: number; name: string; entityName: string | null; detail: string };

export type DiffItem = {
  key: string;
  kind: DiffKind;
  status: DiffStatus;
  expected: boolean;
  expectedReason: string | null;
  ignored: boolean;
  origin: ChangedOn;
  matchedBy: MatchedBy | null;
  logicalEntityId: number | null;
  physicalEntityId: number | null;
  logical: DiffSideRef | null;
  physical: DiffSideRef | null;
  props: DiffProp[];
};

export class CompareError extends Error {}

// ---------------- names ----------------

export function snake(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase()
    .replace(/^_+|_+$/g, "");
}

export function singular(s: string): string {
  if (/ies$/.test(s)) return s.slice(0, -3) + "y";
  if (/(sses|xes|ches|shes|zes)$/.test(s)) return s.slice(0, -2);
  if (/s$/.test(s) && !/(ss|us|is)$/.test(s)) return s.slice(0, -1);
  return s;
}

export const TABLE_PREFIX = /^(dim|fact|fct|stg|ref|brg|bridge|tbl|lkp|lookup)_/;

export function normEntity(name: string): string {
  const last = name.split(".").pop() ?? name;
  return singular(snake(last).replace(TABLE_PREFIX, "")).replace(/_/g, "");
}

export function normAttr(name: string): string {
  return snake(name).replace(/^(is|has)_/, "").replace(/_/g, "");
}

// ---------------- types ----------------

type TypeClass = { cls: string; size: number; params: number[] };

export function stripIdentity(t: string): string {
  return t
    .replace(/\s+generated\s+(always|by\s+default)\s+as\s+identity(\s*\([^)]*\))?/i, "")
    .replace(/\s+identity(\s*\(\s*\d+\s*,\s*\d+\s*\))?/i, "")
    .replace(/\s+(not\s+null|null|primary\s+key)$/i, "")
    .trim();
}

export function typeClass(raw: string): TypeClass {
  const t = stripIdentity(raw).toLowerCase();
  const m = t.match(/^([a-z ]+?)\s*(?:\(([^)]*)\))?$/);
  const base = (m?.[1] ?? t).trim();
  const params = (m?.[2] ?? "")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const big = (x: string) => /max/.test(x);
  if (/^(tinyint|smallint|int2|smallinteger)$/.test(base)) return { cls: "int", size: 2, params };
  if (/^(int|integer|int4|mediumint|serial)$/.test(base)) return { cls: "int", size: 4, params };
  if (/^(bigint|int8|biginteger|bigserial|long)$/.test(base)) return { cls: "int", size: 8, params };
  if (/^(decimal|numeric|number|money|smallmoney|currency)$/.test(base)) return { cls: "decimal", size: 0, params };
  if (/^(float|double|double precision|real|float4|float8)$/.test(base)) return { cls: "float", size: 0, params };
  if (/^(varchar|nvarchar|char|nchar|character varying|character|string|varchar2|nvarchar2)$/.test(base))
    return { cls: params.length || /^(varchar|nvarchar|char|nchar)$/.test(base) ? "string" : "text", size: 0, params: big(t) ? [] : params };
  if (/^(text|clob|ntext|longtext|mediumtext)$/.test(base)) return { cls: "text", size: 0, params: [] };
  if (/^(bool|boolean|bit)$/.test(base)) return { cls: "bool", size: 0, params };
  if (/^date$/.test(base)) return { cls: "date", size: 0, params };
  if (/^(timestamp|timestamptz|datetime|datetime2|datetimeoffset|smalldatetime|timestamp with time zone|timestamp without time zone)$/.test(base))
    return { cls: "datetime", size: 0, params: [] };
  if (/^(time|timetz|time with time zone)$/.test(base)) return { cls: "time", size: 0, params };
  if (/^(uuid|guid|uniqueidentifier)$/.test(base)) return { cls: "uuid", size: 0, params };
  if (/^(json|jsonb|document|variant|super)$/.test(base)) return { cls: "json", size: 0, params };
  if (/^(binary|varbinary|varbyte|binary varying|bytea|blob|image)$/.test(base)) return { cls: "binary", size: 0, params };
  return { cls: base, size: 0, params };
}

/** Whether a physical type can hold everything the logical type allows (same family, no narrowing). */
export function typesCompatible(logical: string, physical: string): boolean {
  const l = typeClass(logical);
  const p = typeClass(physical);
  if (l.cls === p.cls) {
    if (l.cls === "int") return p.size >= l.size;
    if (l.cls === "string") return !p.params.length || !l.params.length || p.params[0]! >= l.params[0]!;
    if (l.cls === "decimal") return !l.params.length || (p.params[0] === l.params[0] && (p.params[1] ?? 0) === (l.params[1] ?? 0));
    return true;
  }
  if (l.cls === "string" && p.cls === "text") return true; // unbounded string (Postgres text, Spark STRING)
  if (l.cls === "text" && p.cls === "string" && (p.params[0] ?? 0) >= 65535) return true; // Redshift's longest VARCHAR
  if (l.cls === "uuid" && (p.cls === "text" || p.cls === "string")) return true;
  if (l.cls === "int" && p.cls === "decimal" && (p.params[1] ?? 0) === 0) return true;
  return false;
}

// ---------------- context ----------------

export type CompareContext = {
  logicalRow: DiagramRow;
  physicalRow: DiagramRow;
  L: Graph;
  P: Graph;
  family: string;
  warehouse: boolean;
  typeMappings: TypeMappingRow[];
  state: SyncState;
  domainNames: Map<number, string>;
  baseline: Date;
  changedL: Map<string, Set<string>>;
  changedP: Map<string, Set<string>>;
  deletedP: ChangeRow[];
  /** Medallion only: the layer compared against the logical model. */
  mirrorLayer: Layer | null;
};

const FIELD_ALIAS: Record<string, string> = { attributeIds: "columns" };

function fieldDiff(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): string[] {
  if (!before || !after) return ["*"];
  const out: string[] = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) out.push(FIELD_ALIAS[k] ?? k);
  }
  return out;
}

export function markKey(side: "L" | "P", type: string, id: number) {
  return `${side}:${type}:${id}`;
}

/** The part of a graph that belongs to one medallion layer (tables, their columns/keys, and relationships inside the layer). */
export function layerSubgraph(g: Graph, layer: Layer): Graph {
  const entities = g.entities.filter((e) => layerOf(e) === layer);
  const ids = new Set(entities.map((e) => e.id));
  return {
    entities,
    attributes: g.attributes.filter((a) => ids.has(a.entityId)),
    relationships: g.relationships.filter((r) => ids.has(r.parentEntityId) && ids.has(r.childEntityId)),
    constraints: g.constraints.filter((c) => ids.has(c.entityId)),
  };
}

/** The medallion layer that implements the logical model: the one with the most tables traced to logical entities (silver on a tie). */
export function mirrorLayerOf(P: Graph, L: Graph): Layer {
  const logicalIds = new Set(L.entities.map((e) => e.id));
  const count = (layer: Layer) => P.entities.filter((e) => layerOf(e) === layer && e.sourceEntityId && logicalIds.has(e.sourceEntityId)).length;
  return count("gold") > count("silver") ? "gold" : "silver";
}

export async function loadCompareContext(physicalDiagramId: number): Promise<CompareContext> {
  const physicalRow = await getDiagramRow(physicalDiagramId);
  if (!physicalRow) throw new CompareError("Diagram not found");
  if (physicalRow.kind !== "physical" || !physicalRow.sourceDiagramId)
    throw new CompareError("Compare works on a physical diagram generated from a logical model.");
  // "updating" is the background update from the logical model, which compares and pushes itself; routes refuse user pushes meanwhile.
  if (physicalRow.status !== "ready" && physicalRow.status !== "updating") throw new CompareError("The physical model is not ready yet.");
  const logicalRow = await getDiagramRow(physicalRow.sourceDiagramId);
  if (!logicalRow) throw new CompareError("The logical source diagram no longer exists.");
  const [L, fullP] = await Promise.all([loadDiagramGraph(logicalRow.id), loadDiagramGraph(physicalRow.id)]);
  // Medallion: one layer implements the logical model (gold for a Kimball logical model, silver for older 3NF
  // conversions); the other layers are derived through transformations and are not compared.
  const mirrorLayer = physicalRow.architecture === "medallion" ? mirrorLayerOf(fullP, L) : null;
  const P = mirrorLayer ? layerSubgraph(fullP, mirrorLayer) : fullP;
  const [target] = physicalRow.targetId ? await db.select().from(targetsTable).where(eq(targetsTable.id, physicalRow.targetId)) : [];
  const domains = await listDomains(physicalRow.modelId);
  const state = (physicalRow.syncState ?? {}) as SyncState;
  const baseline = physicalRow.lastSyncedAt ?? physicalRow.createdAt;

  const rows = await db
    .select()
    .from(changesTable)
    .where(
      and(
        inArray(changesTable.diagramId, [logicalRow.id, physicalRow.id]),
        sql`${changesTable.createdAt} > ${baseline.toISOString()}`,
        // Undone edits no longer exist and undo rows only restore an earlier state; import/system rows are not user drift.
        eq(changesTable.undone, false),
        sql`${changesTable.action} <> 'undo'`,
        sql`${changesTable.actor} not in ('import', 'system')`,
      ),
    );
  const changedL = new Map<string, Set<string>>();
  const changedP = new Map<string, Set<string>>();
  const deletedP: ChangeRow[] = [];
  const lAttrIds = new Set(L.attributes.map((a) => a.id));
  const marks = state.marks ?? {};
  const add = (side: "L" | "P", type: string, id: number | null, fields: string[], at: Date) => {
    if (!id) return;
    const mark = marks[markKey(side, type, id)];
    if (mark && new Date(mark) >= at) return;
    const m = side === "L" ? changedL : changedP;
    const k = `${type}:${id}`;
    if (!m.has(k)) m.set(k, new Set());
    for (const f of fields) m.get(k)!.add(f);
  };
  for (const c of rows) {
    const side = c.diagramId === logicalRow.id ? "L" : "P";
    const before = (c.before ?? {}) as Record<string, unknown>;
    const after = (c.after ?? {}) as Record<string, unknown>;
    const t = c.objectType;
    if (t === "domain") {
      for (const a of (before.boundAttributes ?? []) as AttributeRow[]) add(lAttrIds.has(a.id) ? "L" : "P", "attribute", a.id, ["*"], c.createdAt);
      continue;
    }
    if (c.action === "update") {
      add(side, t, c.objectId, fieldDiff(before[t] as Record<string, unknown>, after[t] as Record<string, unknown>), c.createdAt);
    } else {
      add(side, t, c.objectId, ["*"], c.createdAt);
      if (side === "P" && c.action === "delete") deletedP.push(c);
    }
    for (const a of (after.createdAttributes ?? []) as AttributeRow[]) add(side, "attribute", a.id, ["*"], c.createdAt);
    if (t === "attribute" && c.action === "delete")
      for (const k of (before.constraints ?? []) as ConstraintRow[]) add(side, "constraint", k.id, ["columns"], c.createdAt);
  }

  const fmt = physicalRow.outputFormat ?? "";
  return {
    logicalRow,
    physicalRow,
    L,
    P,
    family: target?.family ?? "generic",
    warehouse: /warehouse/.test(fmt),
    typeMappings: target?.typeMappings ?? [],
    state,
    domainNames: new Map(domains.map((d) => [d.id, d.name])),
    baseline,
    changedL,
    changedP,
    deletedP,
    mirrorLayer,
  };
}

// ---------------- matching ----------------

type Match = { L: number; P: number; by: MatchedBy };

/** "Never pair these two" choices, as a set per state (looked up once per candidate pair, so it must be cheap). */
const unpairedCache = new WeakMap<SyncState, Set<string>>();
function isUnpaired(state: SyncState, kind: SyncPair["kind"], l: number, p: number) {
  let set = unpairedCache.get(state);
  if (!set) {
    set = new Set((state.pairs ?? []).filter((x) => x.unpaired).map((x) => `${x.kind}:${x.logicalId}:${x.physicalId}`));
    unpairedCache.set(state, set);
  }
  return set.size > 0 && set.has(`${kind}:${l}:${p}`);
}

/** Group rows by a key (keeps the original order inside each group). */
function groupBy<T>(rows: T[], key: (t: T) => number): Map<number, T[]> {
  const m = new Map<number, T[]>();
  for (const r of rows) {
    const k = key(r);
    const l = m.get(k);
    if (l) l.push(r);
    else m.set(k, [r]);
  }
  return m;
}

function matchList<LT extends { id: number }, PT extends { id: number }>(opts: {
  kind: SyncPair["kind"];
  state: SyncState;
  Ls: LT[];
  Ps: PT[];
  lineage: (p: PT) => number | null;
  normL: (l: LT) => string;
  normP: (p: PT) => string;
  sameColumns?: (l: LT, p: PT) => boolean;
}) {
  const { kind, state } = opts;
  const matches: Match[] = [];
  const usedL = new Set<number>();
  const usedP = new Set<number>();
  const lIds = new Set(opts.Ls.map((l) => l.id));
  const pIds = new Set(opts.Ps.map((p) => p.id));
  const take = (l: number, p: number, by: MatchedBy) => {
    matches.push({ L: l, P: p, by });
    usedL.add(l);
    usedP.add(p);
  };
  for (const x of state.pairs ?? []) {
    if (x.unpaired || x.kind !== kind) continue;
    if (lIds.has(x.logicalId) && pIds.has(x.physicalId) && !usedL.has(x.logicalId) && !usedP.has(x.physicalId))
      take(x.logicalId, x.physicalId, "pair");
  }
  const lById = new Map(opts.Ls.map((l) => [l.id, l]));
  // lineage: prefer the physical object whose name also matches when several share one source
  const nameHit = new Map(
    opts.Ps.map((p) => {
      const l = opts.lineage(p);
      return [p.id, l && lById.get(l) && opts.normL(lById.get(l)!) === opts.normP(p) ? 0 : 1] as const;
    }),
  );
  const byLineage = [...opts.Ps].sort((a, b) => nameHit.get(a.id)! - nameHit.get(b.id)! || a.id - b.id);
  for (const p of byLineage) {
    const l = opts.lineage(p);
    if (usedP.has(p.id) || !l || !lIds.has(l) || usedL.has(l) || isUnpaired(state, kind, l, p.id)) continue;
    take(l, p.id, "lineage");
  }
  if (opts.sameColumns) {
    for (const p of opts.Ps) {
      if (usedP.has(p.id)) continue;
      const l = opts.Ls.find((x) => !usedL.has(x.id) && opts.sameColumns!(x, p) && !isUnpaired(state, kind, x.id, p.id));
      if (l) take(l.id, p.id, "columns");
    }
  }
  // by name: an index of the logical names (in order), so large models match in linear time
  const byName = new Map<string, LT[]>();
  for (const l of opts.Ls) {
    if (usedL.has(l.id)) continue;
    const n = opts.normL(l);
    const list = byName.get(n);
    if (list) list.push(l);
    else byName.set(n, [l]);
  }
  for (const p of opts.Ps) {
    if (usedP.has(p.id)) continue;
    const l = byName.get(opts.normP(p))?.find((x) => !usedL.has(x.id) && !isUnpaired(state, kind, x.id, p.id));
    if (l) take(l.id, p.id, "name");
  }
  return {
    matches,
    restL: opts.Ls.filter((l) => !usedL.has(l.id)),
    restP: opts.Ps.filter((p) => !usedP.has(p.id)),
  };
}

export type Matching = {
  entities: Match[];
  attributes: Match[];
  constraints: Match[];
  relationships: Match[];
  restEntitiesL: EntityRow[];
  restEntitiesP: EntityRow[];
  restAttributesL: AttributeRow[];
  restAttributesP: AttributeRow[];
  restConstraintsL: ConstraintRow[];
  restConstraintsP: ConstraintRow[];
  restRelationshipsL: RelationshipRow[];
  restRelationshipsP: RelationshipRow[];
  entityPofL: Map<number, number>;
  entityLofP: Map<number, number>;
  attrPofL: Map<number, number>;
  attrLofP: Map<number, number>;
};

export function matchGraphs(ctx: CompareContext): Matching {
  const { L, P, state } = ctx;
  const em = matchList({
    kind: "entity",
    state,
    Ls: L.entities,
    Ps: P.entities,
    lineage: (p) => p.sourceEntityId,
    normL: (l) => normEntity(l.name),
    normP: (p) => normEntity(p.name),
  });
  const entityPofL = new Map(em.matches.map((m) => [m.L, m.P]));
  const entityLofP = new Map(em.matches.map((m) => [m.P, m.L]));

  const attributes: Match[] = [];
  const restAttributesL: AttributeRow[] = [];
  const restAttributesP: AttributeRow[] = [];
  const lAttrs = groupBy(L.attributes, (a) => a.entityId);
  const pAttrs = groupBy(P.attributes, (a) => a.entityId);
  for (const m of em.matches) {
    const r = matchList({
      kind: "attribute",
      state,
      Ls: [...(lAttrs.get(m.L) ?? [])].sort((a, b) => a.ordinal - b.ordinal),
      Ps: [...(pAttrs.get(m.P) ?? [])].sort((a, b) => a.ordinal - b.ordinal),
      lineage: (p) => p.sourceAttributeId,
      normL: (l) => normAttr(l.name),
      normP: (p) => normAttr(p.name),
    });
    attributes.push(...r.matches);
    restAttributesL.push(...r.restL);
    restAttributesP.push(...r.restP);
  }
  const attrPofL = new Map(attributes.map((m) => [m.L, m.P]));
  const attrLofP = new Map(attributes.map((m) => [m.P, m.L]));

  const constraints: Match[] = [];
  const restConstraintsL: ConstraintRow[] = [];
  const restConstraintsP: ConstraintRow[] = [];
  const lCons = groupBy(L.constraints, (c) => c.entityId);
  const pCons = groupBy(P.constraints, (c) => c.entityId);
  for (const m of em.matches) {
    const r = matchList({
      kind: "constraint",
      state,
      Ls: lCons.get(m.L) ?? [],
      Ps: pCons.get(m.P) ?? [],
      lineage: (p) => p.sourceConstraintId,
      normL: (l) => `${l.kind}:${normAttr(l.name)}`,
      normP: (p) => `${p.kind}:${normAttr(p.name)}`,
      sameColumns: (l, p) => {
        if (l.kind !== p.kind) return false;
        if (l.kind === "check") return normExpr(l.expression) === normExpr(p.expression);
        const lc = [...(l.attributeIds ?? [])].sort().join(",");
        const pc = (p.attributeIds ?? []).map((id) => attrLofP.get(id) ?? -id).sort().join(",");
        return lc.length > 0 && lc === pc;
      },
    });
    constraints.push(...r.matches);
    restConstraintsL.push(...r.restL);
    restConstraintsP.push(...r.restP);
  }

  const relationships: Match[] = [];
  const usedP = new Set<number>();
  const restRelationshipsL: RelationshipRow[] = [];
  const pRels = new Map<string, RelationshipRow[]>();
  for (const r of P.relationships) {
    const k = `${r.parentEntityId}>${r.childEntityId}`;
    const l = pRels.get(k);
    if (l) l.push(r);
    else pRels.set(k, [r]);
  }
  for (const lr of L.relationships) {
    const pp = entityPofL.get(lr.parentEntityId);
    const pc = entityPofL.get(lr.childEntityId);
    const pr = pp && pc ? pRels.get(`${pp}>${pc}`)?.find((r) => !usedP.has(r.id)) : undefined;
    if (pr) {
      usedP.add(pr.id);
      relationships.push({ L: lr.id, P: pr.id, by: "endpoints" });
    } else restRelationshipsL.push(lr);
  }
  return {
    entities: em.matches,
    attributes,
    constraints,
    relationships,
    restEntitiesL: em.restL,
    restEntitiesP: em.restP,
    restAttributesL,
    restAttributesP,
    restConstraintsL,
    restConstraintsP,
    restRelationshipsL,
    restRelationshipsP: P.relationships.filter((r) => !usedP.has(r.id)),
    entityPofL,
    entityLofP,
    attrPofL,
    attrLofP,
  };
}

// ---------------- diff ----------------

function normExpr(e: string | null | undefined): string {
  return (e ?? "").toLowerCase().replace(/[\s_"'`[\]()]/g, "");
}

function normDefault(v: string | null | undefined): string {
  return (v ?? "").toLowerCase().replace(/::[a-z ]+/g, "").replace(/[\s'"()]/g, "");
}

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function changedOn(ctx: CompareContext, type: string, lid: number | null, pid: number | null, field: string): ChangedOn {
  const has = (m: Map<string, Set<string>>, id: number | null) => {
    if (!id) return false;
    const s = m.get(`${type}:${id}`);
    return !!s && (s.has("*") || s.has(field));
  };
  const l = has(ctx.changedL, lid);
  const p = has(ctx.changedP, pid);
  return l && p ? "both" : l ? "logical" : p ? "physical" : "none";
}

function anyChange(ctx: CompareContext, side: "L" | "P", type: string, id: number): boolean {
  return (side === "L" ? ctx.changedL : ctx.changedP).has(`${type}:${id}`);
}

function mergeOrigin(list: ChangedOn[]): ChangedOn {
  const l = list.some((x) => x === "logical" || x === "both");
  const p = list.some((x) => x === "physical" || x === "both");
  return l && p ? "both" : l ? "logical" : p ? "physical" : "none";
}

export const AUDIT_RE =
  /^(created|updated|modified|inserted|deleted|loaded|load|etl|dw|valid|effective|expir(y|ation)?|row|record|batch|ingest(ed|ion)?)_(at|on|date|ts|time|timestamp|by|from|to|until|id|hash|source|version|dt)$|^(is_current|current_flag|is_deleted|row_hash|hash_diff|record_source|source_system|batch_id|load_id|row_version|version|lineage_key)$|^_|_(sk|key)$/;

function attrDetail(a: AttributeRow, domainNames: Map<number, string>): string {
  return [
    a.dataType,
    a.isPrimaryKey ? "PK" : "",
    a.isUnique ? "UQ" : "",
    a.nullable ? "" : "NOT NULL",
    a.domainId ? `domain ${domainNames.get(a.domainId) ?? a.domainId}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function consDetail(c: ConstraintRow, attrs: Map<number, AttributeRow>): string {
  const label = c.kind === "ak" ? "AK" : c.kind === "ie" ? "IE" : "CHECK";
  const cols = (c.attributeIds ?? []).map((id) => attrs.get(id)?.name ?? "?").join(", ");
  return c.kind === "check" ? `${label} (${c.expression ?? ""})` : `${label} (${cols})`;
}

function relDetail(r: RelationshipRow, ents: Map<number, EntityRow>): string {
  return `${ents.get(r.parentEntityId)?.name ?? "?"} → ${ents.get(r.childEntityId)?.name ?? "?"} (${r.identifying ? "identifying" : "non-identifying"}, ${r.cardinality}${r.parentOptional ? ", parent optional" : ""})`;
}

export type CompareResult = {
  ctx: CompareContext;
  matching: Matching;
  items: DiffItem[];
};

export async function compareDiagrams(physicalDiagramId: number): Promise<CompareResult> {
  const ctx = await loadCompareContext(physicalDiagramId);
  const matching = matchGraphs(ctx);
  return { ctx, matching, items: buildItems(ctx, matching) };
}

function buildItems(ctx: CompareContext, mt: Matching): DiffItem[] {
  const { L, P, domainNames } = ctx;
  const lEnt = new Map(L.entities.map((e) => [e.id, e]));
  const pEnt = new Map(P.entities.map((e) => [e.id, e]));
  const lAttr = new Map(L.attributes.map((a) => [a.id, a]));
  const pAttr = new Map(P.attributes.map((a) => [a.id, a]));
  const lCons = new Map(L.constraints.map((c) => [c.id, c]));
  const pCons = new Map(P.constraints.map((c) => [c.id, c]));
  const lRel = new Map(L.relationships.map((r) => [r.id, r]));
  const pRel = new Map(P.relationships.map((r) => [r.id, r]));
  const ignored = new Set(ctx.state.ignored ?? []);
  const fabric = ctx.family === "fabric";
  const redshift = ctx.family === "redshift";
  const lake = ctx.family === "athena" || ctx.family === "emr";
  const lCount = new Map<number, number>();
  for (const a of L.attributes) lCount.set(a.entityId, (lCount.get(a.entityId) ?? 0) + 1);
  const pCount = new Map<number, number>();
  for (const a of P.attributes) pCount.set(a.entityId, (pCount.get(a.entityId) ?? 0) + 1);
  const items: DiffItem[] = [];

  const push = (it: Omit<DiffItem, "key" | "ignored" | "origin" | "expected" | "expectedReason"> & {
    origin?: ChangedOn;
    expected?: boolean;
    expectedReason?: string | null;
  }) => {
    const real = it.props.filter((p) => !p.expected);
    const expected = it.expected ?? (it.status === "changed" ? real.length === 0 : false);
    const origin = it.origin ?? mergeOrigin((real.length ? real : it.props).map((p) => p.changedOn));
    const sig =
      it.status === "changed"
        ? JSON.stringify(it.props.map((p) => [p.prop, p.logical, p.physical]))
        : JSON.stringify([it.logical?.name, it.logical?.detail, it.physical?.name, it.physical?.detail]);
    const key = `${it.kind}:${it.status}:${it.logical?.id ?? 0}:${it.physical?.id ?? 0}:${hash(sig)}`;
    let expectedReason = it.expectedReason ?? null;
    if (expected && !expectedReason && it.status === "changed") {
      expectedReason = it.props.every((p) => p.changedOn === "none")
        ? "Unchanged since the last conversion or sync; the architect chose this mapping"
        : "Only naming-convention or type-mapping differences";
    }
    items.push({ ...it, key, expected, expectedReason: expected ? expectedReason : null, origin, ignored: ignored.has(key) });
  };

  const prop = (
    type: string,
    lid: number,
    pid: number,
    field: string,
    label: string,
    lv: string | null,
    pv: string | null,
    equal: boolean,
    staticOk = false,
  ): DiffProp | null => {
    if (equal) return null;
    const on = changedOn(ctx, type, lid, pid, field);
    return { prop: field, label, logical: lv, physical: pv, changedOn: on, expected: on === "none" || staticOk };
  };

  // ---- entities ----
  for (const m of mt.entities) {
    const l = lEnt.get(m.L)!;
    const p = pEnt.get(m.P)!;
    const props = [
      prop("entity", l.id, p.id, "name", "Name", l.name, p.name, l.name === p.name, normEntity(l.name) === normEntity(p.name)),
      prop("entity", l.id, p.id, "definition", "Definition", l.definition || null, p.definition || null, l.definition.trim() === p.definition.trim()),
    ].filter((x): x is DiffProp => !!x);
    if (props.length)
      push({
        kind: "entity",
        status: "changed",
        matchedBy: m.by,
        logicalEntityId: l.id,
        physicalEntityId: p.id,
        logical: { id: l.id, name: l.name, entityName: null, detail: `${lCount.get(l.id) ?? 0} attributes` },
        physical: { id: p.id, name: p.name, entityName: null, detail: `${pCount.get(p.id) ?? 0} columns` },
        props,
      });
  }
  const deletedSource = (field: "entity" | "attribute" | "constraint", lid: number) =>
    ctx.deletedP.some((c) => {
      const b = (c.before ?? {}) as Record<string, Record<string, unknown> | undefined>;
      const row = b[field];
      const src = field === "entity" ? row?.sourceEntityId : field === "attribute" ? row?.sourceAttributeId : row?.sourceConstraintId;
      return src === lid;
    });
  for (const l of mt.restEntitiesL) {
    const created = anyChange(ctx, "L", "entity", l.id);
    const physDeleted = !created && deletedSource("entity", l.id);
    push({
      kind: "entity",
      status: "only_logical",
      matchedBy: null,
      logicalEntityId: l.id,
      physicalEntityId: null,
      logical: { id: l.id, name: l.name, entityName: null, detail: `${lCount.get(l.id) ?? 0} attributes` },
      physical: null,
      props: [],
      origin: created ? "logical" : physDeleted ? "physical" : "none",
      expected: !created && !physDeleted,
      expectedReason: "Not carried into the physical model at conversion",
    });
  }
  for (const p of mt.restEntitiesP) {
    const changed = anyChange(ctx, "P", "entity", p.id);
    const dangling = !!p.sourceEntityId && !lEnt.has(p.sourceEntityId);
    const derivedFrom = p.sourceEntityId ? lEnt.get(p.sourceEntityId) : undefined;
    const dateDim = /(^|_)(date|calendar|time)(_dim|_dimension)?$|^dim_(date|calendar|time)$/.test(snake(p.name));
    const expected = !dangling && (dateDim || !changed);
    push({
      kind: "entity",
      status: "only_physical",
      matchedBy: null,
      logicalEntityId: null,
      physicalEntityId: p.id,
      logical: null,
      physical: { id: p.id, name: p.name, entityName: null, detail: `${p.role} · ${pCount.get(p.id) ?? 0} columns` },
      props: [],
      origin: dangling ? "logical" : changed ? "physical" : "none",
      expected,
      expectedReason: dateDim
        ? "Date dimension added by the architect"
        : derivedFrom
          ? `Derived from ${derivedFrom.name} by the architect`
          : `Added by the architect at conversion (${p.role})`,
    });
  }

  // ---- attributes ----
  const checksExpected = (fabric && ctx.warehouse) || redshift || lake;
  for (const m of mt.attributes) {
    const l = lAttr.get(m.L)!;
    const p = pAttr.get(m.P)!;
    const dn = (id: number | null) => (id ? (domainNames.get(id) ?? String(id)) : null);
    const allowed = (a: AttributeRow) => ((a.allowedValues ?? []).length ? [...a.allowedValues].sort().join(", ") : null);
    const props = [
      prop("attribute", l.id, p.id, "name", "Name", l.name, p.name, l.name === p.name, normAttr(l.name) === normAttr(p.name)),
      prop(
        "attribute",
        l.id,
        p.id,
        "dataType",
        "Type",
        l.dataType,
        p.dataType,
        l.dataType.replace(/\s+/g, "").toLowerCase() === p.dataType.replace(/\s+/g, "").toLowerCase(),
        typesCompatible(l.dataType, p.dataType),
      ),
      prop("attribute", l.id, p.id, "nullable", "Nullable", l.nullable ? "NULL" : "NOT NULL", p.nullable ? "NULL" : "NOT NULL", l.nullable === p.nullable),
      prop("attribute", l.id, p.id, "isPrimaryKey", "Primary key", l.isPrimaryKey ? "yes" : "no", p.isPrimaryKey ? "yes" : "no", l.isPrimaryKey === p.isPrimaryKey),
      prop("attribute", l.id, p.id, "isUnique", "Unique", l.isUnique ? "yes" : "no", p.isUnique ? "yes" : "no", l.isUnique === p.isUnique),
      prop("attribute", l.id, p.id, "defaultValue", "Default", l.defaultValue, p.defaultValue, normDefault(l.defaultValue) === normDefault(p.defaultValue)),
      prop("attribute", l.id, p.id, "checkExpression", "Check", l.checkExpression, p.checkExpression, normExpr(l.checkExpression) === normExpr(p.checkExpression), checksExpected),
      prop("attribute", l.id, p.id, "allowedValues", "Allowed values", allowed(l), allowed(p), allowed(l) === allowed(p), checksExpected),
      prop("attribute", l.id, p.id, "domainId", "Domain", dn(l.domainId), dn(p.domainId), l.domainId === p.domainId),
      prop("attribute", l.id, p.id, "definition", "Definition", l.definition || null, p.definition || null, l.definition.trim() === p.definition.trim()),
    ].filter((x): x is DiffProp => !!x);
    if (!props.length) continue;
    const le = lEnt.get(l.entityId)!;
    const pe = pEnt.get(p.entityId)!;
    push({
      kind: "attribute",
      status: "changed",
      matchedBy: m.by,
      logicalEntityId: le.id,
      physicalEntityId: pe.id,
      logical: { id: l.id, name: l.name, entityName: le.name, detail: attrDetail(l, domainNames) },
      physical: { id: p.id, name: p.name, entityName: pe.name, detail: attrDetail(p, domainNames) },
      props,
    });
  }
  for (const l of mt.restAttributesL) {
    const le = lEnt.get(l.entityId)!;
    const created = anyChange(ctx, "L", "attribute", l.id);
    const physDeleted = !created && deletedSource("attribute", l.id);
    push({
      kind: "attribute",
      status: "only_logical",
      matchedBy: null,
      logicalEntityId: le.id,
      physicalEntityId: mt.entityPofL.get(le.id) ?? null,
      logical: { id: l.id, name: l.name, entityName: le.name, detail: attrDetail(l, domainNames) },
      physical: null,
      props: [],
      origin: created ? "logical" : physDeleted ? "physical" : "none",
      expected: !created && !physDeleted,
      expectedReason: "Folded or dropped by the architect at conversion",
    });
  }
  for (const p of mt.restAttributesP) {
    const pe = pEnt.get(p.entityId)!;
    const changed = anyChange(ctx, "P", "attribute", p.id);
    const src = p.sourceAttributeId ? lAttr.get(p.sourceAttributeId) : undefined;
    const dangling = !!p.sourceAttributeId && !src;
    const audit = AUDIT_RE.test(snake(p.name));
    const surrogate = p.isPrimaryKey && !p.sourceAttributeId && /identity|serial/i.test(p.dataType);
    const expected = !dangling && (audit || surrogate || !changed);
    push({
      kind: "attribute",
      status: "only_physical",
      matchedBy: null,
      logicalEntityId: mt.entityLofP.get(pe.id) ?? null,
      physicalEntityId: pe.id,
      logical: null,
      physical: { id: p.id, name: p.name, entityName: pe.name, detail: attrDetail(p, domainNames) },
      props: [],
      origin: dangling ? "logical" : changed ? "physical" : "none",
      expected,
      expectedReason: audit
        ? "Audit / load column added by the architect"
        : surrogate
          ? "Surrogate key added by the architect"
          : src
            ? `Copied from ${lEnt.get(src.entityId)?.name ?? "?"}.${src.name} (denormalized)`
            : "Added by the architect at conversion",
    });
  }

  // ---- constraints ----
  for (const m of mt.constraints) {
    const l = lCons.get(m.L)!;
    const p = pCons.get(m.P)!;
    const lcols = (l.attributeIds ?? []).map((id) => lAttr.get(id)?.name ?? "?");
    const pcols = (p.attributeIds ?? []).map((id) => pAttr.get(id)?.name ?? "?");
    const sameCols =
      [...(l.attributeIds ?? [])].sort().join(",") === (p.attributeIds ?? []).map((id) => mt.attrLofP.get(id) ?? -id).sort().join(",");
    const props = [
      prop("constraint", l.id, p.id, "name", "Name", l.name, p.name, l.name === p.name, true),
      prop("constraint", l.id, p.id, "columns", "Columns", lcols.join(", ") || null, pcols.join(", ") || null, sameCols),
      prop(
        "constraint",
        l.id,
        p.id,
        "expression",
        "Expression",
        l.expression,
        p.expression,
        normExpr(l.expression) === normExpr(p.expression),
        checksExpected,
      ),
    ].filter((x): x is DiffProp => !!x);
    if (!props.length) continue;
    const le = lEnt.get(l.entityId)!;
    const pe = pEnt.get(p.entityId)!;
    push({
      kind: "constraint",
      status: "changed",
      matchedBy: m.by,
      logicalEntityId: le.id,
      physicalEntityId: pe.id,
      logical: { id: l.id, name: l.name, entityName: le.name, detail: consDetail(l, lAttr) },
      physical: { id: p.id, name: p.name, entityName: pe.name, detail: consDetail(p, pAttr) },
      props,
    });
  }
  for (const l of mt.restConstraintsL) {
    const le = lEnt.get(l.entityId)!;
    const created = anyChange(ctx, "L", "constraint", l.id);
    const physDeleted = !created && deletedSource("constraint", l.id);
    const platform = (fabric && (l.kind === "ie" || (l.kind === "check" && ctx.warehouse))) || ((redshift || lake) && (l.kind === "ie" || l.kind === "check"));
    push({
      kind: "constraint",
      status: "only_logical",
      matchedBy: null,
      logicalEntityId: le.id,
      physicalEntityId: mt.entityPofL.get(le.id) ?? null,
      logical: { id: l.id, name: l.name, entityName: le.name, detail: consDetail(l, lAttr) },
      physical: null,
      props: [],
      origin: created ? "logical" : physDeleted ? "physical" : "none",
      expected: platform || (!created && !physDeleted),
      expectedReason: platform
        ? l.kind === "ie"
          ? redshift ? "Redshift has no indexes" : lake ? "S3 tables have no indexes" : "Fabric has no user-defined indexes"
          : redshift ? "Redshift does not support check constraints" : lake ? "S3 tables do not enforce check constraints" : "Fabric Warehouse does not enforce check constraints"
        : "Not carried into the physical model at conversion",
    });
  }
  for (const p of mt.restConstraintsP) {
    const pe = pEnt.get(p.entityId)!;
    const changed = anyChange(ctx, "P", "constraint", p.id);
    const dangling = !!p.sourceConstraintId && !lCons.has(p.sourceConstraintId);
    push({
      kind: "constraint",
      status: "only_physical",
      matchedBy: null,
      logicalEntityId: mt.entityLofP.get(pe.id) ?? null,
      physicalEntityId: pe.id,
      logical: null,
      physical: { id: p.id, name: p.name, entityName: pe.name, detail: consDetail(p, pAttr) },
      props: [],
      origin: dangling ? "logical" : changed ? "physical" : "none",
      expected: !dangling && (p.kind === "ie" || !changed),
      expectedReason: p.kind === "ie" ? "Physical index for query performance" : "Added by the architect at conversion",
    });
  }

  // ---- relationships ----
  for (const m of mt.relationships) {
    const l = lRel.get(m.L)!;
    const p = pRel.get(m.P)!;
    const props = [
      prop("relationship", l.id, p.id, "identifying", "Identifying", String(l.identifying), String(p.identifying), l.identifying === p.identifying),
      prop("relationship", l.id, p.id, "cardinality", "Cardinality", l.cardinality, p.cardinality, l.cardinality === p.cardinality),
      prop("relationship", l.id, p.id, "parentOptional", "Parent optional", String(l.parentOptional), String(p.parentOptional), l.parentOptional === p.parentOptional),
    ].filter((x): x is DiffProp => !!x);
    if (!props.length) continue;
    push({
      kind: "relationship",
      status: "changed",
      matchedBy: "endpoints",
      logicalEntityId: l.childEntityId,
      physicalEntityId: p.childEntityId,
      logical: { id: l.id, name: l.name, entityName: null, detail: relDetail(l, lEnt) },
      physical: { id: p.id, name: p.name, entityName: null, detail: relDetail(p, pEnt) },
      props,
    });
  }
  for (const l of mt.restRelationshipsL) {
    const created = anyChange(ctx, "L", "relationship", l.id);
    // Endpoints the architect folded away (no matching tables) are expected.
    const endpointsMapped = mt.entityPofL.has(l.parentEntityId) && mt.entityPofL.has(l.childEntityId);
    const anyEndpointNew = anyChange(ctx, "L", "entity", l.parentEntityId) || anyChange(ctx, "L", "entity", l.childEntityId);
    const real = created || (endpointsMapped && anyEndpointNew);
    push({
      kind: "relationship",
      status: "only_logical",
      matchedBy: null,
      logicalEntityId: l.childEntityId,
      physicalEntityId: mt.entityPofL.get(l.childEntityId) ?? null,
      logical: { id: l.id, name: l.name, entityName: null, detail: relDetail(l, lEnt) },
      physical: null,
      props: [],
      origin: real ? "logical" : "none",
      expected: !real,
      expectedReason: endpointsMapped ? "Not carried into the physical model at conversion" : "The architect remodeled these entities",
    });
  }
  for (const p of mt.restRelationshipsP) {
    const changed = anyChange(ctx, "P", "relationship", p.id);
    push({
      kind: "relationship",
      status: "only_physical",
      matchedBy: null,
      logicalEntityId: mt.entityLofP.get(p.childEntityId) ?? null,
      physicalEntityId: p.childEntityId,
      logical: null,
      physical: { id: p.id, name: p.name, entityName: null, detail: relDetail(p, pEnt) },
      props: [],
      origin: changed ? "physical" : "none",
      expected: !changed,
      expectedReason: "Added by the architect at conversion",
    });
  }
  return items;
}

// ---------------- sync state ----------------

export async function updateSyncState(physicalDiagramId: number, fn: (s: SyncState) => SyncState) {
  const d = await getDiagramRow(physicalDiagramId);
  if (!d) return;
  const next = fn(structuredClone((d.syncState ?? {}) as SyncState));
  await db.update(diagramsTable).set({ syncState: next }).where(eq(diagramsTable.id, physicalDiagramId));
}

export async function setIgnored(physicalDiagramId: number, keys: string[], ignored: boolean) {
  await updateSyncState(physicalDiagramId, (s) => {
    const set = new Set(s.ignored ?? []);
    for (const k of keys) {
      if (ignored) set.add(k);
      else set.delete(k);
    }
    return { ...s, ignored: [...set] };
  });
}

export async function setPair(
  physicalDiagramId: number,
  p: { kind: SyncPair["kind"]; logicalId: number; physicalId: number; action: "pair" | "unpair" | "reset" },
) {
  await updateSyncState(physicalDiagramId, (s) => {
    let pairs = (s.pairs ?? []).filter((x) => !(x.kind === p.kind && x.logicalId === p.logicalId && x.physicalId === p.physicalId));
    if (p.action === "pair") {
      pairs = pairs.filter((x) => !(x.kind === p.kind && !x.unpaired && (x.logicalId === p.logicalId || x.physicalId === p.physicalId)));
      pairs.push({ kind: p.kind, logicalId: p.logicalId, physicalId: p.physicalId });
    } else if (p.action === "unpair") {
      pairs.push({ kind: p.kind, logicalId: p.logicalId, physicalId: p.physicalId, unpaired: true });
    }
    return { ...s, pairs };
  });
}

/** Record that these objects are in sync as of now, so earlier edits no longer count as drift. */
export async function setMarks(physicalDiagramId: number, keys: string[]) {
  if (!keys.length) return;
  const now = new Date().toISOString();
  await updateSyncState(physicalDiagramId, (s) => {
    const marks = { ...(s.marks ?? {}) };
    for (const k of keys) marks[k] = now;
    return { ...s, marks };
  });
}

// ---------------- lineage maintenance ----------------

/** Give physical keys/indexes/checks without lineage a link to the logical constraint with the same columns or name. */
export async function relinkConstraints(physicalDiagramId: number): Promise<number> {
  let ctx: CompareContext;
  try {
    ctx = await loadCompareContext(physicalDiagramId);
  } catch {
    return 0;
  }
  const mt = matchGraphs(ctx);
  const byId = new Map(ctx.P.constraints.map((c) => [c.id, c]));
  let n = 0;
  for (const m of mt.constraints) {
    if (m.by === "lineage" || byId.get(m.P)?.sourceConstraintId) continue;
    await db.update(constraintsTable).set({ sourceConstraintId: m.L }).where(eq(constraintsTable.id, m.P));
    n++;
  }
  return n;
}

/** Link newly created physical objects (by id) to the logical objects they match by name or columns. */
export async function relinkCreated(physicalDiagramId: number, created: { entity: number[]; attribute: number[]; constraint: number[] }) {
  const ctx = await loadCompareContext(physicalDiagramId);
  const mt = matchGraphs(ctx);
  const e = new Set(created.entity);
  const a = new Set(created.attribute);
  const c = new Set(created.constraint);
  for (const m of mt.entities)
    if (m.by !== "lineage" && e.has(m.P)) await db.update(entitiesTable).set({ sourceEntityId: m.L }).where(eq(entitiesTable.id, m.P));
  for (const m of mt.attributes)
    if (m.by !== "lineage" && a.has(m.P)) await db.update(attributesTable).set({ sourceAttributeId: m.L }).where(eq(attributesTable.id, m.P));
  for (const m of mt.constraints)
    if (m.by !== "lineage" && c.has(m.P)) await db.update(constraintsTable).set({ sourceConstraintId: m.L }).where(eq(constraintsTable.id, m.P));
}

/** One-time backfill: constraint lineage for physical diagrams created before constraints carried a source link. */
export async function backfillConstraintLineage() {
  const rows = await db
    .select({ id: diagramsTable.id })
    .from(diagramsTable)
    .where(and(eq(diagramsTable.kind, "physical"), eq(diagramsTable.status, "ready")));
  let n = 0;
  for (const r of rows) n += await relinkConstraints(r.id);
  return n;
}

// ---------------- out-of-sync count ----------------

/**
 * Cache of out-of-sync counts per physical diagram, keyed by a fingerprint of everything the count depends on:
 * the physical row's sync settings (baseline, sync state with marks/pairs/ignored), both sides' change logs
 * (including undo flips), the object ids and lineage links on both sides, the model's domains and the target's
 * type mappings. The fingerprint is a single aggregate query, so model and workbench pages only pay for a full
 * compare when something relevant actually changed.
 */
const syncCountCache = new Map<number, { fp: string; count: number | null }>();
const SYNC_COUNT_CACHE_MAX = 1000;

async function syncFingerprint(d: DiagramRow): Promise<string> {
  const L = d.sourceDiagramId!;
  const P = d.id;
  const res = await db.execute<{ fp: string | null }>(sql`
    select md5(concat_ws('|',
      (select count(*) || ':' || coalesce(max(id), 0) || ':' || count(*) filter (where undone)
         from diagram_changes where diagram_id in (${L}, ${P})),
      (select status || ':' || coalesce(model_id, 0) from diagrams where id = ${L}),
      (select string_agg(id || ':' || coalesce(source_entity_id, 0), ',' order by id)
         from diagram_entities where diagram_id in (${L}, ${P})),
      (select string_agg(a.id || ':' || coalesce(a.source_attribute_id, 0) || ':' || coalesce(a.domain_id, 0), ',' order by a.id)
         from diagram_attributes a join diagram_entities e on e.id = a.entity_id where e.diagram_id in (${L}, ${P})),
      (select string_agg(c.id || ':' || coalesce(c.source_constraint_id, 0), ',' order by c.id)
         from diagram_constraints c join diagram_entities e on e.id = c.entity_id where e.diagram_id in (${L}, ${P})),
      (select string_agg(id::text, ',' order by id) from diagram_relationships where diagram_id in (${L}, ${P})),
      (select md5(coalesce(jsonb_agg(to_jsonb(m) order by m.id)::text, '')) from model_domains m where m.model_id = ${d.modelId}),
      (select family || ':' || md5(type_mappings::text) from targets where id = ${d.targetId ?? ""})
    )) as fp
  `);
  const own = JSON.stringify([d.status, d.sourceDiagramId, d.targetId, d.outputFormat, d.lastSyncedAt ?? d.createdAt, d.syncState ?? {}]);
  return `${res.rows[0]?.fp ?? ""}:${own}`;
}

/** Drop cached counts (all, or one physical diagram). Fingerprints already catch changes; this is for tests and resets. */
export function clearOutOfSyncCache(physicalDiagramId?: number) {
  if (physicalDiagramId == null) syncCountCache.clear();
  else syncCountCache.delete(physicalDiagramId);
}

/** Number of real, non-ignored differences that come from logical-side changes since the last conversion or sync. */
export async function outOfSyncCount(d: DiagramRow): Promise<number | null> {
  if (d.kind !== "physical" || d.status !== "ready" || !d.sourceDiagramId) return null;
  let fp: string;
  try {
    fp = await syncFingerprint(d);
  } catch {
    return computeOutOfSyncCount(d);
  }
  const hit = syncCountCache.get(d.id);
  if (hit && hit.fp === fp) return hit.count;
  const count = await computeOutOfSyncCount(d);
  syncCountCache.delete(d.id);
  syncCountCache.set(d.id, { fp, count });
  if (syncCountCache.size > SYNC_COUNT_CACHE_MAX) syncCountCache.delete(syncCountCache.keys().next().value!);
  return count;
}

async function computeOutOfSyncCount(d: DiagramRow): Promise<number | null> {
  try {
    const { items } = await compareDiagrams(d.id);
    return items.filter((i) => !i.expected && !i.ignored && (i.origin === "logical" || i.origin === "both")).length;
  } catch {
    return null;
  }
}
