/**
 * The model's "Manual changes" source: edits the user made to the logical model (in the diagram, or by asking the
 * architect in chat). Each change is locked by default, which means it wins over the other sources: when an
 * automatic update or revision disagrees, the user's value stays and a conflict is recorded and flagged. Unlocking a
 * change lets the sources decide (their value is applied as an automatic update); locking it again restores the
 * user's value. After a full redesign the locked changes are applied again, found by table and column name.
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  db,
  attributesTable,
  constraintsTable,
  designProposalsTable,
  entitiesTable,
  findingsTable,
  manualChangesTable,
  manualConflictsTable,
  relationshipsTable,
  type AttributeRow,
  type ChangeRow,
  type ConstraintRow,
  type EntityRow,
  type ManualChangeRow,
  type ManualConflictRow,
  type ManualMeta,
  type RelationshipRow,
} from "@workspace/db";
import {
  createAttribute,
  createConstraint,
  createEntity,
  createRelationship,
  deleteAttribute,
  deleteConstraint,
  deleteEntity,
  deleteRelationship,
  getDiagramRow,
  notManual,
  revertChange,
  setChangeHooks,
  updateAttribute,
  updateConstraint,
  updateEntity,
  updateRelationship,
  type Actor,
} from "../modelStore";
import { addMessage } from "../architect";
import { runLint } from "../lint";
import { DesignError } from "./errors";
import { recordUpdate, undoUpdate } from "./updates";
import { logger } from "../logger";

type ObjType = "entity" | "attribute" | "relationship" | "constraint";
type Row = Record<string, unknown>;

/** Properties that make up the user's change, per object type. Layout, colour and lineage are not part of it. */
const TRACKED: Record<ObjType, string[]> = {
  entity: ["name", "schemaName", "role", "definition", "options"],
  attribute: ["name", "dataType", "nullable", "isPrimaryKey", "isUnique", "defaultValue", "definition", "checkExpression", "allowedValues", "domainId"],
  relationship: ["name", "identifying", "cardinality", "parentOptional"],
  constraint: ["name", "attributeIds", "expression"],
};
const isTracked = (t: string): t is ObjType => t in TRACKED;

const PROP_LABEL: Record<string, string> = {
  dataType: "type",
  isPrimaryKey: "primary key",
  isUnique: "unique",
  defaultValue: "default",
  checkExpression: "check",
  allowedValues: "allowed values",
  domainId: "domain",
  schemaName: "schema",
  parentOptional: "parent optional",
  attributeIds: "columns",
};
export const propLabel = (p: string | null) => (p ? PROP_LABEL[p] ?? p : "");

export const USE_SOURCE_TITLE = "Sources decide";

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const pick = (r: Row | undefined, keys: string[]) => Object.fromEntries(keys.filter((k) => r && k in r).map((k) => [k, r![k]]));
const lc = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

export function fmt(v: unknown): string {
  if (v === null || v === undefined || v === "") return "none";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

async function entityName(id: number | null | undefined) {
  if (!id) return undefined;
  const [e] = await db.select({ name: entitiesTable.name }).from(entitiesTable).where(eq(entitiesTable.id, id));
  return e?.name;
}

async function attrNames(ids: number[]) {
  if (!ids.length) return new Map<number, string>();
  const rows = await db.select({ id: attributesTable.id, name: attributesTable.name }).from(attributesTable).where(inArray(attributesTable.id, ids));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Names that find the object again later. `b` is the row before the change (for an update). */
async function metaFor(type: ObjType, row: Row, b: Row | undefined, snapshot: Row): Promise<ManualMeta> {
  if (type === "entity") return { table: String(b?.name ?? row.name), newTable: String(row.name) };
  if (type === "attribute") {
    const table = (await entityName(row.entityId as number)) ?? undefined;
    return { table, column: String(b?.name ?? row.name), newColumn: String(row.name) };
  }
  if (type === "relationship") {
    const r = row as unknown as RelationshipRow;
    const pairs = r.columnPairs ?? [];
    const created = ((snapshot.createdAttributes as AttributeRow[] | undefined) ?? []).map((a) => [a.id, a.name] as const);
    const names = new Map([...(await attrNames(pairs.flatMap((p) => [p.parentAttributeId, p.childAttributeId]))), ...created]);
    return {
      parent: await entityName(r.parentEntityId),
      child: await entityName(r.childEntityId),
      pairs: pairs.map((p) => [names.get(p.parentAttributeId) ?? "", names.get(p.childAttributeId) ?? ""] as [string, string]).filter(([a, c]) => a && c),
    };
  }
  const c = row as unknown as ConstraintRow;
  const names = await attrNames(c.attributeIds ?? []);
  return { table: await entityName(c.entityId), constraint: String(b?.name ?? c.name), columns: (c.attributeIds ?? []).map((x) => names.get(x) ?? "").filter(Boolean) };
}

function labelOf(e: Pick<ManualChangeRow, "objectType" | "meta">) {
  const m = e.meta;
  if (e.objectType === "entity") return m.newTable ?? m.table ?? "";
  if (e.objectType === "attribute") return `${m.table ?? "?"}.${m.newColumn ?? m.column ?? ""}`;
  if (e.objectType === "relationship") return `${m.parent ?? "?"} → ${m.child ?? "?"}`;
  return `${m.table ?? "?"}.${m.constraint ?? ""}`;
}

const tableOf = (e: Pick<ManualChangeRow, "objectType" | "meta">) => (e.objectType === "relationship" ? e.meta.child : e.objectType === "entity" ? e.meta.newTable ?? e.meta.table : e.meta.table) ?? "";

// ---------------- recording ----------------

async function clearConflictFlags(ids: number[]) {
  if (!ids.length) return;
  await db.delete(findingsTable).where(and(eq(findingsTable.source, "manual"), inArray(findingsTable.ruleId, ids.map((id) => `conflict:${id}`))));
}

/** A user edit (or a chat edit the user asked for) on a logical diagram becomes a manual change. */
async function recordManual(c: ChangeRow) {
  if (!isTracked(c.objectType) || !c.objectId) return;
  const d = await getDiagramRow(c.diagramId);
  if (!d || d.kind !== "logical") return;
  const type = c.objectType;
  const before = (c.before ?? {}) as Record<string, Row>;
  const after = (c.after ?? {}) as Record<string, Row>;
  const b = before[type];
  const a = after[type];
  const props = TRACKED[type];
  let changed: string[] = [];
  if (c.action === "update") {
    if (!a || !b) return;
    changed = props.filter((p) => !same(b[p], a[p]));
    if (!changed.length) return;
  }
  const row = (a ?? b)!;
  if (!row) return;
  const snapshot = c.action === "create" ? after : c.action === "delete" ? before : null;
  const meta = await metaFor(type, row, c.action === "update" ? b : undefined, after);
  const entityId = type === "entity" ? c.objectId : type === "relationship" ? (row.childEntityId as number) : (row.entityId as number);
  await db.insert(manualChangesTable).values({
    modelId: d.modelId,
    diagramId: d.id,
    changeId: c.id,
    action: c.action,
    objectType: type,
    objectId: c.objectId,
    entityId,
    summary: c.summary,
    properties: changed,
    values: c.action === "update" ? pick(a, changed) : c.action === "create" ? pick(a, props) : {},
    previous: c.action === "update" ? pick(b, changed) : {},
    snapshot,
    meta,
  });
  // A newer edit by the user on the same thing settles any disagreement about it.
  const open = await db
    .select()
    .from(manualConflictsTable)
    .where(and(eq(manualConflictsTable.diagramId, d.id), eq(manualConflictsTable.objectType, type), eq(manualConflictsTable.objectId, c.objectId), inArray(manualConflictsTable.status, ["open", "kept"])));
  const settled = open.filter((x) => c.action === "delete" || x.kind !== "property" || changed.includes(x.property ?? ""));
  if (settled.length) {
    await db.update(manualConflictsTable).set({ status: "dropped" }).where(inArray(manualConflictsTable.id, settled.map((x) => x.id)));
    await clearConflictFlags(settled.map((x) => x.id));
  }
}

/** Undoing the user's edit drops its manual change; where sources disagreed, the sources now decide. */
async function onReverted(c: ChangeRow) {
  const entries = await db.select().from(manualChangesTable).where(and(eq(manualChangesTable.changeId, c.id), inArray(manualChangesTable.status, ["active", "replaced"])));
  if (!entries.length) return;
  await db.update(manualChangesTable).set({ status: "undone" }).where(inArray(manualChangesTable.id, entries.map((e) => e.id)));
  for (const e of entries) {
    const cs = await liveConflicts(e.id);
    if (!cs.length) continue;
    // The user's own object is gone or back as it was; "added"/"removed" disagreements are moot for it.
    const props = cs.filter((x) => x.kind === "property");
    const moot = cs.filter((x) => x.kind !== "property");
    if (moot.length) {
      await db.update(manualConflictsTable).set({ status: "dropped" }).where(inArray(manualConflictsTable.id, moot.map((x) => x.id)));
      await clearConflictFlags(moot.map((x) => x.id));
    }
    if (props.length) await useSources(e, props, `You undid ${labelOf(e)}`);
  }
}

setChangeHooks({ manual: recordManual, reverted: onReverted });

// ---------------- locating objects ----------------

async function findEntity(diagramId: number, id: number | null | undefined, names: (string | undefined)[]): Promise<EntityRow | undefined> {
  if (id) {
    const [e] = await db.select().from(entitiesTable).where(and(eq(entitiesTable.id, id), eq(entitiesTable.diagramId, diagramId)));
    if (e) return e;
  }
  const all = await db.select().from(entitiesTable).where(eq(entitiesTable.diagramId, diagramId));
  for (const n of names) {
    const e = n ? all.find((x) => lc(x.name) === lc(n)) : undefined;
    if (e) return e;
  }
  return undefined;
}

async function findAttribute(entity: EntityRow | undefined, id: number | null | undefined, names: (string | undefined)[]): Promise<AttributeRow | undefined> {
  if (!entity) return undefined;
  const all = await db.select().from(attributesTable).where(eq(attributesTable.entityId, entity.id));
  if (id) {
    const a = all.find((x) => x.id === id);
    if (a) return a;
  }
  for (const n of names) {
    const a = n ? all.find((x) => lc(x.name) === lc(n)) : undefined;
    if (a) return a;
  }
  return undefined;
}

type Located = { entity?: EntityRow; attribute?: AttributeRow; relationship?: RelationshipRow; constraint?: ConstraintRow };

async function locate(e: ManualChangeRow): Promise<Located> {
  const m = e.meta;
  if (e.objectType === "entity") return { entity: await findEntity(e.diagramId, e.objectId, [m.newTable, m.table]) };
  if (e.objectType === "attribute") {
    const entity = await findEntity(e.diagramId, e.entityId, [m.table, m.newTable]);
    return { entity, attribute: await findAttribute(entity, e.objectId, [m.newColumn, m.column]) };
  }
  if (e.objectType === "relationship") {
    const rels = await db.select().from(relationshipsTable).where(eq(relationshipsTable.diagramId, e.diagramId));
    const byId = e.objectId ? rels.find((r) => r.id === e.objectId) : undefined;
    if (byId) return { relationship: byId };
    const parent = await findEntity(e.diagramId, null, [m.parent]);
    const child = await findEntity(e.diagramId, null, [m.child]);
    return { relationship: parent && child ? rels.find((r) => r.parentEntityId === parent.id && r.childEntityId === child.id) : undefined };
  }
  const entity = await findEntity(e.diagramId, e.entityId, [m.table]);
  if (!entity) return {};
  const cons = await db.select().from(constraintsTable).where(eq(constraintsTable.entityId, entity.id));
  return { entity, constraint: cons.find((c) => c.id === e.objectId) ?? cons.find((c) => lc(c.name) === lc(m.constraint)) };
}

const objOf = (l: Located, t: string) => (t === "entity" ? l.entity : t === "attribute" ? l.attribute : t === "relationship" ? l.relationship : l.constraint);

async function patchObject(type: string, id: number, patch: Row, actor: Actor): Promise<ChangeRow | null> {
  if (!Object.keys(patch).length) return null;
  const r =
    type === "entity"
      ? await updateEntity(id, patch, actor)
      : type === "attribute"
        ? await updateAttribute(id, patch, actor)
        : type === "relationship"
          ? await updateRelationship(id, patch, actor)
          : await updateConstraint(id, patch, actor);
  return r?.change ?? null;
}

async function deleteObject(type: string, id: number, actor: Actor): Promise<ChangeRow | null> {
  const r =
    type === "entity"
      ? await deleteEntity(id, actor)
      : type === "attribute"
        ? await deleteAttribute(id, actor)
        : type === "relationship"
          ? await deleteRelationship(id, actor)
          : await deleteConstraint(id, actor);
  return r?.change ?? null;
}

const ATTR_FIELDS = ["name", "dataType", "nullable", "isPrimaryKey", "isUnique", "defaultValue", "definition", "checkExpression", "allowedValues", "domainId"];

/**
 * Put one manual change into the model as the user made it, finding its object by id or by name. Returns the change
 * rows written and points the entry at the object's current ids.
 */
async function reapply(e: ManualChangeRow, actor: Actor): Promise<ChangeRow[]> {
  const out: ChangeRow[] = [];
  const push = (c: ChangeRow | null | undefined) => c && out.push(c);
  const loc = await locate(e);
  const obj = objOf(loc, e.objectType) as (Row & { id: number }) | undefined;
  const m = e.meta;
  let objectId = obj?.id ?? null;
  let entityId = e.entityId;
  if (e.action === "delete") {
    if (obj) push(await deleteObject(e.objectType, obj.id, actor));
  } else if (obj) {
    const patch = Object.fromEntries(Object.entries(e.values).filter(([k, v]) => !same(obj[k], v)));
    if (e.objectType === "attribute" || e.objectType === "constraint") delete (patch as Row).entityId;
    push(await patchObject(e.objectType, obj.id, patch, actor));
    if (e.objectType === "entity") entityId = obj.id;
    else if (loc.entity) entityId = loc.entity.id;
  } else if (e.action === "create") {
    const snap = (e.snapshot ?? {}) as Record<string, Row>;
    const s = snap[e.objectType] ?? {};
    if (e.objectType === "entity") {
      const r = await createEntity(e.diagramId, { name: String(s.name ?? m.newTable), schemaName: (s.schemaName as string) ?? null, role: String(s.role ?? "entity"), definition: String(s.definition ?? ""), options: (s.options as Record<string, string>) ?? {} }, actor);
      push(r.change);
      objectId = entityId = r.entity.id;
    } else if (e.objectType === "attribute" && loc.entity) {
      const r = await createAttribute(loc.entity.id, { ...(pick(s, ATTR_FIELDS) as { name: string; dataType: string }) }, actor);
      push(r?.change);
      objectId = r?.attribute.id ?? null;
      entityId = loc.entity.id;
    } else if (e.objectType === "relationship") {
      const parent = await findEntity(e.diagramId, null, [m.parent]);
      const child = await findEntity(e.diagramId, null, [m.child]);
      if (parent && child) {
        const pa = await db.select().from(attributesTable).where(eq(attributesTable.entityId, parent.id));
        const ca = await db.select().from(attributesTable).where(eq(attributesTable.entityId, child.id));
        const pairs = (m.pairs ?? []).map(([p, c]) => ({ parentAttributeId: pa.find((x) => lc(x.name) === lc(p))?.id, childAttributeId: ca.find((x) => lc(x.name) === lc(c))?.id }));
        const ok = pairs.length > 0 && pairs.every((p) => p.parentAttributeId && p.childAttributeId);
        const r = await createRelationship(
          e.diagramId,
          { parentEntityId: parent.id, childEntityId: child.id, name: s.name as string | undefined, identifying: !!s.identifying, cardinality: s.cardinality as string | undefined, parentOptional: !!s.parentOptional, columnPairs: ok ? (pairs as { parentAttributeId: number; childAttributeId: number }[]) : undefined },
          actor,
        );
        push(r.change);
        objectId = r.relationship.id;
        entityId = child.id;
      }
    } else if (e.objectType === "constraint" && loc.entity) {
      const attrs = await db.select().from(attributesTable).where(eq(attributesTable.entityId, loc.entity.id));
      const ids = (m.columns ?? []).map((n) => attrs.find((a) => lc(a.name) === lc(n))?.id).filter((x): x is number => !!x);
      const r = await createConstraint(loc.entity.id, { kind: (s.kind as "ak") ?? "ak", name: s.name as string | undefined, attributeIds: ids, expression: (s.expression as string) ?? null }, actor).catch(() => null);
      push(r?.change);
      objectId = r?.constraint.id ?? null;
      entityId = loc.entity.id;
    }
  }
  if (objectId !== e.objectId || entityId !== e.entityId) await db.update(manualChangesTable).set({ objectId, entityId }).where(eq(manualChangesTable.id, e.id));
  return out;
}

// ---------------- protecting the user's changes ----------------

export type Protection = {
  /** Change rows written to put the user's values back (part of the update, so undo reverts them too). */
  extra: ChangeRow[];
  /** Architect change rows reverted entirely (a delete or an add the user's change overrules). */
  reverted: Set<number>;
  /** Objects where every part of the architect's change was overruled (not flagged as changed). */
  protectedKeys: Set<string>;
  conflictIds: number[];
  /** Unlocked manual changes the sources replaced. */
  replacedEntryIds: number[];
};

const keyOf = (t: string, id: number | null) => `${t}:${id}`;

async function liveConflicts(entryId: number) {
  return db.select().from(manualConflictsTable).where(and(eq(manualConflictsTable.manualChangeId, entryId), inArray(manualConflictsTable.status, ["open", "kept"])));
}

/**
 * Check the architect's change rows (an automatic update or a revision) against the user's manual changes. Where a
 * locked change disagrees, put the user's value back and record a conflict; unlocked changes are marked replaced.
 */
export async function protectManual(modelId: number, diagramId: number, changes: ChangeRow[], info: { title: string; reason: string }): Promise<Protection> {
  const p: Protection = { extra: [], reverted: new Set(), protectedKeys: new Set(), conflictIds: [], replacedEntryIds: [] };
  const entries = await db.select().from(manualChangesTable).where(and(eq(manualChangesTable.diagramId, diagramId), eq(manualChangesTable.status, "active"))).orderBy(asc(manualChangesTable.id));
  if (!entries.length || !changes.length) return p;
  const conflicts: (typeof manualConflictsTable.$inferInsert)[] = [];
  const replaced = new Set<number>();
  const conflict = (e: ManualChangeRow, x: Partial<typeof manualConflictsTable.$inferInsert> & { kind: string }) =>
    conflicts.push({ modelId, diagramId, manualChangeId: e.id, objectType: e.objectType, objectId: e.objectId, entityId: e.entityId, attributeId: e.objectType === "attribute" ? e.objectId : null, title: info.title, reason: info.reason, ...x });

  return notManual(async () => {
    for (const c of changes) {
      if (!isTracked(c.objectType) || !c.objectId || c.undone) continue;
      const type = c.objectType;
      const on = entries.filter((e) => e.objectType === type && e.objectId === c.objectId);
      if (c.action === "update") {
        const b = ((c.before ?? {}) as Record<string, Row>)[type];
        const a = ((c.after ?? {}) as Record<string, Row>)[type];
        if (!a || !b) continue;
        const props = TRACKED[type].filter((k) => !same(b[k], a[k]));
        const restore: Row = {};
        for (const k of props) {
          const e = [...on].reverse().find((x) => x.action === "create" || (x.action === "update" && x.properties.includes(k)));
          if (!e) continue;
          if (!e.locked) {
            replaced.add(e.id);
            continue;
          }
          restore[k] = b[k];
          conflict(e, { kind: "property", property: k, mine: b[k] ?? null, theirs: a[k] ?? null });
        }
        if (Object.keys(restore).length) {
          const exists = await stillThere(type, c.objectId);
          if (exists) {
            const r = await patchObject(type, c.objectId, restore, "system");
            if (r) p.extra.push(r);
          }
          if (Object.keys(restore).length === props.length) p.protectedKeys.add(keyOf(type, c.objectId));
        }
      } else if (c.action === "delete") {
        const covering = entries.filter((e) => e.action !== "delete" && ((e.objectType === type && e.objectId === c.objectId) || (type === "entity" && e.entityId === c.objectId)));
        const locked = covering.find((e) => e.locked);
        if (locked) {
          await revertChange(c);
          p.reverted.add(c.id);
          p.protectedKeys.add(keyOf(type, c.objectId));
          conflict(locked, { kind: "removed", objectType: type, objectId: c.objectId, attributeId: type === "attribute" ? c.objectId : null, entityId: type === "entity" ? c.objectId : locked.entityId, mine: "kept", theirs: "removed" });
        } else covering.forEach((e) => replaced.add(e.id));
      } else if (c.action === "create" && (type === "entity" || type === "attribute")) {
        if (!(await stillThere(type, c.objectId))) continue;
        const a = ((c.after ?? {}) as Record<string, Row>)[type]!;
        const table = type === "entity" ? String(a.name) : await entityName(a.entityId as number);
        const del = entries.filter((e) => e.action === "delete" && e.objectType === type && lc(e.meta.table) === lc(table) && (type === "entity" || lc(e.meta.column) === lc(String(a.name))));
        const locked = del.find((e) => e.locked);
        if (locked) {
          const snapshot: Row = type === "entity" ? { entity: a, attributes: await batchAttributes(changes, c.objectId) } : { attribute: a, table };
          await revertChange(c);
          p.reverted.add(c.id);
          p.protectedKeys.add(keyOf(type, c.objectId));
          const ent = type === "attribute" ? await findEntity(diagramId, a.entityId as number, [table]) : undefined;
          conflict(locked, { kind: "added", objectType: type, objectId: null, attributeId: null, entityId: ent?.id ?? null, mine: "removed", theirs: "added", theirsSnapshot: snapshot });
        } else del.forEach((e) => replaced.add(e.id));
      }
    }
    if (conflicts.length) {
      const rows = await db.insert(manualConflictsTable).values(conflicts).returning();
      p.conflictIds = rows.map((r) => r.id);
      await flagConflicts(rows);
    }
    p.replacedEntryIds = [...replaced];
    if (replaced.size) await db.update(manualChangesTable).set({ status: "replaced" }).where(inArray(manualChangesTable.id, [...replaced]));
    return p;
  });
}

async function stillThere(type: string, id: number) {
  const t = type === "entity" ? entitiesTable : type === "attribute" ? attributesTable : type === "relationship" ? relationshipsTable : constraintsTable;
  const [r] = await db.select({ id: t.id }).from(t).where(eq(t.id, id));
  return !!r;
}

/** Attribute rows the same batch created in a table (to add them with the table if the user lets the source win). */
async function batchAttributes(changes: ChangeRow[], entityId: number) {
  return changes
    .filter((c) => c.objectType === "attribute" && c.action === "create")
    .map((c) => ((c.after ?? {}) as Record<string, Row>).attribute)
    .filter((a): a is Row => !!a && a.entityId === entityId);
}

function conflictText(c: ManualConflictRow, label: string) {
  if (c.kind === "property") return { message: `Sources disagree with your change to ${label}: they say ${propLabel(c.property)} ${fmt(c.theirs)}; yours (${fmt(c.mine)}) is kept.`, suggestion: "Keep yours, or use the sources' value." };
  if (c.kind === "removed") return { message: `Sources no longer have ${label}; it stays because you changed it.`, suggestion: "Keep it, or let the sources remove it." };
  return { message: `Sources bring back ${label}, which you deleted; it stays out.`, suggestion: "Keep it out, or let the sources add it." };
}

async function conflictLabel(c: ManualConflictRow, entry?: ManualChangeRow) {
  if (c.kind === "added") {
    const s = (c.theirsSnapshot ?? {}) as Record<string, Row>;
    return s.entity ? String(s.entity.name) : `${String(s.table ?? "")}.${String(s.attribute?.name ?? "")}`;
  }
  if (c.kind === "removed" && c.objectType === "entity") return (await entityName(c.objectId)) ?? (entry ? tableOf(entry) : "");
  if (c.kind === "removed" && c.objectType === "attribute" && c.objectId) {
    const [a] = await db.select().from(attributesTable).where(eq(attributesTable.id, c.objectId));
    if (a) return `${(await entityName(a.entityId)) ?? ""}.${a.name}`;
  }
  return entry ? labelOf(entry) : "";
}

async function flagConflicts(rows: ManualConflictRow[]) {
  if (!rows.length) return;
  const entries = await db.select().from(manualChangesTable).where(inArray(manualChangesTable.id, [...new Set(rows.map((r) => r.manualChangeId))]));
  const vals = [];
  for (const r of rows) {
    if (!r.entityId) continue;
    const t = conflictText(r, await conflictLabel(r, entries.find((e) => e.id === r.manualChangeId)));
    vals.push({ diagramId: r.diagramId, entityId: r.entityId, attributeId: r.attributeId, severity: "warning", source: "manual", ruleId: `conflict:${r.id}`, message: t.message, suggestion: t.suggestion, status: "open" });
  }
  if (vals.length) await db.insert(findingsTable).values(vals);
}

// ---------------- the user's decisions ----------------

/** Apply what the sources wanted for these conflicts, as one automatic update the user can accept or undo. */
async function useSources(entry: ManualChangeRow, cs: ManualConflictRow[], why: string) {
  const changes: ChangeRow[] = [];
  await notManual(async () => {
    for (const c of cs) {
      if (c.kind === "property" && c.objectId && c.property && (await stillThere(c.objectType, c.objectId))) {
        const r = await patchObject(c.objectType, c.objectId, { [c.property]: c.theirs }, "architect");
        if (r) changes.push(r);
      } else if (c.kind === "removed" && c.objectId && (await stillThere(c.objectType, c.objectId))) {
        const r = await deleteObject(c.objectType, c.objectId, "architect");
        if (r) changes.push(r);
      } else if (c.kind === "added") {
        const s = (c.theirsSnapshot ?? {}) as Record<string, Row> & { attributes?: Row[] };
        if (s.entity) {
          if (await findEntity(c.diagramId, null, [String(s.entity.name)])) continue;
          const r = await createEntity(c.diagramId, { name: String(s.entity.name), schemaName: (s.entity.schemaName as string) ?? null, role: String(s.entity.role ?? "entity"), definition: String(s.entity.definition ?? ""), options: (s.entity.options as Record<string, string>) ?? {}, lineage: (s.entity.lineage as never) ?? null }, "architect");
          changes.push(r.change);
          for (const a of s.attributes ?? []) {
            const ar = await createAttribute(r.entity.id, { ...(pick(a, ATTR_FIELDS) as { name: string; dataType: string }), lineage: (a.lineage as never) ?? null }, "architect");
            if (ar) changes.push(ar.change);
          }
        } else if (s.attribute) {
          const ent = await findEntity(c.diagramId, s.attribute.entityId as number, [String(s.table ?? "")]);
          if (!ent || (await findAttribute(ent, null, [String(s.attribute.name)]))) continue;
          const ar = await createAttribute(ent.id, { ...(pick(s.attribute, ATTR_FIELDS) as { name: string; dataType: string }), lineage: (s.attribute.lineage as never) ?? null }, "architect");
          if (ar) changes.push(ar.change);
        }
      }
    }
  });
  await db.update(manualConflictsTable).set({ status: "used_source" }).where(inArray(manualConflictsTable.id, cs.map((c) => c.id)));
  await clearConflictFlags(cs.map((c) => c.id));
  const row = changes.length
    ? await recordUpdate(entry.modelId, entry.diagramId, { title: `${USE_SOURCE_TITLE}: ${labelOf(entry)}`, reason: `${why}, so the sources' values apply.` }, changes, [])
    : null;
  return row;
}

async function loadEntry(id: number) {
  const [e] = await db.select().from(manualChangesTable).where(eq(manualChangesTable.id, id));
  if (!e || e.status === "undone") throw new DesignError(404, "Manual change not found");
  return e;
}

/** Lock: the user's value wins (restored if the sources had replaced it). Unlock: the sources decide. */
export async function setManualLocked(id: number, locked: boolean) {
  const e = await loadEntry(id);
  if (locked && e.locked && e.status !== "replaced") return e.modelId;
  await db.update(manualChangesTable).set({ locked }).where(eq(manualChangesTable.id, id));
  if (!locked) {
    const cs = await liveConflicts(e.id);
    if (cs.length) {
      const row = await useSources({ ...e, locked }, cs, `You unlocked ${labelOf(e)}`);
      await db.update(manualChangesTable).set({ status: "replaced", replacedByUpdateId: row?.id ?? null }).where(eq(manualChangesTable.id, id));
    }
  } else if (e.status === "replaced") {
    await restoreMine(e);
  }
  await afterManual(e.diagramId);
  return e.modelId;
}

/** Put the user's value back after the sources replaced it. */
async function restoreMine(e: ManualChangeRow) {
  let restored = false;
  if (e.replacedByUpdateId) {
    const [u] = await db.select().from(designProposalsTable).where(eq(designProposalsTable.id, e.replacedByUpdateId));
    // An update made only to let the sources win for this change is undone exactly.
    if (u && u.title.startsWith(USE_SOURCE_TITLE) && (u.status === "auto" || u.status === "accepted")) {
      restored = await undoUpdate(u.id).then(() => true, () => false);
    }
  }
  if (!restored) await notManual(() => reapply(e, "system"));
  await db.update(manualChangesTable).set({ status: "active", replacedByUpdateId: null }).where(eq(manualChangesTable.id, e.id));
  await db
    .update(manualConflictsTable)
    .set({ status: "kept" })
    .where(and(eq(manualConflictsTable.manualChangeId, e.id), eq(manualConflictsTable.status, "used_source")));
}

/** Lock or unlock every manual change of a model, or of one table. */
export async function setManualLockedMany(modelId: number, locked: boolean, entityId: number | null) {
  const rows = await db
    .select()
    .from(manualChangesTable)
    .where(and(eq(manualChangesTable.modelId, modelId), inArray(manualChangesTable.status, ["active", "replaced"])))
    .orderBy(asc(manualChangesTable.id));
  for (const e of rows) {
    if (entityId && e.entityId !== entityId) continue;
    if (e.locked === locked && !(locked && e.status === "replaced")) continue;
    await setManualLocked(e.id, locked);
  }
}

async function loadConflict(id: number) {
  const [c] = await db.select().from(manualConflictsTable).where(eq(manualConflictsTable.id, id));
  if (!c) throw new DesignError(404, "Conflict not found");
  if (c.status !== "open" && c.status !== "kept") throw new DesignError(400, "This conflict is already settled.");
  return c;
}

/** Keep the user's value; the flag clears and the change stays locked. */
export async function keepMine(id: number) {
  const c = await loadConflict(id);
  await db.update(manualConflictsTable).set({ status: "kept" }).where(eq(manualConflictsTable.id, id));
  await clearConflictFlags([id]);
  return c.modelId;
}

/** Use the sources' value: the manual change is unlocked (its other disagreements go to the sources too). */
export async function useSource(id: number) {
  const c = await loadConflict(id);
  return setManualLocked(c.manualChangeId, false);
}

async function afterManual(diagramId: number) {
  const d = await getDiagramRow(diagramId);
  if (d) await runLint(d, null);
}

// ---------------- full redesign ----------------

/** After a redesign from scratch: put every locked manual change back, finding objects by name. */
export async function replayManual(modelId: number, diagramId: number) {
  const entries = await db
    .select()
    .from(manualChangesTable)
    .where(and(eq(manualChangesTable.modelId, modelId), eq(manualChangesTable.status, "active"), eq(manualChangesTable.locked, true)))
    .orderBy(asc(manualChangesTable.id));
  const old = await db.select().from(manualConflictsTable).where(and(eq(manualConflictsTable.modelId, modelId), inArray(manualConflictsTable.status, ["open", "kept"])));
  if (old.length) {
    await db.update(manualConflictsTable).set({ status: "dropped" }).where(inArray(manualConflictsTable.id, old.map((c) => c.id)));
    await clearConflictFlags(old.map((c) => c.id));
  }
  if (!entries.length) return 0;
  let n = 0;
  await notManual(async () => {
    for (const e of entries) {
      if (e.diagramId !== diagramId) await db.update(manualChangesTable).set({ diagramId }).where(eq(manualChangesTable.id, e.id));
      try {
        await reapply({ ...e, diagramId, objectId: e.diagramId === diagramId ? e.objectId : null, entityId: e.diagramId === diagramId ? e.entityId : null }, "system");
        n++;
      } catch (err) {
        logger.warn({ err, manualChangeId: e.id }, "could not re-apply a manual change");
      }
    }
  });
  await addMessage(diagramId, "event", `Re-applied ${n} of your locked manual change${n === 1 ? "" : "s"} after the redesign.`);
  return n;
}

/** The user's locked changes, for the architect's prompts. */
export async function manualPrompt(modelId: number): Promise<string> {
  const rows = await db
    .select()
    .from(manualChangesTable)
    .where(and(eq(manualChangesTable.modelId, modelId), eq(manualChangesTable.status, "active"), eq(manualChangesTable.locked, true)))
    .orderBy(desc(manualChangesTable.id))
    .limit(80);
  if (!rows.length) return "";
  return `THE USER'S OWN CHANGES (locked: they win over the sources; keep them exactly and do not undo or contradict them):
${rows.reverse().map((r) => `- ${r.summary}`).join("\n")}
`;
}

// ---------------- view ----------------

export async function listManual(modelId: number) {
  const entries = await db
    .select()
    .from(manualChangesTable)
    .where(and(eq(manualChangesTable.modelId, modelId), inArray(manualChangesTable.status, ["active", "replaced"])))
    .orderBy(desc(manualChangesTable.id));
  const conflicts = await db.select().from(manualConflictsTable).where(eq(manualConflictsTable.modelId, modelId)).orderBy(desc(manualConflictsTable.id)).limit(200);
  const byEntry = new Map<number, ManualChangeRow>(entries.map((e) => [e.id, e]));
  const live = conflicts.filter((c) => c.status === "open" || c.status === "kept");
  const extra = live.filter((c) => !byEntry.has(c.manualChangeId)).map((c) => c.manualChangeId);
  if (extra.length) for (const e of await db.select().from(manualChangesTable).where(inArray(manualChangesTable.id, extra))) byEntry.set(e.id, e);
  return {
    entries: entries.map((e) => ({
      id: e.id,
      diagramId: e.diagramId,
      action: e.action as "create",
      objectType: e.objectType as "entity",
      entityId: e.entityId,
      attributeId: e.objectType === "attribute" ? e.objectId : null,
      table: tableOf(e),
      label: labelOf(e),
      summary: e.summary,
      locked: e.locked,
      status: e.status as "active",
      openConflicts: live.filter((c) => c.manualChangeId === e.id && c.status === "open").length,
      createdAt: e.createdAt,
    })),
    conflicts: await Promise.all(
      live.map(async (c) => {
        const e = byEntry.get(c.manualChangeId);
        return {
          id: c.id,
          manualChangeId: c.manualChangeId,
          manualSummary: e?.summary ?? "",
          kind: c.kind as "property",
          label: await conflictLabel(c, e),
          entityId: c.entityId,
          attributeId: c.attributeId,
          property: c.property ? propLabel(c.property) : null,
          mine: c.kind === "property" ? fmt(c.mine) : c.kind === "removed" ? "keep it" : "leave it out",
          theirs: c.kind === "property" ? fmt(c.theirs) : c.kind === "removed" ? "remove it" : "add it",
          title: c.title,
          reason: c.reason,
          status: c.status as "open",
          createdAt: c.createdAt,
        };
      }),
    ),
  };
}
