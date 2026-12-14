import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  db,
  diagramsTable,
  findingsTable,
  architectMessagesTable,
  decisionsTable,
  targetsTable,
  practicesTable,
  submodelsTable,
  entitiesTable,
  submodelMembersTable,
  type DiagramRow,
  type ConstraintRow,
  type EntityRow,
  type AttributeRow,
  type RelationshipRow,
  type TargetRow,
  type ChangeRow,
} from "@workspace/db";
import { complete, extractJson, estimateTokens, requestLimits, IncompleteReplyError, describeAiError } from "./ai";
import { GraphIndex, LOOKUP_SPEC, answerLookup, askWithLookup, decisionDigest, modelSummary } from "./jobs/context";
import { Resolver, type AiTableLineage } from "./design/data";
import { designChatContext } from "./design/context";
import { syncLineageFindings } from "./design/problems";
import { styleOfModel } from "./design/styles";
import {
  loadDiagramGraph,
  createEntity,
  updateEntity,
  deleteEntity,
  createAttribute,
  updateAttribute,
  deleteAttribute,
  createRelationship,
  deleteRelationship,
  updateRelationship,
  unreviewedUserChanges,
  markChangesReviewed,
  getDiagramRow,
  createConstraint,
  deleteConstraint,
  listSubmodels,
  listDomains,
  stringOptions,
  asManual,
} from "./modelStore";
import { persistGraph, type GraphTableSpec, type GraphRelSpec } from "./persist";
import { relinkConstraints } from "./compare";
import { formatsForFamily, LOGICAL_ARCHITECT_ID } from "./targetPacks";
import { runLint } from "./lint";
import { logger } from "./logger";
import {
  MEDALLION_GUIDE,
  TRANSFORMATION_OPS_SPEC,
  asLayer,
  addToLayerSubmodel,
  createLayerSubmodels,
  describeTransformations,
  insertTransformations,
  listTransformations,
  medallionPositions,
  resolveAiTransformation,
  type AiTransformation,
} from "./medallion";
import { transformationsTable } from "@workspace/db";

type Graph = { entities: EntityRow[]; attributes: AttributeRow[]; relationships: RelationshipRow[]; constraints?: ConstraintRow[] };

// ---------------- knowledge + model description ----------------

export async function loadTarget(targetId: string): Promise<TargetRow | null> {
  const [t] = await db.select().from(targetsTable).where(eq(targetsTable.id, targetId));
  return t ?? null;
}

export async function knowledgePack(target: TargetRow, opts: { logical?: boolean } = {}): Promise<string> {
  const practices = await db
    .select()
    .from(practicesTable)
    .where(and(eq(practicesTable.targetId, target.id), eq(practicesTable.enabled, true)))
    .orderBy(asc(practicesTable.ordinal), asc(practicesTable.id));
  const lines = [
    opts.logical ? `# Logical architect: ${target.name}` : `# Target platform: ${target.name}`,
    target.description,
    "",
    "## Naming conventions",
    target.namingConventions || "(none specified)",
    "",
    ...(opts.logical
      ? []
      : ["## Type mappings (logical -> physical)", ...target.typeMappings.map((m) => `- ${m.logicalType} -> ${m.physicalType}${m.notes ? ` (${m.notes})` : ""}`), ""]),
    "## Best practices (follow these; cite them by title in decisions)",
    ...practices.map((p) => `### ${p.title} [${p.category}]\n${p.content}`),
  ];
  return lines.join("\n");
}

export function describeGraph(g: Graph, opts: { includeDefinitions?: boolean } = {}): string {
  const attrsBy = new Map<number, AttributeRow[]>();
  for (const a of g.attributes) {
    if (!attrsBy.has(a.entityId)) attrsBy.set(a.entityId, []);
    attrsBy.get(a.entityId)!.push(a);
  }
  const ents = new Map(g.entities.map((e) => [e.id, e]));
  const attrs = new Map(g.attributes.map((a) => [a.id, a]));
  const fk = new Set<number>();
  for (const r of g.relationships) for (const p of r.columnPairs ?? []) fk.add(p.childAttributeId);
  const out: string[] = [];
  for (const e of g.entities) {
    const opts2 = Object.entries(e.options ?? {}).map(([k, v]) => `${k}=${v}`).join(", ");
    out.push(
      `TABLE ${e.schemaName ? `${e.schemaName}.` : ""}${e.name} [role: ${e.role}${opts2 ? `; ${opts2}` : ""}]${opts.includeDefinitions !== false && e.definition ? ` -- ${e.definition}` : ""}`,
    );
    for (const a of (attrsBy.get(e.id) ?? []).sort((x, y) => x.ordinal - y.ordinal || x.id - y.id)) {
      const flags = [a.isPrimaryKey ? "PK" : "", fk.has(a.id) ? "FK" : "", a.isUnique ? "UQ" : "", a.nullable ? "NULL" : "NOT NULL"]
        .filter(Boolean)
        .join(" ");
      const checks = [
        a.allowedValues?.length ? `IN (${a.allowedValues.map((v) => `'${v}'`).join(", ")})` : "",
        a.checkExpression ? `CHECK (${a.checkExpression})` : "",
      ]
        .filter(Boolean)
        .join(" ");
      out.push(
        `  - ${a.name} ${a.dataType} ${flags}${a.defaultValue ? ` DEFAULT ${a.defaultValue}` : ""}${checks ? ` ${checks}` : ""}${opts.includeDefinitions !== false && a.definition ? ` -- ${a.definition}` : ""}`,
      );
    }
    for (const c of (g.constraints ?? []).filter((x) => x.entityId === e.id)) {
      const cols = (c.attributeIds ?? []).map((id) => attrs.get(id)?.name).filter(Boolean).join(", ");
      const label = c.kind === "ak" ? "AK (unique)" : c.kind === "ie" ? "IE (index)" : "CHECK";
      out.push(`  * ${label} ${c.name}${cols ? ` (${cols})` : ""}${c.expression ? ` CHECK (${c.expression})` : ""}`);
    }
  }
  for (const r of g.relationships) {
    const p = ents.get(r.parentEntityId);
    const c = ents.get(r.childEntityId);
    if (!p || !c) continue;
    const pairs = (r.columnPairs ?? [])
      .map((x) => `${c.name}.${attrs.get(x.childAttributeId)?.name} = ${p.name}.${attrs.get(x.parentAttributeId)?.name}`)
      .join(" AND ");
    out.push(
      `REL ${p.name} -> ${c.name} (${r.identifying ? "identifying" : "non-identifying"}, child ${r.cardinality}${r.parentOptional ? ", parent optional" : ""})${pairs ? ` ON ${pairs}` : ""}`,
    );
  }
  return out.join("\n") || "(empty model)";
}

// ---------------- object resolution ----------------

export function findEntity(g: Graph, ref: string | undefined | null): EntityRow | null {
  if (!ref) return null;
  const r = ref.trim().toLowerCase();
  return (
    g.entities.find((e) => `${e.schemaName ?? ""}.${e.name}`.toLowerCase() === r) ??
    g.entities.find((e) => e.name.toLowerCase() === r) ??
    g.entities.find((e) => e.name.toLowerCase() === r.split(".").pop()) ??
    null
  );
}

function resolveObject(g: Graph, ref: string | undefined | null): { entityId: number | null; attributeId: number | null } {
  if (!ref) return { entityId: null, attributeId: null };
  const whole = findEntity(g, ref);
  if (whole) return { entityId: whole.id, attributeId: null };
  const parts = ref.split(".");
  if (parts.length >= 2) {
    const col = parts.pop()!.toLowerCase();
    const e = findEntity(g, parts.join("."));
    if (e) {
      const a = g.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === col);
      return { entityId: e.id, attributeId: a?.id ?? null };
    }
  }
  return { entityId: null, attributeId: null };
}

/** Resolve a lineage reference against the logical graph: "Entity", "Entity.Attribute" or "Entity.KeyName". */
export function resolveSource(
  logical: Graph | null | undefined,
  ref: string | null | undefined,
): { entityId: number | null; attributeId: number | null; constraintId: number | null } {
  const none = { entityId: null, attributeId: null, constraintId: null };
  if (!logical || !ref) return none;
  const whole = findEntity(logical, ref);
  if (whole) return { ...none, entityId: whole.id };
  const parts = ref.split(".");
  if (parts.length < 2) return none;
  const leaf = parts.pop()!.toLowerCase();
  const e = findEntity(logical, parts.join("."));
  if (!e) return none;
  const a = logical.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === leaf);
  const c = (logical.constraints ?? []).find((x) => x.entityId === e.id && x.name.toLowerCase() === leaf);
  return { entityId: e.id, attributeId: a?.id ?? null, constraintId: c?.id ?? null };
}

// ---------------- shared response handling ----------------

export type AiDecision = { object?: string; title?: string; rationale?: string; practice?: string | null };
export type AiFinding = { object?: string; severity?: string; message?: string; suggestion?: string | null };

export async function saveDecisions(diagramId: number, g: Graph, decisions: AiDecision[] | undefined) {
  const rows = (decisions ?? [])
    .filter((d) => d.title && d.rationale)
    .map((d) => {
      const o = resolveObject(g, d.object);
      return {
        diagramId,
        entityId: o.entityId,
        attributeId: o.attributeId,
        objectName: d.object || "model",
        title: d.title!.slice(0, 300),
        rationale: d.rationale!,
        practiceRef: d.practice ?? null,
      };
    });
  if (rows.length) await db.insert(decisionsTable).values(rows);
}

export async function saveArchitectFindings(diagramId: number, g: Graph, findings: AiFinding[] | undefined) {
  const list = (findings ?? []).filter((f) => f.message);
  if (!list.length) return;
  const rows = list.map((f) => {
    const o = resolveObject(g, f.object);
    const sev = ["info", "warning", "critical"].includes(f.severity ?? "") ? f.severity! : "warning";
    return {
      diagramId,
      entityId: o.entityId,
      attributeId: o.attributeId,
      severity: sev,
      source: "architect",
      ruleId: null,
      message: f.message!,
      suggestion: f.suggestion ?? null,
      status: "open",
    };
  });
  // Replace earlier open architect flags on the same objects so they don't pile up.
  const attrIds = rows.map((r) => r.attributeId).filter((x): x is number => x !== null);
  const entOnly = rows.filter((r) => r.attributeId === null && r.entityId !== null).map((r) => r.entityId!);
  if (attrIds.length) {
    await db
      .delete(findingsTable)
      .where(
        and(
          eq(findingsTable.diagramId, diagramId),
          eq(findingsTable.source, "architect"),
          eq(findingsTable.status, "open"),
          inArray(findingsTable.attributeId, attrIds),
        ),
      );
  }
  if (entOnly.length) {
    const existing = await db
      .select()
      .from(findingsTable)
      .where(and(eq(findingsTable.diagramId, diagramId), eq(findingsTable.source, "architect"), eq(findingsTable.status, "open")));
    const del = existing.filter((f) => f.attributeId === null && f.entityId !== null && entOnly.includes(f.entityId)).map((f) => f.id);
    if (del.length) await db.delete(findingsTable).where(inArray(findingsTable.id, del));
  }
  await db.insert(findingsTable).values(rows);
}

export async function addMessage(diagramId: number, role: "user" | "assistant" | "event", content: string, actions: string[] = []) {
  const [m] = await db.insert(architectMessagesTable).values({ diagramId, role, content, actions }).returning();
  return m!;
}

// ---------------- operations ----------------

type AiColumn = {
  name: string;
  type: string;
  nullable?: boolean;
  pk?: boolean;
  unique?: boolean;
  default?: string | null;
  definition?: string;
  source?: string | null;
  /** Logical design from sources: the source fields (F12 or T3.name), calculation and demand items (D4) it serves. */
  from?: string[];
  expression?: string;
  serves?: string[];
};

const hasColumnLineage = (c: { from?: unknown; expression?: unknown; serves?: unknown }) => c.from !== undefined || c.expression !== undefined || c.serves !== undefined;

export type AiOp =
  | { op: "add_table"; table: string; schema?: string | null; role?: string; definition?: string; options?: Record<string, string>; columns?: AiColumn[]; source?: string | null; lineage?: AiTableLineage }
  | { op: "update_table"; table: string; set: { name?: string; schema?: string | null; role?: string; definition?: string; options?: Record<string, string>; lineage?: AiTableLineage } }
  | { op: "drop_table"; table: string }
  | { op: "add_column"; table: string; column: AiColumn }
  | { op: "update_column"; table: string; column: string; set: { name?: string; type?: string; nullable?: boolean; pk?: boolean; unique?: boolean; default?: string | null; definition?: string; from?: string[]; expression?: string; serves?: string[] } }
  | { op: "drop_column"; table: string; column: string }
  | { op: "add_relationship"; parent: string; child: string; identifying?: boolean; cardinality?: string; parentOptional?: boolean; columns?: [string, string][] }
  | { op: "drop_relationship"; parent: string; child: string }
  | { op: "update_relationship"; parent: string; child: string; set: { identifying?: boolean; cardinality?: string; parentOptional?: boolean } }
  | { op: "add_key"; table: string; name?: string; columns: string[]; source?: string | null }
  | { op: "add_index"; table: string; name?: string; columns: string[]; source?: string | null }
  | { op: "add_check"; table: string; name?: string; expression: string; source?: string | null }
  | { op: "drop_constraint"; table: string; name: string }
  | { op: "set_column_rules"; table: string; column: string; check?: string | null; allowedValues?: string[] }
  | { op: "bind_domain"; table: string; column: string; domain: string | null }
  | ({ op: "add_transformation" } & AiTransformation)
  | { op: "update_transformation"; name: string; set: AiTransformation }
  | { op: "drop_transformation"; name: string };

export const ROLES = ["entity", "fact", "dimension", "bridge", "reference", "staging", "associative"];
export const CARDS = ["zero-or-more", "one-or-more", "zero-or-one", "exactly-one"];

/**
 * Apply architect operations through the normal change log.
 * When `lineage` (the logical graph) is given, `source` references on new tables, columns and keys set lineage links.
 */
export async function applyOperations(
  diagramId: number,
  ops: AiOp[],
  opts: { lineage?: Graph | null; actor?: "architect" | "user"; design?: Resolver | null } = {},
): Promise<{ changes: ChangeRow[]; errors: string[]; notes: string[] }> {
  const changes: ChangeRow[] = [];
  const errors: string[] = [];
  /** Transformation edits are design metadata outside the change log; report them so the user sees them. */
  const notes: string[] = [];
  const diagram = await getDiagramRow(diagramId);
  const medallion = diagram?.architecture === "medallion";
  const findTransformation = async (name: string) => {
    const rows = await listTransformations(diagramId);
    const t = rows.find((x) => x.name.trim().toLowerCase() === String(name ?? "").trim().toLowerCase());
    if (!t) throw new Error(`transformation "${name}" not found`);
    return t;
  };
  const actor = opts.actor ?? "architect";
  const src = (ref: string | null | undefined) => resolveSource(opts.lineage, ref);
  const design = opts.design ?? null;
  const colLineage = (c: AiColumn) => (design && hasColumnLineage(c) ? { lineage: design.columnLineage(c) } : {});
  for (const op of ops) {
    const g = await loadDiagramGraph(diagramId);
    try {
      switch (op.op) {
        case "add_table": {
          if (findEntity(g, op.table)) throw new Error(`table ${op.table} already exists`);
          const r = await createEntity(
            diagramId,
            {
              name: op.table,
              schemaName: op.schema ?? null,
              role: ROLES.includes(op.role ?? "") ? op.role : "entity",
              definition: op.definition ?? "",
              options: (() => {
                const o = stringOptions(op.options);
                const layer = asLayer(o.layer) ?? asLayer(op.schema);
                return medallion && layer ? { ...o, layer } : o;
              })(),
              sourceEntityId: src(op.source).entityId,
              ...(design && op.lineage ? { lineage: design.tableLineage(op.lineage) } : {}),
            },
            actor,
          );
          changes.push(r.change);
          if (medallion) await addToLayerSubmodel(diagramId, r.entity);
          for (const c of op.columns ?? []) {
            const ar = await createAttribute(
              r.entity.id,
              {
                name: c.name,
                dataType: c.type,
                nullable: c.nullable ?? !c.pk,
                isPrimaryKey: !!c.pk,
                isUnique: !!c.unique,
                defaultValue: c.default ?? null,
                definition: c.definition ?? "",
                sourceAttributeId: src(c.source).attributeId,
                ...colLineage(c),
              },
              actor,
            );
            if (ar) changes.push(ar.change);
          }
          break;
        }
        case "update_table": {
          const e = findEntity(g, op.table);
          if (!e) throw new Error(`table ${op.table} not found`);
          const s = op.set ?? {};
          const r = await updateEntity(
            e.id,
            {
              ...(s.name ? { name: s.name } : {}),
              ...(s.schema !== undefined ? { schemaName: s.schema } : {}),
              ...(s.role && ROLES.includes(s.role) ? { role: s.role } : {}),
              ...(s.definition !== undefined ? { definition: s.definition } : {}),
              ...(s.options ? { options: { ...stringOptions(e.options), ...stringOptions(s.options) } } : {}),
              ...(design && s.lineage ? { lineage: design.tableLineage(s.lineage) } : {}),
            },
            actor,
          );
          if (r?.change) changes.push(r.change);
          break;
        }
        case "drop_table": {
          const e = findEntity(g, op.table);
          if (!e) throw new Error(`table ${op.table} not found`);
          const r = await deleteEntity(e.id, actor);
          if (r) changes.push(r.change);
          break;
        }
        case "add_column": {
          const e = findEntity(g, op.table);
          if (!e) throw new Error(`table ${op.table} not found`);
          const c = op.column;
          if (g.attributes.some((a) => a.entityId === e.id && a.name.toLowerCase() === c.name.toLowerCase()))
            throw new Error(`column ${op.table}.${c.name} already exists`);
          const r = await createAttribute(
            e.id,
            {
              name: c.name,
              dataType: c.type,
              nullable: c.nullable ?? !c.pk,
              isPrimaryKey: !!c.pk,
              isUnique: !!c.unique,
              defaultValue: c.default ?? null,
              definition: c.definition ?? "",
              sourceAttributeId: src(c.source).attributeId,
              ...colLineage(c),
            },
            actor,
          );
          if (r) changes.push(r.change);
          break;
        }
        case "update_column": {
          const e = findEntity(g, op.table);
          const a = e && g.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === op.column.toLowerCase());
          if (!a) throw new Error(`column ${op.table}.${op.column} not found`);
          const s = op.set ?? {};
          const r = await updateAttribute(
            a.id,
            {
              ...(s.name ? { name: s.name } : {}),
              ...(s.type ? { dataType: s.type } : {}),
              ...(s.nullable !== undefined ? { nullable: s.nullable } : {}),
              ...(s.pk !== undefined ? { isPrimaryKey: s.pk } : {}),
              ...(s.unique !== undefined ? { isUnique: s.unique } : {}),
              ...(s.default !== undefined ? { defaultValue: s.default } : {}),
              ...(s.definition !== undefined ? { definition: s.definition } : {}),
              ...(design && hasColumnLineage(s)
                ? { lineage: design.columnLineage({ from: s.from ?? (a.lineage?.fieldIds ?? []).map((x) => `F${x}`), expression: s.expression ?? a.lineage?.expression ?? "", serves: s.serves ?? (a.lineage?.demandItemIds ?? []).map((x) => `D${x}`) }) }
                : {}),
            },
            actor,
          );
          if (r?.change) changes.push(r.change);
          break;
        }
        case "drop_column": {
          const e = findEntity(g, op.table);
          const a = e && g.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === op.column.toLowerCase());
          if (!a) throw new Error(`column ${op.table}.${op.column} not found`);
          const r = await deleteAttribute(a.id, actor);
          if (r) changes.push(r.change);
          break;
        }
        case "add_relationship": {
          const p = findEntity(g, op.parent);
          const c = findEntity(g, op.child);
          if (!p || !c) throw new Error(`relationship ${op.parent} -> ${op.child}: table not found`);
          let columnPairs: { parentAttributeId: number; childAttributeId: number }[] | undefined;
          if (op.columns?.length) {
            columnPairs = [];
            for (const [pc, cc] of op.columns) {
              const pa = g.attributes.find((a) => a.entityId === p.id && a.name.toLowerCase() === pc.toLowerCase());
              const ca = g.attributes.find((a) => a.entityId === c.id && a.name.toLowerCase() === cc.toLowerCase());
              if (pa && ca) columnPairs.push({ parentAttributeId: pa.id, childAttributeId: ca.id });
            }
          }
          const r = await createRelationship(
            diagramId,
            {
              parentEntityId: p.id,
              childEntityId: c.id,
              identifying: op.identifying ?? false,
              cardinality: CARDS.includes(op.cardinality ?? "") ? op.cardinality : "zero-or-more",
              parentOptional: op.parentOptional ?? false,
              ...(columnPairs?.length ? { columnPairs } : {}),
            },
            actor,
          );
          changes.push(r.change);
          break;
        }
        case "drop_relationship": {
          const p = findEntity(g, op.parent);
          const c = findEntity(g, op.child);
          const rel = p && c && g.relationships.find((r) => r.parentEntityId === p.id && r.childEntityId === c.id);
          if (!rel) throw new Error(`relationship ${op.parent} -> ${op.child} not found`);
          const r = await deleteRelationship(rel.id, actor);
          if (r) changes.push(r.change);
          break;
        }
        case "update_relationship": {
          const p = findEntity(g, op.parent);
          const c = findEntity(g, op.child);
          const rel = p && c && g.relationships.find((r) => r.parentEntityId === p.id && r.childEntityId === c.id);
          if (!rel) throw new Error(`relationship ${op.parent} -> ${op.child} not found`);
          const s = op.set ?? {};
          const r = await updateRelationship(
            rel.id,
            {
              ...(s.identifying !== undefined ? { identifying: s.identifying } : {}),
              ...(s.cardinality && CARDS.includes(s.cardinality) ? { cardinality: s.cardinality } : {}),
              ...(s.parentOptional !== undefined ? { parentOptional: s.parentOptional } : {}),
            },
            actor,
          );
          if (r?.change) changes.push(r.change);
          break;
        }
        case "add_key":
        case "add_index":
        case "add_check": {
          const e = findEntity(g, op.table);
          if (!e) throw new Error(`table ${op.table} not found`);
          const cols = op.op === "add_check" ? [] : op.columns ?? [];
          const ids = cols.map((cn) => {
            const a = g.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === cn.toLowerCase());
            if (!a) throw new Error(`column ${op.table}.${cn} not found`);
            return a.id;
          });
          const r = await createConstraint(
            e.id,
            {
              name: op.name,
              kind: op.op === "add_key" ? "ak" : op.op === "add_index" ? "ie" : "check",
              attributeIds: ids,
              expression: op.op === "add_check" ? op.expression : null,
              sourceConstraintId: src(op.source).constraintId,
            },
            actor,
          );
          if (r) changes.push(r.change);
          break;
        }
        case "drop_constraint": {
          const e = findEntity(g, op.table);
          const c = e && (g.constraints ?? []).find((x) => x.entityId === e.id && x.name.toLowerCase() === op.name.toLowerCase());
          if (!c) throw new Error(`key/index/check ${op.table}.${op.name} not found`);
          const r = await deleteConstraint(c.id, actor);
          if (r) changes.push(r.change);
          break;
        }
        case "set_column_rules": {
          const e = findEntity(g, op.table);
          const a = e && g.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === op.column.toLowerCase());
          if (!a) throw new Error(`column ${op.table}.${op.column} not found`);
          const r = await updateAttribute(
            a.id,
            {
              ...(op.check !== undefined ? { checkExpression: op.check?.trim() || null } : {}),
              ...(op.allowedValues !== undefined ? { allowedValues: op.allowedValues } : {}),
            },
            actor,
          );
          if (r?.change) changes.push(r.change);
          break;
        }
        case "bind_domain": {
          const e = findEntity(g, op.table);
          const a = e && g.attributes.find((x) => x.entityId === e.id && x.name.toLowerCase() === op.column.toLowerCase());
          if (!a) throw new Error(`column ${op.table}.${op.column} not found`);
          let domainId: number | null = null;
          if (op.domain) {
            const d = await getDiagramRow(diagramId);
            const doms = d ? await listDomains(d.modelId) : [];
            const dom = doms.find((x) => x.name.toLowerCase() === op.domain!.toLowerCase());
            if (!dom) throw new Error(`domain ${op.domain} not found`);
            domainId = dom.id;
          }
          const r = await updateAttribute(a.id, { domainId }, actor);
          if (r?.change) changes.push(r.change);
          break;
        }
        case "add_transformation": {
          if (!medallion) throw new Error("transformations are only tracked on medallion diagrams");
          const warn: string[] = [];
          const row = resolveAiTransformation(op, (ref) => findEntity(g, ref), warn);
          const existing = await listTransformations(diagramId);
          if (existing.some((x) => x.name.toLowerCase() === row.name.toLowerCase())) throw new Error(`transformation "${row.name}" already exists`);
          await db.insert(transformationsTable).values({ ...row, diagramId, ordinal: existing.length });
          notes.push(`Added transformation ${row.name}`);
          errors.push(...warn);
          break;
        }
        case "update_transformation": {
          const t = await findTransformation(op.name);
          const s2 = op.set ?? {};
          const warn: string[] = [];
          const merged = resolveAiTransformation(
            {
              name: s2.name ?? t.name,
              from: s2.from ?? t.fromLayer,
              to: s2.to ?? t.toLayer,
              target: s2.target,
              sources: s2.sources,
              sourceSystem: s2.sourceSystem !== undefined ? s2.sourceSystem : t.sourceSystem,
              loadPattern: s2.loadPattern ?? t.loadPattern,
              logic: s2.logic ?? t.logic,
              columns: s2.columns ?? t.columnMappings,
            },
            (ref) => findEntity(g, ref),
            warn,
          );
          await db
            .update(transformationsTable)
            .set({
              ...merged,
              targetEntityId: s2.target !== undefined ? merged.targetEntityId : t.targetEntityId,
              sourceEntityIds: s2.sources !== undefined ? merged.sourceEntityIds : t.sourceEntityIds,
            })
            .where(eq(transformationsTable.id, t.id));
          notes.push(`Updated transformation ${merged.name}`);
          errors.push(...warn);
          break;
        }
        case "drop_transformation": {
          const t = await findTransformation(op.name);
          await db.delete(transformationsTable).where(eq(transformationsTable.id, t.id));
          notes.push(`Removed transformation ${t.name}`);
          break;
        }
        default:
          throw new Error(`unknown operation ${(op as { op: string }).op}`);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { changes, errors, notes };
}

export const OPS_SPEC = `Operations you may return (applied in order; reference tables by name, columns by name):
- {"op":"add_table","table":"name","schema":"schema or null","role":"entity|fact|dimension|bridge|reference|staging|associative","definition":"...","options":{"partitionBy":"..."},"columns":[{"name":"...","type":"physical type","nullable":false,"pk":true,"unique":false,"default":null,"definition":"..."}]}
- {"op":"update_table","table":"name","set":{"name?":"...","schema?":"...","role?":"...","definition?":"...","options?":{}}}
- {"op":"drop_table","table":"name"}
- {"op":"add_column","table":"name","column":{...same as above}}
- {"op":"update_column","table":"name","column":"name","set":{"name?":"...","type?":"...","nullable?":true,"pk?":false,"unique?":false,"default?":null,"definition?":"..."}}
- {"op":"drop_column","table":"name","column":"name"}
- {"op":"add_relationship","parent":"table","child":"table","identifying":false,"cardinality":"zero-or-more|one-or-more|zero-or-one|exactly-one","parentOptional":false,"columns":[["parent_col","child_col"]]}  (omit columns to migrate the parent's primary key into the child automatically)
- {"op":"drop_relationship","parent":"table","child":"table"}
- {"op":"update_relationship","parent":"table","child":"table","set":{"identifying?":false,"cardinality?":"zero-or-more","parentOptional?":false}}
- {"op":"add_key","table":"name","name":"optional constraint name","columns":["col1","col2"]}  (alternate key = unique constraint, may be composite)
- {"op":"add_index","table":"name","name":"optional index name","columns":["col1"]}  (non-unique index / inversion entry)
- {"op":"add_check","table":"name","name":"optional","expression":"SQL boolean expression"}
- {"op":"drop_constraint","table":"name","name":"key, index or check name"}
- {"op":"set_column_rules","table":"name","column":"name","check":"SQL boolean expression or null","allowedValues":["A","B"]}  (column-level check / allowed values)
- {"op":"bind_domain","table":"name","column":"name","domain":"domain name or null to unbind"}`;

/** Operations the architect may use on this diagram (medallion diagrams also edit transformations). */
export function opsSpecFor(d: DiagramRow) {
  return d.architecture === "medallion" ? `${OPS_SPEC}\n${TRANSFORMATION_OPS_SPEC}` : OPS_SPEC;
}

/** Prompt section with the diagram's transformations (medallion only). */
export async function transformationContext(d: DiagramRow, g: Graph): Promise<string> {
  if (d.architecture !== "medallion") return "";
  return `\nTRANSFORMATIONS (how data moves between layers):\n${describeTransformations(await listTransformations(d.id), g.entities)}\n`;
}

export function architectSystem(target: TargetRow, pack: string, d: DiagramRow) {
  const fmt = formatsForFamily(target.family).find((f) => f.id === d.outputFormat);
  return `${target.persona}

You are the target architect for "${target.name}" inside Data Architect Studio, an ER/Studio-style data modeling tool. You own this physical model together with the user. The user edits the diagram directly and talks with you in chat.
${fmt ? `This physical model will be generated as: ${fmt.label}.` : ""}

${pack}
${d.architecture === "medallion" ? `\n${MEDALLION_GUIDE}\n` : ""}
Rules:
- Ground every recommendation in the target's best practices above. Cite the practice title when relevant.
- Be concise and specific. Use Markdown. Refer to columns as table.column in backticks.
- When the user asks for a change, make it with operations. When a requested change conflicts with best practice, you may still make it if the user insists, but say what the trade-off is.
- Never invent tables or columns that you are not adding with an operation.
- Placeholder names (e.g. new_column, new_table, test_table, column1, temp) say nothing about the data. Do not build keys, grains, dedupe rules or derived columns on them; ask the user what the object holds and what it should be called, and propose a proper name.
- Respond with a single JSON object only, no prose outside JSON.`;
}

// ---------------- conversion ----------------

export type ConversionResult = {
  summary?: string;
  approach?: string;
  tables?: {
    name: string;
    schema?: string | null;
    role?: string;
    definition?: string;
    source?: string | null;
    options?: Record<string, string>;
    columns?: AiColumn[];
    keys?: { name?: string | null; kind?: string; columns?: string[]; expression?: string | null; source?: string | null }[];
  }[];
  relationships?: {
    parent: string;
    child: string;
    identifying?: boolean;
    cardinality?: string;
    parentOptional?: boolean;
    columns?: [string, string][];
  }[];
  decisions?: AiDecision[];
  findings?: AiFinding[];
  transformations?: AiTransformation[];
};

/** Recreate the logical diagram's submodels on the physical diagram, mapping tables via sourceEntityId. */
export async function copySubmodels(logicalDiagramId: number, physicalDiagramId: number, physicalEntities: EntityRow[]) {
  const subs = await listSubmodels(logicalDiagramId);
  const newId = new Map<number, number>();
  // parents before children so each child can point at its copied parent
  const depth = (s: (typeof subs)[number]): number => { let d = 0; let p = s.parentId; while (p != null && d < 50) { d++; p = subs.find((x) => x.id === p)?.parentId ?? null; } return d; };
  for (const s of [...subs].sort((a, b) => depth(a) - depth(b))) {
    const members = s.members.flatMap((m) =>
      physicalEntities.filter((e) => e.sourceEntityId === m.entityId).map((e) => ({ entityId: e.id, x: e.x, y: e.y })),
    );
    if (!members.length) continue;
    const [ns] = await db
      .insert(submodelsTable)
      .values({ diagramId: physicalDiagramId, name: s.name, definition: s.definition, sourceSubmodelId: s.id, parentId: s.parentId != null ? newId.get(s.parentId) ?? null : null })
      .returning();
    newId.set(s.id, ns!.id);
    await db.insert(submodelMembersTable).values(members.map((m) => ({ ...m, submodelId: ns!.id })));
  }
}

// ---------------- chat ----------------

type ChatResult = { reply?: string; operations?: AiOp[]; decisions?: AiDecision[]; findings?: AiFinding[] };

export async function contextFor(d: DiagramRow) {
  if (!d.targetId) return null;
  const target = await loadTarget(d.targetId);
  if (!target) return null;
  return { target, pack: await knowledgePack(target) };
}

/**
 * The Kimball logical architect's persona and knowledge pack (editable in Settings like a target pack), followed by
 * the task-specific instructions.
 */
export async function logicalArchitectSystem(task: string, architectId = LOGICAL_ARCHITECT_ID, fallbackPersona = "You are a senior dimensional modeling architect trained in the Kimball method."): Promise<string> {
  const t = await loadTarget(architectId);
  const pack = t ? await knowledgePack(t, { logical: true }) : "";
  return `${t?.persona ?? fallbackPersona}

${task}

${pack}`;
}

/** The logical architect of the model's design style (Kimball for Star schema, OLTP for normalized). */
export async function logicalSystem(modelId: number) {
  const style = await styleOfModel(modelId);
  return logicalArchitectSystem(
    `${style.chatTask} Ground recommendations in your practices below (cite them by title in decisions). Use platform-neutral logical types only. Be concise and use Markdown. Respond with a single JSON object only.`,
    style.architectId,
    style.persona,
  );
}

/** The tables a message is about: the selection, and tables named in the message (longest names first). */
export function tablesInFocus(g: Graph, content: string, focusEntityIds: number[]): Set<number> {
  const ids = new Set(focusEntityIds.filter((id) => g.entities.some((e) => e.id === id)));
  const text = content.toLowerCase();
  const words = new Set(text.split(/[^a-z0-9_]+/).filter(Boolean));
  for (const e of g.entities) {
    const n = e.name.toLowerCase();
    if (n.length < 3) continue;
    if (words.has(n) || (/[^a-z0-9_]/.test(n) && text.includes(n)) || (e.schemaName && text.includes(`${e.schemaName}.${n}`.toLowerCase()))) ids.add(e.id);
  }
  return ids;
}

/** A failure the user sees in the conversation instead of a broken reply. */
export class ChatIncompleteError extends Error {}

export async function chat(diagramId: number, content: string, focusEntityIds: number[]) {
  const d = (await getDiagramRow(diagramId))!;
  const ctx = await contextFor(d);
  const userMsg = await addMessage(diagramId, "user", content);
  const g = await loadDiagramGraph(diagramId);
  const limits = await requestLimits();
  const history = (
    await db
      .select()
      .from(architectMessagesTable)
      .where(eq(architectMessagesTable.diagramId, diagramId))
      .orderBy(desc(architectMessagesTable.id))
      .limit(21)
  )
    .reverse()
    .filter((m) => m.id !== userMsg.id);
  // the conversation, newest kept whole, older messages shortened to fit
  const histBudget = Math.round(limits.input * 0.1);
  const histLines: string[] = [];
  let used = 0;
  for (const m of [...history].reverse()) {
    let t = `[${m.role}] ${m.content}`;
    if (used + estimateTokens(t) > histBudget) t = `[${m.role}] ${m.content.slice(0, 300)}${m.content.length > 300 ? "…" : ""}`;
    if (used + estimateTokens(t) > histBudget) break;
    used += estimateTokens(t);
    histLines.unshift(t);
  }
  const digest = await decisionDigest(diagramId, Math.round(limits.input * 0.1));
  const ix = new GraphIndex(g);
  const focusIds = tablesInFocus(g, content, focusEntityIds);
  const focus = g.entities.filter((e) => focusEntityIds.includes(e.id));
  const system = ctx ? architectSystem(ctx.target, ctx.pack, d) : await logicalSystem(d.modelId);

  const build = async (mode: "full" | "focused" | "short") => {
    const focused = mode !== "full";
    const design = await designChatContext(d, focused ? focusIds : undefined);
    const modelText = focused
      ? `${await modelSummary(diagramId, g, Math.round(limits.input * 0.15), ix)}

TABLES IN FOCUS (full detail: the selection and the tables this message names):
${focusIds.size ? describeGraph(ix.sub(focusIds)) : "(none: use a lookup for any table you need)"}`
      : describeGraph(g);
    const prompt = `CURRENT MODEL (${d.kind}${d.architecture === "medallion" ? ", medallion" : ""}):
${modelText}
${focused ? "" : await transformationContext(d, g)}${design ? `
${design.prompt}
` : ""}
${digest}
CONVERSATION SO FAR:
${histLines.join("\n\n") || "(none)"}
${focus.length === 1 ? `\nThe user currently has table ${focus[0]!.name} selected.` : focus.length > 1 ? `\nThe user selected these tables together; treat them as the focus of this message (e.g. "these" or "them" means this set): ${focus.map((e) => e.name).join(", ")}.` : ""}

USER: ${content}

${opsSpecFor(d)}
${focused ? `\n${LOOKUP_SPEC}\n` : ""}
Return JSON:
{"reply":"Markdown answer to the user","operations":[...],"decisions":[{"object":"table.column","title":"...","rationale":"...","practice":"... or null"}],"findings":[{"object":"...","severity":"info|warning|critical","message":"...","suggestion":"..."}]}
Only include operations when the user asked for a change (or clearly agreed to your proposal). Add decisions for changes you make.${mode === "short" ? `
Your previous reply to this was too long and was cut off. Keep the reply short. If the change needs very many operations, do a complete first part (at most 40 operations) and say plainly in the reply what is left so the user can ask for it next.` : ""}`;
    return { prompt, design };
  };

  const fits = estimateTokens(describeGraph(g)) < limits.input * 0.45;
  const modes: ("full" | "focused" | "short")[] = fits ? ["full", "focused", "short"] : ["focused", "short"];
  let parsed: ChatResult | null = null;
  let design: Awaited<ReturnType<typeof designChatContext>> = null;
  let lastErr: unknown = null;
  for (const mode of modes) {
    const b = await build(mode);
    try {
      const r = await askWithLookup<ChatResult>({
        system,
        prompt: b.prompt,
        maxOutputTokens: Math.min(limits.output, 16000),
        lookup: (req) => answerLookup(ix, describeGraph, req, Math.round(limits.input * 0.2)),
      });
      parsed = r.value;
      design = b.design;
      break;
    } catch (err) {
      if (!(err instanceof IncompleteReplyError)) throw err;
      lastErr = err;
      logger.warn({ diagramId, mode, reason: err.reason }, "chat reply incomplete; retrying smaller");
    }
  }
  if (!parsed) {
    // nothing partial is applied or shown
    const why = lastErr instanceof IncompleteReplyError && lastErr.reason === "unparseable" ? "its reply could not be read" : "its reply was cut off every time, even in smaller parts";
    const error = `The architect could not finish this request: ${why}. Nothing was changed. Try asking for a smaller part of the change.`;
    const assistant = await addMessage(diagramId, "assistant", `_${error}_`);
    return { messages: [userMsg, assistant], changes: [] as ChangeRow[], error };
  }
  // Edits the user asked for in chat are their own manual changes (recorded on logical diagrams).
  const { changes, errors, notes } = await asManual(() => applyOperations(diagramId, parsed!.operations ?? [], { design: design?.resolver ?? null }));
  if (design) await syncLineageFindings(d.modelId);
  const g2 = await loadDiagramGraph(diagramId);
  await saveDecisions(diagramId, g2, parsed.decisions);
  await saveArchitectFindings(diagramId, g2, parsed.findings);
  if (changes.length || notes.length) await runLint((await getDiagramRow(diagramId))!, ctx?.target.family ?? null);
  const reply =
    (typeof parsed.reply === "string" && parsed.reply.trim() ? parsed.reply : "Done.") + (errors.length ? `\n\n_Some changes could not be applied: ${errors.join("; ")}_` : "");
  const assistant = await addMessage(diagramId, "assistant", reply, [...changes.map((c) => c.summary), ...notes]);
  return { messages: [userMsg, assistant], changes, error: null as string | null };
}

// ---------------- live review ----------------

type ReviewResult = { reply?: string | null; findings?: AiFinding[]; resolved?: string[] };

/** The tables a set of changes touched (by id, or by the object name). */
function changedTables(g: Graph, rows: ChangeRow[]): Set<number> {
  const ix = new GraphIndex(g);
  const ids = new Set<number>();
  const attrEntity = new Map(g.attributes.map((a) => [a.id, a.entityId]));
  for (const c of rows) {
    if (c.objectType === "entity" && c.objectId && ix.byId.has(c.objectId)) ids.add(c.objectId);
    else if (c.objectType === "attribute" && c.objectId && attrEntity.has(c.objectId)) ids.add(attrEntity.get(c.objectId)!);
    else if (c.objectType === "relationship") {
      const r = g.relationships.find((x) => x.id === c.objectId);
      if (r) (ids.add(r.parentEntityId), ids.add(r.childEntityId));
    }
    const name = c.objectName.split(/[.→ ]/)[0] ?? "";
    const e = name ? ix.find(name) : null;
    if (e) ids.add(e.id);
    for (const k of ["entityId", "parentEntityId", "childEntityId"]) {
      for (const side of [c.before, c.after] as Record<string, unknown>[]) {
        const v = side?.[k];
        if (typeof v === "number" && ix.byId.has(v)) ids.add(v);
      }
    }
  }
  return ids;
}

export async function review(diagramId: number): Promise<{ messages: Awaited<ReturnType<typeof addMessage>>[]; changes: ChangeRow[]; error?: string | null }> {
  const d = (await getDiagramRow(diagramId))!;
  const pending = await unreviewedUserChanges(diagramId);
  if (!pending.length) return { messages: [], changes: [] as ChangeRow[] };
  const ctx = await contextFor(d);
  const g = await loadDiagramGraph(diagramId);
  const live = pending.filter((c) => !c.undone);
  const summaries = live.map((c) => c.summary);
  if (!summaries.length) {
    await markChangesReviewed(pending.map((c) => c.id));
    return { messages: [], changes: [] as ChangeRow[] };
  }
  const limits = await requestLimits();
  const ix = new GraphIndex(g);
  const touched = changedTables(g, live);
  const system = ctx ? architectSystem(ctx.target, ctx.pack, d) : await logicalSystem(d.modelId);
  const fits = estimateTokens(describeGraph(g)) < limits.input * 0.45;
  const build = async (focused: boolean) => `The user just edited the model directly in the diagram. Their edits:
${summaries.map((s) => `- ${s}`).join("\n")}

CURRENT MODEL (${d.kind}${d.architecture === "medallion" ? ", medallion" : ""}):
${focused ? `${await modelSummary(diagramId, g, Math.round(limits.input * 0.15), ix)}

TABLES THE EDITS TOUCHED (full detail, with the tables they relate to):
${touched.size ? describeGraph(ix.sub(touched)) : "(the edited tables no longer exist)"}` : describeGraph(g)}
${focused ? "" : await transformationContext(d, g)}
${await decisionDigest(diagramId, Math.round(limits.input * 0.08))}
Review ONLY these edits against the best practices. If an edit is fine, stay silent about it.${d.architecture === "medallion" ? `
This is a medallion model: for every edit, also check what it means for the transformations and the other layers ("Changes ripple through the layers"). If an edit needs follow-up elsewhere (e.g. a new bronze column that silver and gold do not carry yet, a renamed column that a mapping still uses), say exactly what should change in each layer and add one finding per follow-up on the object that needs it, with the change as the suggestion, so the user can resolve it.` : ""} If an edit is questionable (wrong type for the data, lost precision, naming convention break, missing key/index, nullability that contradicts the relationship, Kimball violation), push back briefly: say what concerns you, why, and propose the alternative as a question. Do NOT change the model yourself.
${focused ? `\n${LOOKUP_SPEC}\n` : ""}
Return JSON:
{"reply": "short Markdown message to the user, or null if every edit is fine", "findings":[{"object":"table.column","severity":"info|warning|critical","message":"...","suggestion":"..."}]}`;

  let parsed: ReviewResult | null = null;
  let lastErr: unknown = null;
  for (const focused of fits ? [false, true] : [true]) {
    try {
      parsed = (await askWithLookup<ReviewResult>({ system, prompt: await build(focused), maxOutputTokens: Math.min(limits.output, 8000), lookup: (req) => answerLookup(ix, describeGraph, req, Math.round(limits.input * 0.2)) })).value;
      break;
    } catch (err) {
      lastErr = err;
      if (!(err instanceof IncompleteReplyError)) break;
    }
  }
  if (!parsed) {
    // the edits stay unreviewed so the next review picks them up; the user is told
    const error = `The architect could not review your last edit${summaries.length === 1 ? "" : "s"}: ${describeAiError(lastErr)}`;
    logger.warn({ err: lastErr, diagramId }, "live review failed");
    return { messages: [], changes: [] as ChangeRow[], error };
  }
  await markChangesReviewed(pending.map((c) => c.id));
  await saveArchitectFindings(diagramId, g, parsed.findings);
  const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
  if (!reply || /^(null|none|ok)$/i.test(reply)) return { messages: [], changes: [] as ChangeRow[] };
  const ev = await addMessage(
    diagramId,
    "event",
    summaries.length === 1 ? `You edited the model: ${summaries[0]}` : `You made ${summaries.length} edits:\n${summaries.map((s) => `- ${s}`).join("\n")}`,
  );
  const msg = await addMessage(diagramId, "assistant", reply);
  return { messages: [ev, msg], changes: [] as ChangeRow[] };
}
