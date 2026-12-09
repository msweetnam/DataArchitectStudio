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
  type DiagramRow,
  type EntityRow,
  type AttributeRow,
  type RelationshipRow,
  type ChangeRow,
  type ColumnPairRow,
} from "@workspace/db";

export type Actor = "user" | "architect" | "import" | "system";

// ---------- serialization ----------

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
  };
}

export function serializeEntity(e: EntityRow, attrs: AttributeRow[], fkIds: Set<number>) {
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
    options: e.options ?? {},
    attributes: attrs
      .filter((a) => a.entityId === e.id)
      .sort((a, b) => a.ordinal - b.ordinal || a.id - b.id)
      .map((a) => serializeAttribute(a, fkIds)),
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
  return { entities, attributes, relationships };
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
    entityCount,
    relationshipCount,
    openFindingCount,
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
    diagrams: ds,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

export async function getFullDiagram(diagramId: number) {
  const [d] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, diagramId));
  if (!d) return null;
  const { entities, attributes, relationships } = await loadDiagramGraph(diagramId);
  const fks = fkSet(relationships);
  return {
    diagram: await summarizeDiagram(d),
    entities: entities.map((e) => serializeEntity(e, attributes, fks)),
    relationships: relationships.map(serializeRelationship),
  };
}

export async function getDiagramRow(diagramId: number) {
  const [d] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, diagramId));
  return d ?? null;
}

async function touchDiagram(diagramId: number) {
  await db.update(diagramsTable).set({ updatedAt: new Date() }).where(eq(diagramsTable.id, diagramId));
  const d = await getDiagramRow(diagramId);
  if (d) await db.update(modelsTable).set({ updatedAt: new Date() }).where(eq(modelsTable.id, d.modelId));
}

// ---------- change log ----------

async function logChange(c: {
  diagramId: number;
  actor: Actor;
  action: "create" | "update" | "delete" | "undo";
  objectType: "entity" | "attribute" | "relationship" | "diagram";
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
  return row!;
}

function describeDiff(before: Record<string, unknown>, after: Record<string, unknown>, fields: string[]): string[] {
  const out: string[] = [];
  for (const f of fields) {
    const b = before[f];
    const a = after[f];
    if (JSON.stringify(b) === JSON.stringify(a)) continue;
    const label =
      f === "dataType" ? "type" : f === "isPrimaryKey" ? "primary key" : f === "isUnique" ? "unique" : f;
    if (typeof a === "boolean") out.push(`${label} ${a ? "on" : "off"}`);
    else if (f === "definition") out.push("definition updated");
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
      options: input.options ?? {},
      sourceEntityId: input.sourceEntityId ?? null,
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
  const [after] = await db.update(entitiesTable).set(patch).where(eq(entitiesTable.id, entityId)).returning();
  const diffs = describeDiff(before, after!, ["name", "schemaName", "role", "definition", "color", "options"]);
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
  await db.delete(entitiesTable).where(eq(entitiesTable.id, entityId));
  const change = await logChange({
    diagramId: e.diagramId,
    actor,
    action: "delete",
    objectType: "entity",
    objectId: entityId,
    objectName: e.name,
    summary: `Deleted ${e.name}${rels.length ? ` and ${rels.length} relationship(s)` : ""}`,
    before: { entity: e, attributes: attrs, relationships: rels },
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
}>;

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
  const next = { ...patch };
  if (next.isPrimaryKey === true) next.nullable = false;
  const [after] = await db.update(attributesTable).set(next).where(eq(attributesTable.id, attributeId)).returning();
  const diffs = describeDiff(before, after!, [
    "name",
    "dataType",
    "nullable",
    "isPrimaryKey",
    "isUnique",
    "defaultValue",
    "definition",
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
  await db.delete(attributesTable).where(eq(attributesTable.id, attributeId));
  const change = await logChange({
    diagramId: e!.diagramId,
    actor,
    action: "delete",
    objectType: "attribute",
    objectId: attributeId,
    objectName: `${e!.name}.${a.name}`,
    summary: `Deleted ${e!.name}.${a.name}`,
    before: { attribute: a, relationships: affected },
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
};

function revive<T extends Record<string, unknown>>(row: T): T {
  // JSON round-trip turns dates into strings; our snapshotted rows have no dates except none. Keep as-is.
  return row;
}

export async function undoLast(diagramId: number): Promise<ChangeRow | null> {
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
  if (!last) return null;
  const before = (last.before ?? {}) as Snapshot;
  const after = (last.after ?? {}) as Snapshot;

  if (last.action === "create") {
    if (last.objectType === "entity" && last.objectId) {
      await db.delete(entitiesTable).where(eq(entitiesTable.id, last.objectId));
    } else if (last.objectType === "attribute" && last.objectId) {
      await db.delete(attributesTable).where(eq(attributesTable.id, last.objectId));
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
    }
  } else if (last.action === "delete") {
    if (before.entity) {
      await db.insert(entitiesTable).values(before.entity).onConflictDoNothing();
      if (before.attributes?.length) await db.insert(attributesTable).values(before.attributes).onConflictDoNothing();
      for (const r of before.relationships ?? []) {
        await db.insert(relationshipsTable).values(r).onConflictDoNothing();
      }
    } else if (before.attribute) {
      await db.insert(attributesTable).values(before.attribute).onConflictDoNothing();
      for (const r of before.relationships ?? []) {
        await db
          .update(relationshipsTable)
          .set({ columnPairs: r.columnPairs })
          .where(eq(relationshipsTable.id, r.id));
      }
    } else if (before.relationship) {
      await db.insert(relationshipsTable).values(before.relationship).onConflictDoNothing();
    }
  }

  await db.update(changesTable).set({ undone: true }).where(eq(changesTable.id, last.id));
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
