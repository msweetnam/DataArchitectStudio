/**
 * Views: free-form collections of tables from ONE diagram (the logical model, or one physical model with all its
 * medallion layers), each with its own layout. A table can be in any number of views; nesting only organizes them.
 * Tables from another diagram are rejected here, so the API, the UI and any future callers follow the same rule.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  db,
  diagramsTable,
  entitiesTable,
  relationshipsTable,
  transformationsTable,
  viewsTable,
  viewMembersTable,
  type ViewRow,
  type EntityRow,
} from "@workspace/db";

export class ViewRuleError extends Error {}

const COL = 360;
const ROW = 220;
const PER_COL = 8;

type Pos = { x: number; y: number };

export async function listViews(diagramId: number) {
  const views = await db.select().from(viewsTable).where(eq(viewsTable.diagramId, diagramId)).orderBy(asc(viewsTable.id));
  if (!views.length) return [];
  const members = await db
    .select()
    .from(viewMembersTable)
    .where(inArray(viewMembersTable.viewId, views.map((v) => v.id)))
    .orderBy(asc(viewMembersTable.id));
  return views.map((v) => ({
    id: v.id,
    diagramId: v.diagramId,
    parentId: v.parentId ?? null,
    name: v.name,
    definition: v.definition,
    members: members.filter((m) => m.viewId === v.id).map((m) => ({ entityId: m.entityId, x: m.x, y: m.y })),
  }));
}

export async function getView(viewId: number) {
  const [v] = await db.select().from(viewsTable).where(eq(viewsTable.id, viewId));
  if (!v) return null;
  return (await listViews(v.diagramId)).find((x) => x.id === viewId) ?? null;
}

/** Every view of every diagram in a model, with table counts (for the model page). */
export async function listModelViews(modelId: number) {
  const ds = await db.select({ id: diagramsTable.id }).from(diagramsTable).where(eq(diagramsTable.modelId, modelId));
  if (!ds.length) return [];
  const views = await db
    .select()
    .from(viewsTable)
    .where(inArray(viewsTable.diagramId, ds.map((d) => d.id)))
    .orderBy(asc(viewsTable.id));
  if (!views.length) return [];
  const members = await db
    .select({ viewId: viewMembersTable.viewId })
    .from(viewMembersTable)
    .where(inArray(viewMembersTable.viewId, views.map((v) => v.id)));
  const count = new Map<number, number>();
  for (const m of members) count.set(m.viewId, (count.get(m.viewId) ?? 0) + 1);
  return views.map((v) => ({ id: v.id, diagramId: v.diagramId, parentId: v.parentId ?? null, name: v.name, definition: v.definition, tableCount: count.get(v.id) ?? 0 }));
}

async function viewRow(viewId: number) {
  const [v] = await db.select().from(viewsTable).where(eq(viewsTable.id, viewId));
  return v ?? null;
}

/** The tables, all of which must belong to the view's diagram. */
async function ownTables(diagramId: number, entityIds: number[]): Promise<EntityRow[]> {
  const ids = [...new Set(entityIds)];
  if (!ids.length) return [];
  const rows = await db.select().from(entitiesTable).where(inArray(entitiesTable.id, ids));
  const foreign = rows.filter((e) => e.diagramId !== diagramId);
  const missing = ids.length - rows.length;
  if (foreign.length) {
    const names = foreign.slice(0, 4).map((e) => e.name).join(", ");
    throw new ViewRuleError(
      `A view holds tables from one model only. Not added (they belong to another model): ${names}${foreign.length > 4 ? ` and ${foreign.length - 4} more` : ""}.`,
    );
  }
  if (missing) throw new ViewRuleError(`${missing} table${missing === 1 ? " was" : "s were"} not found.`);
  return rows;
}

/** Positions for new members: columns beside the view's current tables (left for feeders, right otherwise). */
function placeColumns(existing: Pos[], groups: EntityRow[][], side: "left" | "right"): Map<number, Pos> {
  const out = new Map<number, Pos>();
  if (!existing.length) {
    // an empty view starts from the main diagram's layout
    for (const g of groups) for (const e of g) out.set(e.id, { x: e.x, y: e.y });
    return out;
  }
  const minX = Math.min(...existing.map((p) => p.x));
  const maxX = Math.max(...existing.map((p) => p.x));
  const minY = Math.min(...existing.map((p) => p.y));
  let col = 0;
  for (const g of groups) {
    const sorted = [...g].sort((a, b) => a.y - b.y || a.x - b.x);
    sorted.forEach((e, i) => {
      const c = col + Math.floor(i / PER_COL);
      const x = side === "right" ? maxX + COL * (c + 1) : minX - COL * (c + 1);
      out.set(e.id, { x, y: minY + (i % PER_COL) * ROW });
    });
    col += Math.max(1, Math.ceil(sorted.length / PER_COL));
  }
  return out;
}

async function membersOf(viewId: number) {
  return db.select().from(viewMembersTable).where(eq(viewMembersTable.viewId, viewId));
}

/** Add tables to a view (tables already in it keep their place). Groups are placed as separate columns. */
async function addGroups(v: ViewRow, groups: number[][], side: "left" | "right" = "right"): Promise<number[]> {
  const have = await membersOf(v.id);
  const haveIds = new Set(have.map((m) => m.entityId));
  const ids = [...new Set(groups.flat())];
  if (!ids.length) return [];
  // callers validate user-given tables; here ids that are gone (or elsewhere) are skipped
  const all = await db.select().from(entitiesTable).where(and(eq(entitiesTable.diagramId, v.diagramId), inArray(entitiesTable.id, ids)));
  const byId = new Map(all.map((e) => [e.id, e]));
  const seen = new Set<number>();
  const fresh = groups
    .map((g) => g.filter((id) => !haveIds.has(id) && !seen.has(id) && (seen.add(id), true)).map((id) => byId.get(id)!).filter(Boolean))
    .filter((g) => g.length);
  if (!fresh.length) return [];
  const pos = placeColumns(have.map((m) => ({ x: m.x, y: m.y })), fresh, side);
  const rows = fresh.flat().map((e) => ({ viewId: v.id, entityId: e.id, ...(pos.get(e.id) ?? { x: e.x, y: e.y }) }));
  await db.insert(viewMembersTable).values(rows).onConflictDoNothing();
  return rows.map((r) => r.entityId);
}

export async function addToView(viewId: number, entityIds: number[]) {
  const v = await viewRow(viewId);
  if (!v) throw new ViewRuleError("View not found");
  await ownTables(v.diagramId, entityIds);
  return addGroups(v, [entityIds]);
}

export async function removeFromView(viewId: number, entityIds: number[]) {
  if (!entityIds.length) return;
  await db.delete(viewMembersTable).where(and(eq(viewMembersTable.viewId, viewId), inArray(viewMembersTable.entityId, entityIds)));
}

/** Check a new parent: same diagram, and not the view itself or one of its descendants. */
async function checkParent(diagramId: number, viewId: number | null, parentId: number | null): Promise<number | null> {
  if (parentId == null) return null;
  const rows = await db.select().from(viewsTable).where(eq(viewsTable.diagramId, diagramId));
  const p = rows.find((r) => r.id === parentId);
  if (!p) throw new ViewRuleError("The parent view belongs to another model. Views can only nest inside views of the same model.");
  if (viewId != null) {
    let cur: number | null = p.id;
    const seen = new Set<number>();
    while (cur != null && !seen.has(cur)) {
      if (cur === viewId) throw new ViewRuleError("A view cannot be nested inside itself or one of its own nested views.");
      seen.add(cur);
      cur = rows.find((r) => r.id === cur)?.parentId ?? null;
    }
  }
  return p.id;
}

function cleanName(name: string) {
  const n = name.trim();
  if (!n) throw new ViewRuleError("A view needs a name.");
  return n;
}

export async function createView(diagramId: number, input: { name: string; definition?: string; parentId?: number | null; entityIds?: number[] }) {
  const name = cleanName(input.name);
  const parentId = await checkParent(diagramId, null, input.parentId ?? null);
  // validate tables before creating anything
  await ownTables(diagramId, input.entityIds ?? []);
  const [v] = await db.insert(viewsTable).values({ diagramId, name, definition: input.definition ?? "", parentId }).returning();
  await addGroups(v!, [input.entityIds ?? []]);
  return v!;
}

export async function updateView(
  viewId: number,
  input: { name?: string; definition?: string; parentId?: number | null; addEntityIds?: number[]; removeEntityIds?: number[] },
) {
  const v = await viewRow(viewId);
  if (!v) return null;
  const patch: Partial<typeof viewsTable.$inferInsert> = {};
  if (input.name !== undefined) patch.name = cleanName(input.name);
  if (input.definition !== undefined) patch.definition = input.definition;
  if (input.parentId !== undefined) patch.parentId = await checkParent(v.diagramId, v.id, input.parentId);
  await ownTables(v.diagramId, input.addEntityIds ?? []);
  if (Object.keys(patch).length) await db.update(viewsTable).set(patch).where(eq(viewsTable.id, v.id));
  await addGroups(v, [input.addEntityIds ?? []]);
  await removeFromView(v.id, input.removeEntityIds ?? []);
  return v;
}

/** Delete a view; its nested views move up to its parent. Tables stay in the model. */
export async function deleteView(viewId: number) {
  const v = await viewRow(viewId);
  if (!v) return null;
  await db.update(viewsTable).set({ parentId: v.parentId }).where(eq(viewsTable.parentId, v.id));
  await db.delete(viewsTable).where(eq(viewsTable.id, v.id));
  return v;
}

/**
 * Add helper tables to a view, starting from the given tables (default: every table in the view).
 * related: tables linked to them by a relationship (one step). feeders (medallion): the tables that load them through
 * transformations, followed back layer by layer (gold <- silver <- bronze); each step back is placed one column further left.
 */
export async function expandView(viewId: number, mode: "related" | "feeders", entityIds?: number[]) {
  const v = await viewRow(viewId);
  if (!v) throw new ViewRuleError("View not found");
  const have = await membersOf(v.id);
  const start = entityIds?.length ? (await ownTables(v.diagramId, entityIds)).map((e) => e.id) : have.map((m) => m.entityId);
  if (!start.length) return [];
  if (mode === "related") {
    const rels = await db.select().from(relationshipsTable).where(eq(relationshipsTable.diagramId, v.diagramId));
    const s = new Set(start);
    const found = new Set<number>();
    for (const r of rels) {
      if (s.has(r.parentEntityId)) found.add(r.childEntityId);
      if (s.has(r.childEntityId)) found.add(r.parentEntityId);
    }
    for (const id of s) found.delete(id);
    return addGroups(v, [[...found]], "right");
  }
  const [d] = await db.select({ architecture: diagramsTable.architecture }).from(diagramsTable).where(eq(diagramsTable.id, v.diagramId));
  if (d?.architecture !== "medallion") throw new ViewRuleError("Feeder tables come from medallion transformations; this model has no layers.");
  const ts = await db.select().from(transformationsTable).where(eq(transformationsTable.diagramId, v.diagramId));
  const seen = new Set<number>(start);
  const groups: number[][] = [];
  let frontier = start;
  while (frontier.length) {
    const f = new Set(frontier);
    const next: number[] = [];
    for (const t of ts) {
      if (t.targetEntityId == null || !f.has(t.targetEntityId)) continue;
      for (const src of t.sourceEntityIds) if (!seen.has(src)) { seen.add(src); next.push(src); }
    }
    if (next.length) groups.push(next);
    frontier = next;
  }
  return addGroups(v, groups, "left");
}

/** Positions of a view's tables (layout saves; no change log). */
export async function saveViewLayout(viewId: number, positions: { entityId: number; x: number; y: number }[]) {
  for (const p of positions) {
    await db
      .update(viewMembersTable)
      .set({ x: p.x, y: p.y })
      .where(and(eq(viewMembersTable.viewId, viewId), eq(viewMembersTable.entityId, p.entityId)));
  }
}
