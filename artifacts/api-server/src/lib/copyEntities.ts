/** Copy a set of tables (columns, keys, checks and the relationships among them) into another diagram. */
import { and, eq, inArray } from "drizzle-orm";
import { db, entitiesTable, attributesTable, constraintsTable, relationshipsTable } from "@workspace/db";
import { createEntity, createAttribute, createConstraint, createRelationship, getDiagramRow } from "./modelStore";
import { addToLayerSubmodel } from "./medallion";

export class CopyError extends Error {}

export async function copyEntities(sourceDiagramId: number, targetDiagramId: number, entityIds: number[]) {
  if (sourceDiagramId === targetDiagramId) throw new CopyError("Pick a different diagram to copy into");
  const src = await getDiagramRow(sourceDiagramId);
  const dst = await getDiagramRow(targetDiagramId);
  if (!src || !dst) throw new CopyError("Diagram not found");
  if (dst.status === "converting") throw new CopyError("The target diagram is still being generated");
  const ents = await db
    .select()
    .from(entitiesTable)
    .where(and(eq(entitiesTable.diagramId, sourceDiagramId), inArray(entitiesTable.id, entityIds)));
  if (!ents.length) throw new CopyError("None of those tables are in this diagram");
  const ids = ents.map((e) => e.id);
  const attrs = await db.select().from(attributesTable).where(inArray(attributesTable.entityId, ids));
  const cons = await db.select().from(constraintsTable).where(inArray(constraintsTable.entityId, ids));
  const rels = (await db.select().from(relationshipsTable).where(eq(relationshipsTable.diagramId, sourceDiagramId))).filter(
    (r) => ids.includes(r.parentEntityId) && ids.includes(r.childEntityId),
  );
  const existing = await db.select().from(entitiesTable).where(eq(entitiesTable.diagramId, targetDiagramId));
  const taken = new Set(existing.map((e) => e.name.toLowerCase()));
  const sameModel = src.modelId === dst.modelId;

  // keep the group's relative layout, placed to the right of whatever the target already shows
  const minX = Math.min(...ents.map((e) => e.x));
  const minY = Math.min(...ents.map((e) => e.y));
  const baseX = existing.length ? Math.max(...existing.map((e) => e.x)) + 400 : 60;
  const baseY = existing.length ? Math.min(...existing.map((e) => e.y)) : 60;

  const entMap = new Map<number, number>();
  const attrMap = new Map<number, number>();
  const renamed: string[] = [];
  for (const e of ents) {
    let name = e.name;
    let n = 2;
    while (taken.has(name.toLowerCase())) name = `${e.name}_${n++}`;
    taken.add(name.toLowerCase());
    if (name !== e.name) renamed.push(`${e.name} -> ${name}`);
    const r = await createEntity(
      targetDiagramId,
      {
        name,
        schemaName: e.schemaName,
        definition: e.definition,
        role: e.role,
        color: e.color,
        options: e.options,
        x: Math.round(baseX + e.x - minX),
        y: Math.round(baseY + e.y - minY),
      },
      "user",
    );
    entMap.set(e.id, r.entity.id);
    for (const a of attrs.filter((x) => x.entityId === e.id).sort((p, q) => p.ordinal - q.ordinal)) {
      const ra = await createAttribute(
        r.entity.id,
        {
          name: a.name,
          dataType: a.dataType,
          nullable: a.nullable,
          isPrimaryKey: a.isPrimaryKey,
          isUnique: a.isUnique,
          defaultValue: a.defaultValue,
          definition: a.definition,
          ordinal: a.ordinal,
          checkExpression: a.checkExpression,
          allowedValues: a.allowedValues,
          domainId: sameModel ? a.domainId : null,
        },
        "user",
      );
      if (ra) attrMap.set(a.id, ra.attribute.id);
    }
    if (dst.architecture === "medallion") await addToLayerSubmodel(targetDiagramId, r.entity);
  }
  for (const c of cons) {
    const attributeIds = c.attributeIds.map((x) => attrMap.get(x)).filter((x): x is number => x != null);
    if (c.kind !== "check" && !attributeIds.length) continue;
    await createConstraint(entMap.get(c.entityId)!, { kind: c.kind as "ak" | "ie" | "check", name: c.name, attributeIds, expression: c.expression }, "user");
  }
  for (const r of rels) {
    const columnPairs = r.columnPairs
      .map((p) => ({ parentAttributeId: attrMap.get(p.parentAttributeId), childAttributeId: attrMap.get(p.childAttributeId) }))
      .filter((p): p is { parentAttributeId: number; childAttributeId: number } => p.parentAttributeId != null && p.childAttributeId != null);
    await createRelationship(
      targetDiagramId,
      {
        name: r.name,
        parentEntityId: entMap.get(r.parentEntityId)!,
        childEntityId: entMap.get(r.childEntityId)!,
        identifying: r.identifying,
        cardinality: r.cardinality,
        parentOptional: r.parentOptional,
        columnPairs,
      },
      "user",
    );
  }
  return { targetDiagramId, entityIds: [...entMap.values()], renamed };
}
