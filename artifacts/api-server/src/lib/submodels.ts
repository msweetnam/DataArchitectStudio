/**
 * Submodel hierarchy rules. The main diagram holds every table. Submodels nest; a parent always holds every
 * table of its children, and a table sits in at most one child of any parent (siblings never share a table).
 * Exception at the top level: medallion layer submodels (Bronze/Silver/Gold) partition tables by layer on their own,
 * so plain top-level submodels do not compete with them. A layer submodel and everything nested under it only
 * accepts tables of that layer.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db, entitiesTable, submodelsTable, submodelMembersTable, type EntityRow } from "@workspace/db";
import { layerOf, type Layer } from "./medallion";

type SubRow = typeof submodelsTable.$inferSelect;

export class SubmodelRuleError extends Error {}

async function subsOf(diagramId: number) {
  return db.select().from(submodelsTable).where(eq(submodelsTable.diagramId, diagramId));
}

/** Ancestors of a submodel, nearest first (excludes the submodel itself). */
function ancestors(rows: SubRow[], s: SubRow): SubRow[] {
  const out: SubRow[] = [];
  const seen = new Set<number>([s.id]);
  let p = s.parentId;
  while (p != null && !seen.has(p)) {
    const r = rows.find((x) => x.id === p);
    if (!r) break;
    out.push(r);
    seen.add(r.id);
    p = r.parentId;
  }
  return out;
}

/** All descendants of a submodel (excludes the submodel itself). */
function descendants(rows: SubRow[], id: number): number[] {
  const out: number[] = [];
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const r of rows) if (r.parentId === cur && !out.includes(r.id) && r.id !== id) { out.push(r.id); queue.push(r.id); }
  }
  return out;
}

/** The medallion layer a submodel is locked to: its own, or the nearest layered ancestor's. */
export function lockedLayer(rows: SubRow[], s: SubRow): Layer | null {
  for (const x of [s, ...ancestors(rows, s)]) if (x.layer) return x.layer as Layer;
  return null;
}

export async function lockedLayerOf(submodelId: number): Promise<Layer | null> {
  const [s] = await db.select().from(submodelsTable).where(eq(submodelsTable.id, submodelId));
  if (!s) return null;
  return lockedLayer(await subsOf(s.diagramId), s);
}

async function removeMembers(submodelIds: number[], entityIds: number[]) {
  if (!submodelIds.length || !entityIds.length) return;
  await db
    .delete(submodelMembersTable)
    .where(and(inArray(submodelMembersTable.submodelId, submodelIds), inArray(submodelMembersTable.entityId, entityIds)));
}

/**
 * Add tables to a submodel. They are also added to every ancestor, and moved out of the siblings
 * (and the siblings' descendants) of the submodel and of each ancestor. Positions come from the
 * nearest submodel on the path that already shows the table, else the main diagram.
 */
export async function addToSubmodel(submodelId: number, entityIds: number[]) {
  if (!entityIds.length) return;
  const [s] = await db.select().from(submodelsTable).where(eq(submodelsTable.id, submodelId));
  if (!s) throw new SubmodelRuleError("Submodel not found");
  const rows = await subsOf(s.diagramId);
  const ents = await db
    .select()
    .from(entitiesTable)
    .where(and(eq(entitiesTable.diagramId, s.diagramId), inArray(entitiesTable.id, entityIds)));
  if (!ents.length) return;
  const lock = lockedLayer(rows, s);
  if (lock) {
    const bad = ents.filter((e) => layerOf(e as EntityRow) !== lock);
    if (bad.length) {
      const names = bad.slice(0, 4).map((e) => `${e.name} (${layerOf(e as EntityRow) ?? "no layer"})`).join(", ");
      const owner = [s, ...ancestors(rows, s)].find((x) => x.layer)!;
      throw new SubmodelRuleError(`${s.name}${owner.id !== s.id ? ` (inside ${owner.name})` : ""} only holds ${lock} tables. Not added: ${names}${bad.length > 4 ? ` and ${bad.length - 4} more` : ""}.`);
    }
  }
  const ids = ents.map((e) => e.id);
  const chain = [s, ...ancestors(rows, s)];
  const allMembers = await db
    .select()
    .from(submodelMembersTable)
    .where(and(inArray(submodelMembersTable.submodelId, rows.map((r) => r.id)), inArray(submodelMembersTable.entityId, ids)));
  // move out of siblings along the path
  for (const node of chain) {
    const sibs = rows.filter((r) => r.parentId === node.parentId && r.id !== node.id && !(node.parentId == null && (r.layer || node.layer)));
    const drop = sibs.flatMap((x) => [x.id, ...descendants(rows, x.id)]);
    await removeMembers(drop, ids);
  }
  // add along the path, from the top down so a parent's position seeds the child's
  const posFor = (entityId: number, sid: number) => {
    const m = allMembers.find((x) => x.entityId === entityId && x.submodelId === sid);
    return m ? { x: m.x, y: m.y } : null;
  };
  const chainIds = chain.map((c) => c.id);
  for (const node of [...chain].reverse()) {
    const have = new Set(allMembers.filter((m) => m.submodelId === node.id).map((m) => m.entityId));
    const rowsToAdd = ents
      .filter((e) => !have.has(e.id))
      .map((e) => {
        const near = chainIds.map((cid) => posFor(e.id, cid)).find(Boolean) ?? { x: e.x, y: e.y };
        return { submodelId: node.id, entityId: e.id, x: near.x, y: near.y };
      });
    if (rowsToAdd.length) {
      await db.insert(submodelMembersTable).values(rowsToAdd);
      allMembers.push(...rowsToAdd.map((r) => ({ ...r, id: 0 })));
    }
  }
}

/** Remove tables from a submodel and from everything nested under it. Ancestors keep them. */
export async function removeFromSubmodel(submodelId: number, entityIds: number[]) {
  if (!entityIds.length) return;
  const [s] = await db.select().from(submodelsTable).where(eq(submodelsTable.id, submodelId));
  if (!s) return;
  const rows = await subsOf(s.diagramId);
  await removeMembers([s.id, ...descendants(rows, s.id)], entityIds);
}

/** Create a submodel under a parent (null = main diagram) and add tables to it. */
export async function createSubmodel(diagramId: number, input: { name: string; definition?: string; parentId?: number | null; entityIds?: number[] }) {
  let parentId: number | null = input.parentId ?? null;
  if (parentId != null) {
    const [p] = await db.select().from(submodelsTable).where(and(eq(submodelsTable.id, parentId), eq(submodelsTable.diagramId, diagramId)));
    if (!p) throw new SubmodelRuleError("Parent submodel not found in this diagram");
    parentId = p.id;
  }
  const [sm] = await db
    .insert(submodelsTable)
    .values({ diagramId, name: input.name, definition: input.definition ?? "", parentId })
    .returning();
  try {
    await addToSubmodel(sm!.id, input.entityIds ?? []);
  } catch (e) {
    await db.delete(submodelsTable).where(eq(submodelsTable.id, sm!.id));
    throw e;
  }
  return sm!;
}

/** Delete a submodel view; its children move up to its parent. */
export async function deleteSubmodel(submodelId: number) {
  const [s] = await db.select().from(submodelsTable).where(eq(submodelsTable.id, submodelId));
  if (!s) return null;
  await db.update(submodelsTable).set({ parentId: s.parentId }).where(eq(submodelsTable.parentId, s.id));
  await db.delete(submodelsTable).where(eq(submodelsTable.id, s.id));
  return s;
}
