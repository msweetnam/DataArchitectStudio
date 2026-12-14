import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  modelsTable,
  diagramsTable,
  entitiesTable,
  attributesTable,
  relationshipsTable,
  changesTable,
  findingsTable,
  targetsTable,
  constraintsTable,
  domainsTable,
  submodelsTable,
  submodelMembersTable,
  viewMembersTable,
  type ViewMemberRow,
  type DiagramRow,
  type ConstraintRow,
  type DomainRow,
  type SubmodelMemberRow,
  type EntityRow,
  type AttributeRow,
  type RelationshipRow,
  type ChangeRow,
  type ColumnPairRow,
  type TableLineage,
  type ColumnLineage,
  designsTable,
  transformationsTable,
  type SubmodelRow,
  type TransformationRow,
} from "@workspace/db";

import { AsyncLocalStorage } from "node:async_hooks";
import { outOfSyncCount } from "./compare";
import { listViews } from "./views";

export type Actor = "user" | "architect" | "import" | "system";

// ---------- manual changes ----------

/**
 * Edits made inside `asManual` count as the user's own changes even when the architect applies them (the user asked
 * for them in chat). Edits with actor "user" always count. The design layer registers hooks to record them.
 */
const manualCtx = new AsyncLocalStorage<boolean>();
export const asManual = <T>(fn: () => Promise<T>): Promise<T> => manualCtx.run(true, fn);
export const notManual = <T>(fn: () => Promise<T>): Promise<T> => manualCtx.run(false, fn);
type ChangeHooks = { manual?: (c: ChangeRow) => Promise<void>; reverted?: (c: ChangeRow) => Promise<void> };
let changeHooks: ChangeHooks = {};
export function setChangeHooks(h: ChangeHooks) {
  changeHooks = h;
}

// ---------- serialization ----------

/**
 * Table options are a string map. The AI sometimes sends numbers or booleans (e.g. scdType: 2),
 * which would break the API response, so values are converted to text (null/undefined dropped).
 */
export function stringOptions(o: unknown): Record<string, string> {
  if (!o || typeof o !== "object" || Array.isArray(o)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (v === null || v === undefined) continue;
    out[k] = typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
  }
  return out;
}

export function serializeAttribute(a: AttributeRow, fkIds: Set<number>) {
  return {
    id: a.id,
    entityId: a.entityId,
    name: a.name,
    dataType: a.dataType,
    nullable: a.nullable,
    isPrimaryKey: a.isPrimaryKey,
    isForeignKey: fkIds.has(a.id),
    isUnique: a.isUnique,
    defaultValue: a.defaultValue,
    definition: a.definition,
    ordinal: a.ordinal,
    sourceAttributeId: a.sourceAttributeId,
    checkExpression: a.checkExpression,
    allowedValues: a.allowedValues ?? [],
    domainId: a.domainId,
  };
}

export function serializeConstraint(c: ConstraintRow) {
  return {
    id: c.id,
    entityId: c.entityId,
    name: c.name,
    kind: c.kind as "ak",
    attributeIds: c.attributeIds ?? [],
    expression: c.expression,
  };
}

export function serializeEntity(e: EntityRow, attrs: AttributeRow[], fkIds: Set<number>, constraints: ConstraintRow[] = []) {
  return {
    id: e.id,
    diagramId: e.diagramId,
    name: e.name,
    schemaName: e.schemaName,
    definition: e.definition,
    role: e.role as "entity",
    x: e.x,
    y: e.y,
    color: e.color,
    sourceEntityId: e.sourceEntityId,
    options: stringOptions(e.options),
    attributes: attrs
      .filter((a) => a.entityId === e.id)
      .sort((a, b) => a.ordinal - b.ordinal || a.id - b.id)
      .map((a) => serializeAttribute(a, fkIds)),
    constraints: constraints
      .filter((c) => c.entityId === e.id)
      .sort((a, b) => a.id - b.id)
      .map(serializeConstraint),
  };
}

export function serializeRelationship(r: RelationshipRow) {
  return {
    id: r.id,
    diagramId: r.diagramId,
    name: r.name,
    parentEntityId: r.parentEntityId,
    childEntityId: r.childEntityId,
    identifying: r.identifying,
    cardinality: r.cardinality as "zero-or-more",
    parentOptional: r.parentOptional,
    columnPairs: r.columnPairs ?? [],
  };
}

export function serializeChange(c: ChangeRow, diagramName?: string | null, modelId?: number | null) {
  return {
    id: c.id,
    diagramId: c.diagramId,
    diagramName: diagramName ?? null,
    modelId: modelId ?? null,
    actor: c.actor as Actor,
    action: c.action as "create",
    objectType: c.objectType as "entity",
    objectId: c.objectId,
    objectName: c.objectName,
    summary: c.summary,
    reviewed: c.reviewed,
    createdAt: c.createdAt,
  };
}

export async function loadDiagramGraph(diagramId: number) {
  const entities = await db
    .select()
    .from(entitiesTable)
    .where(eq(entitiesTable.diagramId, diagramId))
    .orderBy(asc(entitiesTable.id));
  const entityIds = entities.map((e) => e.id);
  const attributes = entityIds.length
    ? await db.select().from(attributesTable).where(inArray(attributesTable.entityId, entityIds))
    : [];
  const relationships = await db
    .select()
    .from(relationshipsTable)
    .where(eq(relationshipsTable.diagramId, diagramId))
    .orderBy(asc(relationshipsTable.id));
  const constraints = entityIds.length
    ? await db.select().from(constraintsTable).where(inArray(constraintsTable.entityId, entityIds)).orderBy(asc(constraintsTable.id))
    : [];
  return { entities, attributes, relationships, constraints };
}

export function fkSet(relationships: RelationshipRow[]): Set<number> {
  const s = new Set<number>();
  for (const r of relationships) for (const p of r.columnPairs ?? []) s.add(p.childAttributeId);
  return s;
}

export async function targetNames(): Promise<Map<string, string>> {
  const rows = await db.select({ id: targetsTable.id, name: targetsTable.name }).from(targetsTable);
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** The design style of a logical diagram that holds a design (null when it was drawn by hand). */
async function designStyleOf(diagramId: number): Promise<string | null> {
  const [row] = await db.select({ style: designsTable.style, designedAt: designsTable.designedAt }).from(designsTable).where(eq(designsTable.diagramId, diagramId));
  return row?.designedAt ? row.style : null;
}

export async function summarizeDiagram(d: DiagramRow, names?: Map<string, string>) {
  const tn = names ?? (await targetNames());
  const [{ count: entityCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(entitiesTable)
    .where(eq(entitiesTable.diagramId, d.id));
  const [{ count: relationshipCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(relationshipsTable)
    .where(eq(relationshipsTable.diagramId, d.id));
  const [{ count: openFindingCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(findingsTable)
    .where(and(eq(findingsTable.diagramId, d.id), eq(findingsTable.status, "open")));
  return {
    id: d.id,
    modelId: d.modelId,
    kind: d.kind as "logical" | "physical",
    targetId: d.targetId,
    targetName: d.targetId ? (tn.get(d.targetId) ?? d.targetId) : null,
    sourceDiagramId: d.sourceDiagramId,
    name: d.name,
    status: d.status as "ready",
    statusMessage: d.statusMessage,
    createdAt: d.createdAt,
    entityCount,
    relationshipCount,
    openFindingCount,
    architecture: d.architecture as "single" | "medallion",
    outOfSyncCount: await outOfSyncCount(d),
    designStyle: d.kind === "logical" ? await designStyleOf(d.id) : null,
    updatedAt: d.updatedAt,
  };
}

export async function getModelDetail(modelId: number) {
  const [m] = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId));
  if (!m) return null;
  const diagrams = await db
    .select()
    .from(diagramsTable)
    .where(eq(diagramsTable.modelId, modelId))
    .orderBy(asc(diagramsTable.id));
  const names = await targetNames();
  const ds = [];
  for (const d of diagrams) ds.push(await summarizeDiagram(d, names));
  return {
    id: m.id,
    name: m.name,
    description: m.description,
    sourceType: m.sourceType,
    keepSampleValues: m.keepSampleValues,
    diagrams: ds,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

export async function getFullDiagram(diagramId: number) {
  const [d] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, diagramId));
  if (!d) return null;
  const { entities, attributes, relationships, constraints } = await loadDiagramGraph(diagramId);
  const fks = fkSet(relationships);
  return {
    diagram: await summarizeDiagram(d),
    entities: entities.map((e) => serializeEntity(e, attributes, fks, constraints)),
    relationships: relationships.map(serializeRelationship),
    submodels: await listSubmodels(diagramId),
    views: await listViews(diagramId),
    domains: await listDomains(d.modelId),
  };
}

export async function getDiagramRow(diagramId: number) {
  const [d] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, diagramId));
  return d ?? null;
}

export async function touchDiagram(diagramId: number) {
  await db.update(diagramsTable).set({ updatedAt: new Date() }).where(eq(diagramsTable.id, diagramId));
  const d = await getDiagramRow(diagramId);
  if (d) await db.update(modelsTable).set({ updatedAt: new Date() }).where(eq(modelsTable.id, d.modelId));
}

// ---------- change log ----------

export type ObjectType = "entity" | "attribute" | "relationship" | "diagram" | "constraint" | "domain";

export async function logChange(c: {
  diagramId: number;
  actor: Actor;
  action: "create" | "update" | "delete" | "undo";
  objectType: ObjectType;
  objectId: number | null;
  objectName: string;
  summary: string;
  before?: unknown;
  after?: unknown;
}): Promise<ChangeRow> {
  const [row] = await db
    .insert(changesTable)
    .values({
      ...c,
      before: c.before ?? null,
      after: c.after ?? null,
      reviewed: c.actor !== "user",
    })
    .returning();
  await touchDiagram(c.diagramId);
  const manual = manualCtx.getStore();
  if (changeHooks.manual && c.action !== "undo" && manual !== false && (c.actor === "user" || manual === true)) await changeHooks.manual(row!);
  return row!;
}

function describeDiff(before: Record<string, unknown>, after: Record<string, unknown>, fields: string[]): string[] {
  const out: string[] = [];
  for (const f of fields) {
    const b = before[f];
    const a = after[f];
    if (JSON.stringify(b) === JSON.stringify(a)) continue;
    const label =
      f === "dataType" ? "type" : f === "isPrimaryKey" ? "primary key" : f === "isUnique" ? "unique" : f === "checkExpression" ? "check" : f === "allowedValues" ? "allowed values" : f === "domainId" ? "domain" : f === "attributeIds" ? "columns" : f;
    if (typeof a === "boolean") out.push(`${label} ${a ? "on" : "off"}`);
    else if (f === "definition") out.push("definition updated");
    else if (f === "lineage") out.push("sources updated");
    else out.push(`${label} ${JSON.stringify(b ?? null)} -> ${JSON.stringify(a ?? null)}`);
  }
  return out;
}

// ---------- entity operations ----------

export type EntityPatch = Partial<{
  name: string;
  schemaName: string | null;
  definition: string;
  role: string;
  color: string | null;
  options: Record<string, string>;
  x: number;
  y: number;
  sourceEntityId: number | null;
  lineage: TableLineage | null;
}>;

async function nextPosition(diagramId: number): Promise<{ x: number; y: number }> {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(entitiesTable)
    .where(eq(entitiesTable.diagramId, diagramId));
  const col = count % 5;
  const row = Math.floor(count / 5);
  return { x: 60 + col * 320, y: 60 + row * 300 };
}

export async function createEntity(diagramId: number, input: EntityPatch & { name: string }, actor: Actor) {
  const pos = input.x !== undefined && input.y !== undefined ? { x: input.x, y: input.y } : await nextPosition(diagramId);
  const [e] = await db
    .insert(entitiesTable)
    .values({
      diagramId,
      name: input.name,
      schemaName: input.schemaName ?? null,
      definition: input.definition ?? "",
      role: input.role ?? "entity",
      color: input.color ?? null,
      options: stringOptions(input.options),
      sourceEntityId: input.sourceEntityId ?? null,
      lineage: input.lineage ?? null,
      ...pos,
    })
    .returning();
  const change = await logChange({
    diagramId,
    actor,
    action: "create",
    objectType: "entity",
    objectId: e!.id,
    objectName: e!.name,
    summary: `Added ${e!.name}`,
    after: { entity: e },
  });
  return { entity: e!, change };
}

export async function updateEntity(entityId: number, patch: EntityPatch, actor: Actor) {
  const [before] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, entityId));
  if (!before) return null;
  const [after] = await db
    .update(entitiesTable)
    .set(patch.options ? { ...patch, options: stringOptions(patch.options) } : patch)
    .where(eq(entitiesTable.id, entityId))
    .returning();
  const diffs = describeDiff(before, after!, ["name", "schemaName", "role", "definition", "color", "options", "lineage"]);
  let change: ChangeRow | null = null;
  if (diffs.length) {
    change = await logChange({
      diagramId: before.diagramId,
      actor,
      action: "update",
      objectType: "entity",
      objectId: entityId,
      objectName: after!.name,
      summary: `Changed ${before.name}: ${diffs.join(", ")}`,
      before: { entity: before },
      after: { entity: after },
    });
  }
  return { entity: after!, change };
}

export async function deleteEntity(entityId: number, actor: Actor) {
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, entityId));
  if (!e) return null;
  const attrs = await db.select().from(attributesTable).where(eq(attributesTable.entityId, entityId));
  const rels = await db
    .select()
    .from(relationshipsTable)
    .where(
      and(
        eq(relationshipsTable.diagramId, e.diagramId),
        sql`(${relationshipsTable.parentEntityId} = ${entityId} OR ${relationshipsTable.childEntityId} = ${entityId})`,
      ),
    );
  const cons = await db.select().from(constraintsTable).where(eq(constraintsTable.entityId, entityId));
  const members = await db.select().from(submodelMembersTable).where(eq(submodelMembersTable.entityId, entityId));
  // view memberships go with the table (cascade); kept here so undo puts the table back in its views
  const viewMembers = await db.select().from(viewMembersTable).where(eq(viewMembersTable.entityId, entityId));
  await db.delete(entitiesTable).where(eq(entitiesTable.id, entityId));
  const change = await logChange({
    diagramId: e.diagramId,
    actor,
    action: "delete",
    objectType: "entity",
    objectId: entityId,
    objectName: e.name,
    summary: `Deleted ${e.name}${rels.length ? ` and ${rels.length} relationship(s)` : ""}`,
    before: { entity: e, attributes: attrs, relationships: rels, constraints: cons, members, viewMembers },
  });
  return { change };
}

// ---------- attribute operations ----------

export type AttributePatch = Partial<{
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isUnique: boolean;
  defaultValue: string | null;
  definition: string;
  ordinal: number;
  sourceAttributeId: number | null;
  checkExpression: string | null;
  allowedValues: string[];
  domainId: number | null;
  lineage: ColumnLineage | null;
}>;

/** Fields a domain controls on its bound attributes. Physical attributes keep their own (target-specific) type. */
export function domainFields(d: DomainRow, physical: boolean): AttributePatch {
  return {
    ...(physical ? {} : { dataType: d.dataType }),
    nullable: d.nullable,
    defaultValue: d.defaultValue,
    checkExpression: d.checkExpression,
    allowedValues: d.allowedValues ?? [],
    ...(d.definition ? { definition: d.definition } : {}),
  };
}

async function applyDomainBinding(diagramId: number, patch: AttributePatch): Promise<AttributePatch> {
  if (!patch.domainId) return patch;
  const [dom] = await db.select().from(domainsTable).where(eq(domainsTable.id, patch.domainId));
  if (!dom) throw new Error("Domain not found");
  const d = await getDiagramRow(diagramId);
  if (!d || d.modelId !== dom.modelId) throw new Error("Domain belongs to another model");
  const bound = domainFields(dom, d.kind === "physical");
  if (patch.isPrimaryKey) bound.nullable = false;
  return { ...patch, ...bound };
}

export async function createAttribute(
  entityId: number,
  input: AttributePatch & { name: string; dataType: string },
  actor: Actor,
) {
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, entityId));
  if (!e) return null;
  let ordinal = input.ordinal;
  if (ordinal === undefined) {
    const [{ max }] = await db
      .select({ max: sql<number>`coalesce(max(${attributesTable.ordinal}), -1)::int` })
      .from(attributesTable)
      .where(eq(attributesTable.entityId, entityId));
    ordinal = max + 1;
  }
  input = await applyDomainBinding(e.diagramId, input) as typeof input;
  const isPk = input.isPrimaryKey ?? false;
  const [a] = await db
    .insert(attributesTable)
    .values({
      entityId,
      name: input.name,
      dataType: input.dataType,
      nullable: isPk ? false : (input.nullable ?? true),
      isPrimaryKey: isPk,
      isUnique: input.isUnique ?? false,
      defaultValue: input.defaultValue ?? null,
      definition: input.definition ?? "",
      ordinal,
      sourceAttributeId: input.sourceAttributeId ?? null,
      checkExpression: input.checkExpression ?? null,
      allowedValues: input.allowedValues ?? [],
      domainId: input.domainId ?? null,
      lineage: input.lineage ?? null,
    })
    .returning();
  const change = await logChange({
    diagramId: e.diagramId,
    actor,
    action: "create",
    objectType: "attribute",
    objectId: a!.id,
    objectName: `${e.name}.${a!.name}`,
    summary: `Added ${e.name}.${a!.name} ${a!.dataType}${a!.isPrimaryKey ? " (PK)" : ""}${a!.nullable ? "" : " NOT NULL"}`,
    after: { attribute: a },
  });
  return { attribute: a!, entity: e, change };
}

export async function updateAttribute(attributeId: number, patch: AttributePatch, actor: Actor) {
  const [before] = await db.select().from(attributesTable).where(eq(attributesTable.id, attributeId));
  if (!before) return null;
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, before.entityId));
  const next = await applyDomainBinding(e!.diagramId, { ...patch });
  const willBePk = next.isPrimaryKey ?? before.isPrimaryKey;
  if (next.isPrimaryKey === true || (willBePk && next.nullable !== undefined)) next.nullable = false;
  const [after] = await db.update(attributesTable).set(next).where(eq(attributesTable.id, attributeId)).returning();
  const diffs = describeDiff(before, after!, [
    "name",
    "dataType",
    "nullable",
    "isPrimaryKey",
    "isUnique",
    "defaultValue",
    "definition",
    "checkExpression",
    "allowedValues",
    "domainId",
    "lineage",
  ]);
  let change: ChangeRow | null = null;
  if (diffs.length) {
    // An edited column invalidates the architect's earlier flags on it; a new review re-flags if needed.
    await db
      .update(findingsTable)
      .set({ status: "resolved" })
      .where(
        and(
          eq(findingsTable.attributeId, attributeId),
          eq(findingsTable.source, "architect"),
          eq(findingsTable.status, "open"),
        ),
      );
    change = await logChange({
      diagramId: e!.diagramId,
      actor,
      action: "update",
      objectType: "attribute",
      objectId: attributeId,
      objectName: `${e!.name}.${after!.name}`,
      summary: `Changed ${e!.name}.${before.name}: ${diffs.join(", ")}`,
      before: { attribute: before },
      after: { attribute: after },
    });
  }
  return { attribute: after!, entity: e!, change };
}

export async function deleteAttribute(attributeId: number, actor: Actor) {
  const [a] = await db.select().from(attributesTable).where(eq(attributesTable.id, attributeId));
  if (!a) return null;
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, a.entityId));
  const rels = await db.select().from(relationshipsTable).where(eq(relationshipsTable.diagramId, e!.diagramId));
  const affected = rels.filter((r) =>
    (r.columnPairs ?? []).some((p) => p.parentAttributeId === attributeId || p.childAttributeId === attributeId),
  );
  for (const r of affected) {
    const pairs = (r.columnPairs ?? []).filter(
      (p) => p.parentAttributeId !== attributeId && p.childAttributeId !== attributeId,
    );
    await db.update(relationshipsTable).set({ columnPairs: pairs }).where(eq(relationshipsTable.id, r.id));
  }
  const cons = (await db.select().from(constraintsTable).where(eq(constraintsTable.entityId, a.entityId))).filter((c) =>
    (c.attributeIds ?? []).includes(attributeId),
  );
  for (const c of cons) {
    const ids = (c.attributeIds ?? []).filter((x) => x !== attributeId);
    if (ids.length === 0 && c.kind !== "check") await db.delete(constraintsTable).where(eq(constraintsTable.id, c.id));
    else await db.update(constraintsTable).set({ attributeIds: ids }).where(eq(constraintsTable.id, c.id));
  }
  await db.delete(attributesTable).where(eq(attributesTable.id, attributeId));
  const change = await logChange({
    diagramId: e!.diagramId,
    actor,
    action: "delete",
    objectType: "attribute",
    objectId: attributeId,
    objectName: `${e!.name}.${a.name}`,
    summary: `Deleted ${e!.name}.${a.name}${cons.length ? ` (removed from ${cons.map((c) => c.name).join(", ")})` : ""}`,
    before: { attribute: a, relationships: affected, constraints: cons },
  });
  return { change };
}

// ---------- relationship operations ----------

export type RelationshipInput = {
  name?: string;
  parentEntityId: number;
  childEntityId: number;
  identifying?: boolean;
  cardinality?: string;
  parentOptional?: boolean;
  columnPairs?: ColumnPairRow[];
};

export async function createRelationship(diagramId: number, input: RelationshipInput, actor: Actor) {
  const [parent] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, input.parentEntityId));
  const [child] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, input.childEntityId));
  if (!parent || !child || parent.diagramId !== diagramId || child.diagramId !== diagramId) {
    throw new Error("Parent and child must be entities in this diagram");
  }
  const identifying = input.identifying ?? false;
  const createdAttributes: AttributeRow[] = [];
  let pairs = input.columnPairs;
  if (!pairs || pairs.length === 0) {
    // ER/Studio-style key migration: copy parent PK into the child as FK columns
    const parentPk = (
      await db.select().from(attributesTable).where(eq(attributesTable.entityId, parent.id))
    ).filter((a) => a.isPrimaryKey);
    const childAttrs = await db.select().from(attributesTable).where(eq(attributesTable.entityId, child.id));
    pairs = [];
    let ordinal = childAttrs.reduce((m, a) => Math.max(m, a.ordinal), -1) + 1;
    for (const pk of parentPk) {
      const existing = childAttrs.find((a) => a.name.toLowerCase() === pk.name.toLowerCase());
      if (existing) {
        pairs.push({ parentAttributeId: pk.id, childAttributeId: existing.id });
        continue;
      }
      const [na] = await db
        .insert(attributesTable)
        .values({
          entityId: child.id,
          name: pk.name,
          dataType: pk.dataType,
          nullable: identifying ? false : !!input.parentOptional,
          isPrimaryKey: identifying,
          isUnique: false,
          definition: pk.definition,
          ordinal: ordinal++,
        })
        .returning();
      createdAttributes.push(na!);
      pairs.push({ parentAttributeId: pk.id, childAttributeId: na!.id });
    }
  }
  const [r] = await db
    .insert(relationshipsTable)
    .values({
      diagramId,
      name: input.name ?? `${parent.name}_${child.name}`,
      parentEntityId: parent.id,
      childEntityId: child.id,
      identifying,
      cardinality: input.cardinality ?? "zero-or-more",
      parentOptional: input.parentOptional ?? false,
      columnPairs: pairs,
    })
    .returning();
  const change = await logChange({
    diagramId,
    actor,
    action: "create",
    objectType: "relationship",
    objectId: r!.id,
    objectName: r!.name,
    summary: `Related ${parent.name} -> ${child.name} (${identifying ? "identifying" : "non-identifying"}, ${r!.cardinality})${createdAttributes.length ? `; migrated ${createdAttributes.map((a) => a.name).join(", ")}` : ""}`,
    after: { relationship: r, createdAttributes },
  });
  return { relationship: r!, change };
}

export async function updateRelationship(
  relationshipId: number,
  patch: Partial<{ name: string; identifying: boolean; cardinality: string; parentOptional: boolean }>,
  actor: Actor,
) {
  const [before] = await db.select().from(relationshipsTable).where(eq(relationshipsTable.id, relationshipId));
  if (!before) return null;
  const [after] = await db
    .update(relationshipsTable)
    .set(patch)
    .where(eq(relationshipsTable.id, relationshipId))
    .returning();
  const diffs = describeDiff(before, after!, ["name", "identifying", "cardinality", "parentOptional"]);
  let change: ChangeRow | null = null;
  if (diffs.length) {
    change = await logChange({
      diagramId: before.diagramId,
      actor,
      action: "update",
      objectType: "relationship",
      objectId: relationshipId,
      objectName: after!.name,
      summary: `Changed relationship ${before.name}: ${diffs.join(", ")}`,
      before: { relationship: before },
      after: { relationship: after },
    });
  }
  return { relationship: after!, change };
}

export async function deleteRelationship(relationshipId: number, actor: Actor) {
  const [r] = await db.select().from(relationshipsTable).where(eq(relationshipsTable.id, relationshipId));
  if (!r) return null;
  await db.delete(relationshipsTable).where(eq(relationshipsTable.id, relationshipId));
  const change = await logChange({
    diagramId: r.diagramId,
    actor,
    action: "delete",
    objectType: "relationship",
    objectId: relationshipId,
    objectName: r.name,
    summary: `Deleted relationship ${r.name}`,
    before: { relationship: r },
  });
  return { change };
}

// ---------- undo ----------

type Snapshot = {
  entity?: EntityRow;
  attribute?: AttributeRow;
  attributes?: AttributeRow[];
  relationship?: RelationshipRow;
  relationships?: RelationshipRow[];
  createdAttributes?: AttributeRow[];
  constraint?: ConstraintRow;
  constraints?: ConstraintRow[];
  members?: SubmodelMemberRow[];
  viewMembers?: ViewMemberRow[];
  domain?: DomainRow;
  boundAttributes?: AttributeRow[];
  restore?: RestoreUndo;
};

/**
 * What undoing a version restore needs: the change rows the restore wrote (reverted newest first) and the parts of
 * the diagram that are not in the change log (positions, submodels, transformations) as they were before it.
 */
export type RestoreUndo = {
  changeIds: number[];
  positions: { id: number; x: number; y: number }[];
  submodels: SubmodelRow[];
  members: SubmodelMemberRow[];
  transformations: Omit<TransformationRow, "updatedAt">[];
};

/** Put a diagram's submodels (with members) and transformations back to the given rows, keeping their ids. */
export async function replaceViews(
  diagramId: number,
  v: { submodels: SubmodelRow[]; members: SubmodelMemberRow[]; transformations: Omit<TransformationRow, "updatedAt">[] },
) {
  await db.delete(submodelsTable).where(eq(submodelsTable.diagramId, diagramId));
  await db.delete(transformationsTable).where(eq(transformationsTable.diagramId, diagramId));
  if (v.submodels.length) await db.insert(submodelsTable).values(v.submodels.map((s) => ({ ...s, diagramId })));
  const live = new Set(
    (await db.select({ id: entitiesTable.id }).from(entitiesTable).where(eq(entitiesTable.diagramId, diagramId))).map((e) => e.id),
  );
  const members = v.members.filter((m) => live.has(m.entityId));
  if (members.length) await db.insert(submodelMembersTable).values(members);
  if (v.transformations.length)
    await db.insert(transformationsTable).values(
      v.transformations.map(({ ...t }) => {
        delete (t as { updatedAt?: unknown }).updatedAt;
        return { ...t, diagramId, targetEntityId: t.targetEntityId && live.has(t.targetEntityId) ? t.targetEntityId : null };
      }),
    );
}

async function revertRestore(diagramId: number, r: RestoreUndo) {
  const rows = r.changeIds.length
    ? await db.select().from(changesTable).where(and(inArray(changesTable.id, r.changeIds), eq(changesTable.undone, false)))
    : [];
  for (const c of rows.sort((a, b) => b.id - a.id)) await revertChange(c);
  for (const p of r.positions)
    await db.update(entitiesTable).set({ x: p.x, y: p.y }).where(and(eq(entitiesTable.id, p.id), eq(entitiesTable.diagramId, diagramId)));
  await replaceViews(diagramId, r);
}

async function restoreConstraints(rows: ConstraintRow[] | undefined) {
  for (const c of rows ?? []) {
    const { id, ...rest } = c;
    await db.insert(constraintsTable).values(c).onConflictDoUpdate({ target: constraintsTable.id, set: rest });
  }
}

function revive<T extends Record<string, unknown>>(row: T): T {
  // JSON round-trip turns dates into strings; our snapshotted rows have no dates except none. Keep as-is.
  return row;
}

export async function lastUndoable(diagramId: number): Promise<ChangeRow | null> {
  const [last] = await db
    .select()
    .from(changesTable)
    .where(
      and(
        eq(changesTable.diagramId, diagramId),
        eq(changesTable.undone, false),
        sql`${changesTable.action} <> 'undo'`,
        sql`${changesTable.actor} <> 'import'`,
      ),
    )
    .orderBy(desc(changesTable.id))
    .limit(1);
  return last ?? null;
}

export async function undoLast(diagramId: number): Promise<ChangeRow | null> {
  const last = await lastUndoable(diagramId);
  if (!last) return null;
  return revertChange(last);
}

/**
 * Revert one change from its snapshots and log the undo. Callers make sure nothing later depends on it (undoLast
 * takes the newest; batch undo checks that later edits did not touch the same objects).
 */
export async function revertChange(last: ChangeRow): Promise<ChangeRow> {
  const diagramId = last.diagramId;
  const before = (last.before ?? {}) as Snapshot;
  const after = (last.after ?? {}) as Snapshot;

  if (last.objectType === "diagram" && before.restore) {
    await revertRestore(diagramId, before.restore);
  } else if (last.action === "create") {
    if (last.objectType === "entity" && last.objectId) {
      await db.delete(entitiesTable).where(eq(entitiesTable.id, last.objectId));
    } else if (last.objectType === "attribute" && last.objectId) {
      await db.delete(attributesTable).where(eq(attributesTable.id, last.objectId));
    } else if (last.objectType === "constraint" && last.objectId) {
      await db.delete(constraintsTable).where(eq(constraintsTable.id, last.objectId));
    } else if (last.objectType === "domain" && last.objectId) {
      await db.update(attributesTable).set({ domainId: null }).where(eq(attributesTable.domainId, last.objectId));
      await db.delete(domainsTable).where(eq(domainsTable.id, last.objectId));
    } else if (last.objectType === "relationship" && last.objectId) {
      await db.delete(relationshipsTable).where(eq(relationshipsTable.id, last.objectId));
      const created = after.createdAttributes ?? [];
      if (created.length) {
        await db.delete(attributesTable).where(inArray(attributesTable.id, created.map((a) => a.id)));
      }
    }
  } else if (last.action === "update") {
    if (before.entity) {
      const { id, ...rest } = before.entity;
      await db.update(entitiesTable).set(revive(rest)).where(eq(entitiesTable.id, id));
    } else if (before.attribute) {
      const { id, ...rest } = before.attribute;
      await db.update(attributesTable).set(revive(rest)).where(eq(attributesTable.id, id));
    } else if (before.relationship) {
      const { id, ...rest } = before.relationship;
      await db.update(relationshipsTable).set(revive(rest)).where(eq(relationshipsTable.id, id));
    } else if (before.constraint) {
      await restoreConstraints([before.constraint]);
    } else if (before.domain) {
      const { id, ...rest } = before.domain;
      await db.update(domainsTable).set(rest).where(eq(domainsTable.id, id));
      for (const a of before.boundAttributes ?? []) {
        const { id: aid, ...arest } = a;
        await db.update(attributesTable).set(arest).where(eq(attributesTable.id, aid));
      }
    }
  } else if (last.action === "delete") {
    if (before.entity) {
      await db.insert(entitiesTable).values(before.entity).onConflictDoNothing();
      if (before.attributes?.length) await db.insert(attributesTable).values(before.attributes).onConflictDoNothing();
      for (const r of before.relationships ?? []) {
        await db.insert(relationshipsTable).values(r).onConflictDoNothing();
      }
      await restoreConstraints(before.constraints);
      // Only into submodels that still exist (a version restore may have replaced them; its undo puts them back).
      const mem = before.members ?? [];
      const subIds = mem.length
        ? new Set((await db.select({ id: submodelsTable.id }).from(submodelsTable).where(inArray(submodelsTable.id, [...new Set(mem.map((m) => m.submodelId))]))).map((x) => x.id))
        : new Set<number>();
      for (const m of mem) if (subIds.has(m.submodelId)) await db.insert(submodelMembersTable).values(m).onConflictDoNothing();
      // the view may have been deleted since: only restore into views that still exist
      for (const m of before.viewMembers ?? []) await db.execute(sql`insert into diagram_view_members (id, view_id, entity_id, x, y) select ${m.id}, ${m.viewId}, ${m.entityId}, ${m.x}, ${m.y} where exists (select 1 from diagram_views where id = ${m.viewId}) on conflict do nothing`);
    } else if (before.attribute) {
      await db.insert(attributesTable).values(before.attribute).onConflictDoNothing();
      for (const r of before.relationships ?? []) {
        await db
          .update(relationshipsTable)
          .set({ columnPairs: r.columnPairs })
          .where(eq(relationshipsTable.id, r.id));
      }
      await restoreConstraints(before.constraints);
    } else if (before.constraint) {
      await restoreConstraints([before.constraint]);
    } else if (before.domain) {
      await db.insert(domainsTable).values(before.domain).onConflictDoNothing();
      const ids = (before.boundAttributes ?? []).map((a) => a.id);
      if (ids.length) await db.update(attributesTable).set({ domainId: before.domain.id }).where(inArray(attributesTable.id, ids));
    } else if (before.relationship) {
      await db.insert(relationshipsTable).values(before.relationship).onConflictDoNothing();
    }
  }

  await db.update(changesTable).set({ undone: true }).where(eq(changesTable.id, last.id));
  if (changeHooks.reverted) await changeHooks.reverted(last);
  const undoEntry = await logChange({
    diagramId,
    actor: "user",
    action: "undo",
    objectType: last.objectType as "entity",
    objectId: last.objectId,
    objectName: last.objectName,
    summary: `Undid: ${last.summary}`,
  });
  return undoEntry;
}

export async function markChangesReviewed(ids: number[]) {
  if (!ids.length) return;
  await db.update(changesTable).set({ reviewed: true }).where(inArray(changesTable.id, ids));
}

export async function unreviewedUserChanges(diagramId: number) {
  return db
    .select()
    .from(changesTable)
    .where(
      and(eq(changesTable.diagramId, diagramId), eq(changesTable.reviewed, false), eq(changesTable.actor, "user")),
    )
    .orderBy(asc(changesTable.id));
}

// ---------- constraints (alternate keys, inversion entries, checks) ----------

export type ConstraintInput = {
  name?: string;
  kind: "ak" | "ie" | "check";
  attributeIds?: number[];
  expression?: string | null;
  sourceConstraintId?: number | null;
};

function constraintLabel(kind: string) {
  return kind === "ak" ? "alternate key" : kind === "ie" ? "index" : "check";
}

async function validConstraintAttrs(entityId: number, ids: number[]) {
  const attrs = await db.select().from(attributesTable).where(eq(attributesTable.entityId, entityId));
  const known = new Set(attrs.map((a) => a.id));
  const bad = ids.filter((x) => !known.has(x));
  if (bad.length) throw new Error("Constraint columns must belong to the same table");
  return attrs;
}

export async function createConstraint(entityId: number, input: ConstraintInput, actor: Actor) {
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, entityId));
  if (!e) return null;
  const ids = [...new Set(input.attributeIds ?? [])];
  const attrs = await validConstraintAttrs(entityId, ids);
  if (input.kind === "check" && !input.expression?.trim()) throw new Error("A check constraint needs an expression");
  if (input.kind !== "check" && ids.length === 0) throw new Error("Pick at least one column");
  const existing = await db.select().from(constraintsTable).where(eq(constraintsTable.entityId, entityId));
  const prefix = input.kind === "ak" ? "ak" : input.kind === "ie" ? "ix" : "ck";
  let name = input.name?.trim();
  if (!name) {
    const cols = ids.map((x) => attrs.find((a) => a.id === x)!.name);
    name = `${prefix}_${e.name}${cols.length ? `_${cols.join("_")}` : ""}`.slice(0, 63);
    let n = 2;
    const base = name;
    while (existing.some((c) => c.name.toLowerCase() === name!.toLowerCase())) name = `${base}_${n++}`;
  }
  const [c] = await db
    .insert(constraintsTable)
    .values({
      entityId,
      name,
      kind: input.kind,
      attributeIds: ids,
      expression: input.expression?.trim() || null,
      sourceConstraintId: input.sourceConstraintId ?? null,
    })
    .returning();
  const cols = ids.map((x) => attrs.find((a) => a.id === x)!.name).join(", ");
  const change = await logChange({
    diagramId: e.diagramId,
    actor,
    action: "create",
    objectType: "constraint",
    objectId: c!.id,
    objectName: `${e.name}.${c!.name}`,
    summary: `Added ${constraintLabel(c!.kind)} ${c!.name} on ${e.name}${input.kind === "check" ? ` CHECK (${c!.expression})` : ` (${cols})`}`,
    after: { constraint: c },
  });
  return { constraint: c!, entity: e, change };
}

export async function updateConstraint(
  constraintId: number,
  patch: Partial<{ name: string; attributeIds: number[]; expression: string | null }>,
  actor: Actor,
) {
  const [before] = await db.select().from(constraintsTable).where(eq(constraintsTable.id, constraintId));
  if (!before) return null;
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, before.entityId));
  const next = { ...patch };
  if (next.attributeIds) {
    next.attributeIds = [...new Set(next.attributeIds)];
    await validConstraintAttrs(before.entityId, next.attributeIds);
    if (before.kind !== "check" && next.attributeIds.length === 0) throw new Error("Pick at least one column");
  }
  if (next.expression !== undefined) next.expression = next.expression?.trim() || null;
  if (before.kind === "check" && next.expression === null) throw new Error("A check constraint needs an expression");
  const [after] = await db.update(constraintsTable).set(next).where(eq(constraintsTable.id, constraintId)).returning();
  const diffs = describeDiff(before, after!, ["name", "attributeIds", "expression"]);
  let change: ChangeRow | null = null;
  if (diffs.length) {
    change = await logChange({
      diagramId: e!.diagramId,
      actor,
      action: "update",
      objectType: "constraint",
      objectId: constraintId,
      objectName: `${e!.name}.${after!.name}`,
      summary: `Changed ${constraintLabel(before.kind)} ${before.name}: ${diffs.join(", ")}`,
      before: { constraint: before },
      after: { constraint: after },
    });
  }
  return { constraint: after!, entity: e!, change };
}

export async function deleteConstraint(constraintId: number, actor: Actor) {
  const [c] = await db.select().from(constraintsTable).where(eq(constraintsTable.id, constraintId));
  if (!c) return null;
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, c.entityId));
  await db.delete(constraintsTable).where(eq(constraintsTable.id, constraintId));
  const change = await logChange({
    diagramId: e!.diagramId,
    actor,
    action: "delete",
    objectType: "constraint",
    objectId: constraintId,
    objectName: `${e!.name}.${c.name}`,
    summary: `Deleted ${constraintLabel(c.kind)} ${c.name} on ${e!.name}`,
    before: { constraint: c },
  });
  return { change, entity: e! };
}

// ---------- domains ----------

export type DomainPatch = Partial<{
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  checkExpression: string | null;
  allowedValues: string[];
  definition: string;
}>;

export async function listDomains(modelId: number) {
  const rows = await db.select().from(domainsTable).where(eq(domainsTable.modelId, modelId)).orderBy(asc(domainsTable.name));
  const counts = rows.length
    ? await db
        .select({ domainId: attributesTable.domainId, count: sql<number>`count(*)::int` })
        .from(attributesTable)
        .where(inArray(attributesTable.domainId, rows.map((r) => r.id)))
        .groupBy(attributesTable.domainId)
    : [];
  const byId = new Map(counts.map((c) => [c.domainId, c.count]));
  return rows.map((d) => serializeDomain(d, byId.get(d.id) ?? 0));
}

export function serializeDomain(d: DomainRow, usageCount: number) {
  return {
    id: d.id,
    modelId: d.modelId,
    name: d.name,
    dataType: d.dataType,
    nullable: d.nullable,
    defaultValue: d.defaultValue,
    checkExpression: d.checkExpression,
    allowedValues: d.allowedValues ?? [],
    definition: d.definition,
    usageCount,
  };
}

/** Domain changes are logged (and undone) on the model's logical diagram. */
async function logicalDiagramId(modelId: number): Promise<number | null> {
  const [d] = await db
    .select()
    .from(diagramsTable)
    .where(and(eq(diagramsTable.modelId, modelId), eq(diagramsTable.kind, "logical")))
    .orderBy(asc(diagramsTable.id))
    .limit(1);
  return d?.id ?? null;
}

async function boundAttributes(domainId: number) {
  return db.select().from(attributesTable).where(eq(attributesTable.domainId, domainId));
}

/** Diagram ids touched by a set of attributes, for relinting. */
export async function diagramsOfAttributes(attrs: AttributeRow[]): Promise<number[]> {
  const entityIds = [...new Set(attrs.map((a) => a.entityId))];
  if (!entityIds.length) return [];
  const rows = await db.select({ diagramId: entitiesTable.diagramId }).from(entitiesTable).where(inArray(entitiesTable.id, entityIds));
  return [...new Set(rows.map((r) => r.diagramId))];
}

export async function createDomain(modelId: number, input: DomainPatch & { name: string; dataType: string }, actor: Actor) {
  const [d] = await db
    .insert(domainsTable)
    .values({
      modelId,
      name: input.name,
      dataType: input.dataType,
      nullable: input.nullable ?? true,
      defaultValue: input.defaultValue ?? null,
      checkExpression: input.checkExpression ?? null,
      allowedValues: input.allowedValues ?? [],
      definition: input.definition ?? "",
    })
    .returning();
  const diagramId = await logicalDiagramId(modelId);
  if (diagramId) {
    await logChange({
      diagramId,
      actor,
      action: "create",
      objectType: "domain",
      objectId: d!.id,
      objectName: d!.name,
      summary: `Added domain ${d!.name} ${d!.dataType}`,
      after: { domain: d },
    });
  }
  return d!;
}

export async function updateDomain(domainId: number, patch: DomainPatch, actor: Actor) {
  const [before] = await db.select().from(domainsTable).where(eq(domainsTable.id, domainId));
  if (!before) return null;
  const bound = await boundAttributes(domainId);
  const [after] = await db.update(domainsTable).set(patch).where(eq(domainsTable.id, domainId)).returning();
  const diffs = describeDiff(before, after!, ["name", "dataType", "nullable", "defaultValue", "checkExpression", "allowedValues", "definition"]);
  if (!diffs.length) return { domain: after!, touchedDiagrams: [] as number[], usageCount: bound.length };
  // Propagate to bound attributes; physical ones keep their own type.
  const diagramKinds = new Map<number, string>();
  const touched = await diagramsOfAttributes(bound);
  for (const id of touched) diagramKinds.set(id, (await getDiagramRow(id))?.kind ?? "logical");
  const entRows = bound.length
    ? await db.select().from(entitiesTable).where(inArray(entitiesTable.id, [...new Set(bound.map((a) => a.entityId))]))
    : [];
  const entDiagram = new Map(entRows.map((e) => [e.id, e.diagramId]));
  for (const a of bound) {
    const physical = diagramKinds.get(entDiagram.get(a.entityId)!) === "physical";
    const f = domainFields(after!, physical);
    if (a.isPrimaryKey) f.nullable = false;
    await db.update(attributesTable).set(f).where(eq(attributesTable.id, a.id));
  }
  const diagramId = await logicalDiagramId(before.modelId);
  if (diagramId) {
    await logChange({
      diagramId,
      actor,
      action: "update",
      objectType: "domain",
      objectId: domainId,
      objectName: after!.name,
      summary: `Changed domain ${before.name}: ${diffs.join(", ")}${bound.length ? `; updated ${bound.length} bound attribute(s)` : ""}`,
      before: { domain: before, boundAttributes: bound },
      after: { domain: after },
    });
  }
  for (const id of touched) await touchDiagram(id);
  return { domain: after!, touchedDiagrams: touched, usageCount: bound.length };
}

export async function deleteDomain(domainId: number, actor: Actor) {
  const [d] = await db.select().from(domainsTable).where(eq(domainsTable.id, domainId));
  if (!d) return null;
  const bound = await boundAttributes(domainId);
  await db.update(attributesTable).set({ domainId: null }).where(eq(attributesTable.domainId, domainId));
  await db.delete(domainsTable).where(eq(domainsTable.id, domainId));
  const diagramId = await logicalDiagramId(d.modelId);
  if (diagramId) {
    await logChange({
      diagramId,
      actor,
      action: "delete",
      objectType: "domain",
      objectId: domainId,
      objectName: d.name,
      summary: `Deleted domain ${d.name}${bound.length ? `; ${bound.length} attribute(s) unbound` : ""}`,
      before: { domain: d, boundAttributes: bound },
    });
  }
  return { touchedDiagrams: await diagramsOfAttributes(bound) };
}

// ---------- submodels (views; not part of the change log) ----------

export async function listSubmodels(diagramId: number) {
  const subs = await db.select().from(submodelsTable).where(eq(submodelsTable.diagramId, diagramId)).orderBy(asc(submodelsTable.id));
  if (!subs.length) return [];
  const members = await db
    .select()
    .from(submodelMembersTable)
    .where(inArray(submodelMembersTable.submodelId, subs.map((s) => s.id)))
    .orderBy(asc(submodelMembersTable.id));
  return subs.map((s) => ({
    id: s.id,
    diagramId: s.diagramId,
    parentId: s.parentId ?? null,
    name: s.name,
    definition: s.definition,
    layer: (s.layer ?? null) as "bronze" | "silver" | "gold" | null,
    members: members.filter((m) => m.submodelId === s.id).map((m) => ({ entityId: m.entityId, x: m.x, y: m.y })),
  }));
}

export async function getSubmodel(submodelId: number) {
  const [s] = await db.select().from(submodelsTable).where(eq(submodelsTable.id, submodelId));
  if (!s) return null;
  return (await listSubmodels(s.diagramId)).find((x) => x.id === submodelId) ?? null;
}

