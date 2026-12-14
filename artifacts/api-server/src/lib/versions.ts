/**
 * Saved diagram versions. A version is a snapshot of the diagram's own rows (tables, columns, keys, relationships,
 * positions, submodels, transformations) with their ids. Restoring puts those rows back through the change log, so
 * compare/sync drift and the logical model's manual changes see every table and column it changed, and one marker
 * row ties the restore together so a single Undo reverts all of it.
 *
 * A version can no longer be restored when something outside the diagram it relies on is gone: a domain, the logical
 * tables a physical version traces to, or the source fields and demand items in a logical version's lineage.
 */
import { desc, eq, inArray } from "drizzle-orm";
import {
  db,
  attributesTable,
  constraintsTable,
  demandItemsTable,
  designsTable,
  diagramVersionsTable,
  domainsTable,
  entitiesTable,
  relationshipsTable,
  sourceLinksTable,
  submodelMembersTable,
  submodelsTable,
  transformationsTable,
  type AttributeRow,
  type DiagramRow,
  type DiagramVersionContent,
  type DiagramVersionRow,
  type EntityRow,
  type RelationshipRow,
} from "@workspace/db";
import {
  deleteAttribute,
  deleteConstraint,
  deleteEntity,
  deleteRelationship,
  getDiagramRow,
  loadDiagramGraph,
  logChange,
  markChangesReviewed,
  replaceViews,
  type RestoreUndo,
} from "./modelStore";
import { computeProblems } from "./design/problems";
import { loadSourceIndex } from "./demand/sourceIndex";

export class VersionError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

// ---------------- saving ----------------

const lineageDemandIds = (entities: EntityRow[], attributes: AttributeRow[]) => [
  ...new Set([...entities.flatMap((e) => e.lineage?.demandItemIds ?? []), ...attributes.flatMap((a) => a.lineage?.demandItemIds ?? [])]),
];

export async function snapshotDiagram(d: DiagramRow): Promise<DiagramVersionContent> {
  const g = await loadDiagramGraph(d.id);
  const submodels = await db.select().from(submodelsTable).where(eq(submodelsTable.diagramId, d.id));
  const members = submodels.length
    ? await db.select().from(submodelMembersTable).where(inArray(submodelMembersTable.submodelId, submodels.map((s) => s.id)))
    : [];
  const transformations = (await db.select().from(transformationsTable).where(eq(transformationsTable.diagramId, d.id))).map(({ updatedAt: _, ...t }) => t);

  const domainIds = [...new Set(g.attributes.map((a) => a.domainId).filter((x): x is number => !!x))];
  const domains = domainIds.length ? await db.select({ id: domainsTable.id, name: domainsTable.name }).from(domainsTable).where(inArray(domainsTable.id, domainIds)) : [];
  const srcIds = [...new Set(g.entities.map((e) => e.sourceEntityId).filter((x): x is number => !!x))];
  const logical = d.kind === "physical" && srcIds.length
    ? await db.select({ id: entitiesTable.id, name: entitiesTable.name }).from(entitiesTable).where(inArray(entitiesTable.id, srcIds))
    : [];
  const demandIds = lineageDemandIds(g.entities, g.attributes);
  const demand = demandIds.length ? await db.select({ id: demandItemsTable.id, name: demandItemsTable.name }).from(demandItemsTable).where(inArray(demandItemsTable.id, demandIds)) : [];
  const names = (rows: { id: number; name: string }[]) => Object.fromEntries(rows.map((r) => [String(r.id), r.name]));

  return {
    entities: g.entities,
    attributes: g.attributes,
    constraints: g.constraints,
    relationships: g.relationships,
    submodels,
    members,
    transformations,
    refs: { domains: names(domains), logicalEntities: names(logical), demandItems: names(demand) },
  };
}

async function assertIdle(d: DiagramRow) {
  if (d.status !== "ready") throw new VersionError(409, "The diagram is busy (the architect is working on it). Try again when it is ready.");
  if (d.kind === "logical") {
    const [design] = await db.select().from(designsTable).where(eq(designsTable.modelId, d.modelId));
    if (design && ["designing", "revising", "proposing"].includes(design.status))
      throw new VersionError(409, "The logical model is being designed. Try again when it finishes.");
  }
}

export async function saveVersion(diagramId: number, input: { name: string; note?: string }) {
  const d = await getDiagramRow(diagramId);
  if (!d) throw new VersionError(404, "Diagram not found");
  await assertIdle(d);
  const content = await snapshotDiagram(d);
  const [v] = await db
    .insert(diagramVersionsTable)
    .values({
      diagramId,
      name: input.name.trim(),
      note: (input.note ?? "").trim(),
      tableCount: content.entities.length,
      relationshipCount: content.relationships.length,
      content,
    })
    .returning();
  return v!;
}

// ---------------- validity ----------------

/** What the versions of one diagram are checked against, loaded once for a list. */
async function validityContext(d: DiagramRow, versions: DiagramVersionRow[]) {
  const domainIds = new Set((await db.select({ id: domainsTable.id }).from(domainsTable).where(eq(domainsTable.modelId, d.modelId))).map((x) => x.id));
  const logicalIds =
    d.kind === "physical" && d.sourceDiagramId
      ? new Set((await db.select({ id: entitiesTable.id }).from(entitiesTable).where(eq(entitiesTable.diagramId, d.sourceDiagramId))).map((x) => x.id))
      : null;
  const hasLineage = d.kind === "logical" && versions.some((v) => v.content.entities.some((e) => e.lineage) || v.content.attributes.some((a) => a.lineage));
  const idx = hasLineage ? await loadSourceIndex(db, d.modelId) : null;
  const links = hasLineage ? await db.select().from(sourceLinksTable).where(eq(sourceLinksTable.modelId, d.modelId)) : [];
  const demand = hasLineage
    ? new Map((await db.select({ id: demandItemsTable.id, removedAt: demandItemsTable.removedAt }).from(demandItemsTable).where(eq(demandItemsTable.modelId, d.modelId))).map((x) => [x.id, x]))
    : new Map<number, { removedAt: Date | null }>();
  return { domainIds, logicalIds, idx, links, demand };
}
type ValidityContext = Awaited<ReturnType<typeof validityContext>>;

const listNames = (names: string[], max = 5) => {
  const u = [...new Set(names)];
  return u.length > max ? `${u.slice(0, max).join(", ")} and ${u.length - max} more` : u.join(", ");
};
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** Why the version can no longer be restored; empty when it can. */
export function versionProblems(c: DiagramVersionContent, ctx: ValidityContext): string[] {
  const out: string[] = [];
  const goneDomains = [...new Set(c.attributes.map((a) => a.domainId).filter((x): x is number => !!x && !ctx.domainIds.has(x)))];
  if (goneDomains.length) {
    const names = goneDomains.map((id) => c.refs.domains[String(id)] ?? `#${id}`);
    out.push(`It uses ${plural(names.length, "the domain", "the domains")} ${listNames(names)}, which ${plural(names.length, "was", "were")} deleted.`);
  }
  if (ctx.logicalIds) {
    const own = new Set(c.entities.map((e) => e.id));
    const gone = [...new Set(c.entities.map((e) => e.sourceEntityId).filter((x): x is number => !!x && !ctx.logicalIds!.has(x) && !own.has(x)))];
    if (gone.length) {
      const names = gone.map((id) => c.refs.logicalEntities[String(id)] ?? `#${id}`);
      out.push(`It traces to ${plural(names.length, "the logical table", "the logical tables")} ${listNames(names)}, which no longer ${plural(names.length, "exists", "exist")}.`);
    }
  }
  if (ctx.idx) {
    const problems = computeProblems(ctx.idx, ctx.links, c.entities, c.attributes);
    const msgs = [...new Set(problems.map((p) => p.message))];
    for (const m of msgs.slice(0, 5)) out.push(m.endsWith(".") ? m : `${m}.`);
    if (msgs.length > 5) out.push(`${msgs.length - 5} more source problems.`);
    const goneDemand = lineageDemandIds(c.entities, c.attributes).filter((id) => {
      const x = ctx.demand.get(id);
      return !x || !!x.removedAt;
    });
    if (goneDemand.length) {
      const names = goneDemand.map((id) => c.refs.demandItems[String(id)] ?? `#${id}`);
      out.push(`It relies on ${plural(names.length, "the demand item", "the demand items")} ${listNames(names)}, which ${plural(names.length, "was", "were")} removed.`);
    }
  }
  return out;
}

export function serializeVersion(v: DiagramVersionRow, problems: string[]) {
  return {
    id: v.id,
    diagramId: v.diagramId,
    name: v.name,
    note: v.note,
    tableCount: v.tableCount,
    relationshipCount: v.relationshipCount,
    createdAt: v.createdAt,
    valid: problems.length === 0,
    problems,
  };
}

export async function listVersions(diagramId: number) {
  const d = await getDiagramRow(diagramId);
  if (!d) throw new VersionError(404, "Diagram not found");
  const rows = await db.select().from(diagramVersionsTable).where(eq(diagramVersionsTable.diagramId, diagramId)).orderBy(desc(diagramVersionsTable.id));
  if (!rows.length) return [];
  const ctx = await validityContext(d, rows);
  return rows.map((v) => serializeVersion(v, versionProblems(v.content, ctx)));
}

export async function getVersion(versionId: number) {
  const [v] = await db.select().from(diagramVersionsTable).where(eq(diagramVersionsTable.id, versionId));
  if (!v) throw new VersionError(404, "Version not found");
  const d = (await getDiagramRow(v.diagramId))!;
  return { v, d, problems: versionProblems(v.content, await validityContext(d, [v])) };
}

// ---------------- restoring ----------------

/** JSON with sorted keys: snapshot rows come back from jsonb with their keys reordered. */
function stable(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
}
const differs = (a: Record<string, unknown>, b: Record<string, unknown>, skip: string[] = []) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].some((k) => !skip.includes(k) && stable(a[k]) !== stable(b[k]));

/**
 * Replace the diagram's content with the version's. Tables, columns, keys and relationships go through the change
 * log (as the user's edits); positions, submodels and transformations are replaced directly and kept on the marker
 * row so Undo can put them back.
 */
export async function restoreVersion(versionId: number) {
  const { v, d, problems } = await getVersion(versionId);
  await assertIdle(d);
  if (problems.length) throw new VersionError(409, `This version can no longer be restored. ${problems.join(" ")}`);
  const c = v.content;
  const tag = `version "${v.name}"`;
  const cur = await loadDiagramGraph(d.id);
  const curSubs = await db.select().from(submodelsTable).where(eq(submodelsTable.diagramId, d.id));
  const curMembers = curSubs.length
    ? await db.select().from(submodelMembersTable).where(inArray(submodelMembersTable.submodelId, curSubs.map((s) => s.id)))
    : [];
  const curTransforms = (await db.select().from(transformationsTable).where(eq(transformationsTable.diagramId, d.id))).map(({ updatedAt: _, ...t }) => t);

  const want = {
    entities: new Map(c.entities.map((x) => [x.id, x])),
    attributes: new Map(c.attributes.map((x) => [x.id, x])),
    constraints: new Map(c.constraints.map((x) => [x.id, x])),
    relationships: new Map(c.relationships.map((x) => [x.id, x])),
  };
  const changeIds: number[] = [];
  const log = async (x: Parameters<typeof logChange>[0]) => changeIds.push((await logChange(x)).id);
  const entName = new Map([...cur.entities, ...c.entities].map((e) => [e.id, e.name]));

  // 1. remove what the version does not have (relationships and keys first, then columns, then tables)
  for (const r of cur.relationships) if (!want.relationships.has(r.id)) { const x = await deleteRelationship(r.id, "user"); if (x) changeIds.push(x.change.id); }
  const goneEntities = new Set(cur.entities.filter((e) => !want.entities.has(e.id)).map((e) => e.id));
  for (const k of cur.constraints)
    if (!want.constraints.has(k.id) && !goneEntities.has(k.entityId)) { const x = await deleteConstraint(k.id, "user"); if (x) changeIds.push(x.change.id); }
  for (const a of cur.attributes)
    if (!want.attributes.has(a.id) && !goneEntities.has(a.entityId)) { const x = await deleteAttribute(a.id, "user"); if (x) changeIds.push(x.change.id); }
  for (const id of goneEntities) { const x = await deleteEntity(id, "user"); if (x) changeIds.push(x.change.id); }

  // 2. tables: add missing ones (with their old ids), change the rest back
  const after = await loadDiagramGraph(d.id);
  const have = {
    entities: new Map(after.entities.map((x) => [x.id, x])),
    attributes: new Map(after.attributes.map((x) => [x.id, x])),
    constraints: new Map(after.constraints.map((x) => [x.id, x])),
    relationships: new Map(after.relationships.map((x) => [x.id, x])),
  };
  const positions: RestoreUndo["positions"] = [];
  for (const e of c.entities) {
    const now = have.entities.get(e.id);
    const row: EntityRow = { ...e, diagramId: d.id };
    if (!now) {
      await db.insert(entitiesTable).values(row);
      await log({ diagramId: d.id, actor: "user", action: "create", objectType: "entity", objectId: e.id, objectName: e.name, summary: `Added ${e.name} back from ${tag}`, after: { entity: row } });
      continue;
    }
    positions.push({ id: now.id, x: now.x, y: now.y });
    const { id, ...rest } = row;
    await db.update(entitiesTable).set(rest).where(eq(entitiesTable.id, id));
    if (differs(now, row, ["x", "y"]))
      await log({ diagramId: d.id, actor: "user", action: "update", objectType: "entity", objectId: id, objectName: e.name, summary: `Changed ${now.name} back to ${tag}`, before: { entity: { ...now, x: e.x, y: e.y } }, after: { entity: row } });
  }

  // 3. columns, keys and relationships
  for (const a of c.attributes) {
    const now = have.attributes.get(a.id);
    const name = `${entName.get(a.entityId) ?? "?"}.${a.name}`;
    if (!now) {
      await db.insert(attributesTable).values(a);
      await log({ diagramId: d.id, actor: "user", action: "create", objectType: "attribute", objectId: a.id, objectName: name, summary: `Added ${name} back from ${tag}`, after: { attribute: a } });
    } else if (differs(now, a)) {
      const { id, ...rest } = a;
      await db.update(attributesTable).set(rest).where(eq(attributesTable.id, id));
      await log({ diagramId: d.id, actor: "user", action: "update", objectType: "attribute", objectId: id, objectName: name, summary: `Changed ${entName.get(a.entityId) ?? "?"}.${now.name} back to ${tag}`, before: { attribute: now }, after: { attribute: a } });
    }
  }
  for (const k of c.constraints) {
    const now = have.constraints.get(k.id);
    const name = `${entName.get(k.entityId) ?? "?"}.${k.name}`;
    if (!now) {
      await db.insert(constraintsTable).values(k);
      await log({ diagramId: d.id, actor: "user", action: "create", objectType: "constraint", objectId: k.id, objectName: name, summary: `Added ${k.name} back from ${tag}`, after: { constraint: k } });
    } else if (differs(now, k)) {
      const { id, ...rest } = k;
      await db.update(constraintsTable).set(rest).where(eq(constraintsTable.id, id));
      await log({ diagramId: d.id, actor: "user", action: "update", objectType: "constraint", objectId: id, objectName: name, summary: `Changed ${now.name} back to ${tag}`, before: { constraint: now }, after: { constraint: k } });
    }
  }
  for (const r of c.relationships) {
    const now = have.relationships.get(r.id);
    const row: RelationshipRow = { ...r, diagramId: d.id };
    if (!now) {
      await db.insert(relationshipsTable).values(row);
      await log({ diagramId: d.id, actor: "user", action: "create", objectType: "relationship", objectId: r.id, objectName: r.name, summary: `Related ${entName.get(r.parentEntityId) ?? "?"} -> ${entName.get(r.childEntityId) ?? "?"} again from ${tag}`, after: { relationship: row } });
    } else if (differs(now, row)) {
      const { id, ...rest } = row;
      await db.update(relationshipsTable).set(rest).where(eq(relationshipsTable.id, id));
      await log({ diagramId: d.id, actor: "user", action: "update", objectType: "relationship", objectId: id, objectName: r.name, summary: `Changed relationship ${now.name} back to ${tag}`, before: { relationship: now }, after: { relationship: row } });
    }
  }

  // 4. views and transformations
  await replaceViews(d.id, c);

  // 5. the marker: Undo of it reverts every row above and puts views and positions back
  const restore: RestoreUndo = { changeIds, positions, submodels: curSubs, members: curMembers, transformations: curTransforms };
  const n = changeIds.length;
  const marker = await logChange({
    diagramId: d.id,
    actor: "user",
    action: "update",
    objectType: "diagram",
    objectId: d.id,
    objectName: v.name,
    summary: `Restored ${tag} (${n ? `${n} change${n === 1 ? "" : "s"}` : "layout and views only"})`,
    before: { restore },
    after: { version: { id: v.id, name: v.name } },
  });
  // A deliberate return to a saved state: the architect does not need to review it edit by edit.
  await markChangesReviewed([...changeIds, marker.id]);
  return { changeCount: n, summary: marker.summary, diagram: d };
}

export async function renameVersion(versionId: number, patch: { name?: string; note?: string }) {
  const set: Partial<{ name: string; note: string }> = {};
  if (patch.name !== undefined) set.name = patch.name.trim();
  if (patch.note !== undefined) set.note = patch.note.trim();
  if (set.name === "") throw new VersionError(400, "A version needs a name");
  if (Object.keys(set).length) await db.update(diagramVersionsTable).set(set).where(eq(diagramVersionsTable.id, versionId));
  const { v, problems } = await getVersion(versionId);
  return serializeVersion(v, problems);
}

export async function deleteVersion(versionId: number) {
  const [v] = await db.delete(diagramVersionsTable).where(eq(diagramVersionsTable.id, versionId)).returning();
  if (!v) throw new VersionError(404, "Version not found");
}

