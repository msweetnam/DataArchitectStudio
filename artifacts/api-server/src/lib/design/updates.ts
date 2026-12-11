/**
 * Automatic updates of the logical model after sources or demand changed. The architect's change is applied at once,
 * the tables and columns it touched are flagged (findings with source "update"), and the user accepts it (the flags
 * clear) or undoes it (exactly its change rows are reverted). Leaving it flagged is fine too.
 */
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db, attributesTable, changesTable, designProposalsTable, findingsTable, manualChangesTable, manualConflictsTable, relationshipsTable, type ChangeRow, type DesignProposalRow, type SourceSwap } from "@workspace/db";
import { applyOperations, addMessage, type AiOp } from "../architect";
import { getDiagramRow, notManual, revertChange } from "../modelStore";
import { protectManual, USE_SOURCE_TITLE, type Protection } from "./manual";
import { runLint } from "../lint";
import { loadDesignInputs, Resolver } from "./data";
import { syncLineageFindings } from "./problems";
import { DesignError } from "./errors";

export type UpdateInput = { title: string; reason: string; operations: AiOp[]; trigger: { fieldIds: number[]; itemIds: number[] }; swap?: SourceSwap | null };

const ruleOf = (id: number) => `update:${id}`;

/** Which tables and columns a set of change rows touched. */
async function touched(changes: ChangeRow[]) {
  const entityIds = new Set<number>();
  const attributeIds = new Set<number>();
  for (const c of changes) {
    if (!c.objectId) continue;
    if (c.objectType === "entity") entityIds.add(c.objectId);
    if (c.objectType === "attribute") attributeIds.add(c.objectId);
  }
  const attrs = attributeIds.size ? await db.select().from(attributesTable).where(inArray(attributesTable.id, [...attributeIds])) : [];
  return { entityIds: [...entityIds], attributeIds: attrs.map((a) => a.id), attrEntity: new Map(attrs.map((a) => [a.id, a.entityId])) };
}

/** Apply one update to the logical diagram and flag what it changed. Returns the update row, or null when nothing changed. */
export async function applyUpdate(modelId: number, diagramId: number, u: UpdateInput): Promise<DesignProposalRow | null> {
  const res = new Resolver(await loadDesignInputs(modelId));
  const { changes, errors } = await notManual(() => applyOperations(diagramId, u.operations, { design: res, actor: "architect" }));
  const prot = await protectManual(modelId, diagramId, changes, { title: u.title, reason: u.reason });
  return recordUpdate(modelId, diagramId, u, changes, errors, prot);
}

/**
 * Record change rows the architect wrote as one automatic update: flag what they touched and keep their ids for undo.
 * With a protection result, what the user's locked changes overruled is neither flagged nor counted.
 */
export async function recordUpdate(
  modelId: number,
  diagramId: number,
  u: { title: string; reason: string; operations?: AiOp[]; trigger?: UpdateInput["trigger"]; swap?: SourceSwap | null },
  changes: ChangeRow[],
  errors: string[],
  prot?: Protection,
): Promise<DesignProposalRow | null> {
  const net = prot ? changes.filter((c) => !prot.reverted.has(c.id) && !prot.protectedKeys.has(`${c.objectType}:${c.objectId}`)) : changes;
  const all = [...changes, ...(prot?.extra ?? [])];
  const kept = prot?.conflictIds.length ?? 0;
  const keptNote = kept ? ` Your locked changes won ${kept} disagreement${kept === 1 ? "" : "s"}; see Conflicts under Changes on the design page.` : "";
  if (!net.length) {
    if (kept) {
      await addMessage(diagramId, "event", `Sources changed (${u.title}), but your locked changes win.${keptNote}`);
      await syncLineageFindings(modelId);
      const d = await getDiagramRow(diagramId);
      if (d) await runLint(d, null);
      return null;
    }
    if (!errors.length) return null;
    const [row] = await db
      .insert(designProposalsTable)
      .values({ modelId, diagramId, title: u.title, reason: u.reason, operations: u.operations ?? [], trigger: u.trigger ?? { fieldIds: [], itemIds: [] }, swap: u.swap ?? null, status: "failed", result: `Could not apply: ${errors.join("; ")}` })
      .returning();
    return row!;
  }
  const t = await touched(net);
  const [row] = await db
    .insert(designProposalsTable)
    .values({
      modelId,
      diagramId,
      title: u.title,
      reason: u.reason,
      operations: u.operations ?? [],
      trigger: u.trigger ?? { fieldIds: [], itemIds: [] },
      swap: u.swap ?? null,
      status: "auto",
      result: (errors.length ? `Applied ${net.length} change(s); could not apply: ${errors.join("; ")}` : `Applied ${net.length} change(s)`) + (kept ? `; your locked changes won ${kept} disagreement(s)` : ""),
      changeIds: all.map((c) => c.id),
      entityIds: t.entityIds,
      attributeIds: t.attributeIds,
    })
    .returning();
  if (prot?.replacedEntryIds.length) await db.update(manualChangesTable).set({ replacedByUpdateId: row!.id }).where(inArray(manualChangesTable.id, prot.replacedEntryIds));
  const flags = [
    ...t.attributeIds.map((aid) => ({ entityId: t.attrEntity.get(aid) ?? null, attributeId: aid })),
    ...t.entityIds.filter((eid) => ![...t.attrEntity.values()].includes(eid) || net.some((c) => c.objectType === "entity" && c.objectId === eid && c.action === "create")).map((eid) => ({ entityId: eid, attributeId: null })),
  ];
  if (flags.length) {
    await db.insert(findingsTable).values(
      flags.map((f) => ({
        diagramId,
        entityId: f.entityId,
        attributeId: f.attributeId,
        severity: "info",
        source: "update",
        ruleId: ruleOf(row!.id),
        message: `Changed automatically: ${u.title}`,
        suggestion: `${u.reason} Accept the change or undo it.`.trim(),
        status: "open",
      })),
    );
  }
  await addMessage(diagramId, "event", `The architect updated the model: ${u.title}. Accept or undo it under Changes on the design page.${keptNote}`, net.map((c) => c.summary));
  await syncLineageFindings(modelId);
  const d = await getDiagramRow(diagramId);
  if (d) await runLint(d, null);
  return row!;
}

async function loadUpdate(id: number) {
  const [p] = await db.select().from(designProposalsTable).where(eq(designProposalsTable.id, id));
  if (!p) throw new DesignError(404, "Update not found");
  return p;
}

async function clearFlags(p: DesignProposalRow) {
  await db.delete(findingsTable).where(and(eq(findingsTable.source, "update"), eq(findingsTable.ruleId, ruleOf(p.id))));
}

/** Keep an automatic update: its flags clear. */
export async function acceptUpdate(id: number) {
  const p = await loadUpdate(id);
  if (p.status !== "auto") throw new DesignError(400, "Only an automatic update that is waiting for review can be accepted.");
  await db.update(designProposalsTable).set({ status: "accepted" }).where(eq(designProposalsTable.id, id));
  await clearFlags(p);
  return p.modelId;
}

/**
 * Revert exactly the change rows of an automatic update, newest first. Refused when a later edit touched the same
 * objects, since reverting would throw that edit away.
 */
export async function undoUpdate(id: number, opts: { message?: string } = {}): Promise<{ modelId: number; changes: number; errors: string[] }> {
  const p = await loadUpdate(id);
  if (p.status !== "auto" && p.status !== "accepted") throw new DesignError(400, "This update cannot be undone.");
  if (!p.diagramId || !p.changeIds.length) throw new DesignError(400, "This update has no changes to undo.");
  const rows = (await db.select().from(changesTable).where(inArray(changesTable.id, p.changeIds))).filter((c) => !c.undone);
  const first = Math.min(...p.changeIds);
  const later = (
    await db
      .select()
      .from(changesTable)
      .where(and(eq(changesTable.diagramId, p.diagramId), gt(changesTable.id, first), eq(changesTable.undone, false), sql`${changesTable.action} <> 'undo'`))
  ).filter((c) => !p.changeIds.includes(c.id));
  const objects = new Set(rows.filter((c) => c.objectId).map((c) => `${c.objectType}:${c.objectId}`));
  const created = new Set(rows.filter((c) => c.objectType === "entity" && c.action === "create" && c.objectId).map((c) => c.objectId!));
  const laterAttrs = later.filter((c) => c.objectType === "attribute" && c.objectId).map((c) => c.objectId!);
  const attrEntity = new Map(
    (laterAttrs.length ? await db.select({ id: attributesTable.id, entityId: attributesTable.entityId }).from(attributesTable).where(inArray(attributesTable.id, laterAttrs)) : []).map((a) => [a.id, a.entityId]),
  );
  const laterRels = later.filter((c) => c.objectType === "relationship" && c.objectId).map((c) => c.objectId!);
  const relEntities = new Map(
    (laterRels.length ? await db.select().from(relationshipsTable).where(inArray(relationshipsTable.id, laterRels)) : []).map((r) => [r.id, [r.parentEntityId, r.childEntityId]]),
  );
  const conflicts = later.filter(
    (c) =>
      objects.has(`${c.objectType}:${c.objectId}`) ||
      (c.objectType === "attribute" && created.has(attrEntity.get(c.objectId ?? -1) ?? -1)) ||
      (c.objectType === "relationship" && (relEntities.get(c.objectId ?? -1) ?? []).some((e) => created.has(e))),
  );
  if (conflicts.length) {
    const names = [...new Set(conflicts.map((c) => c.objectName))].slice(0, 5).join(", ");
    throw new DesignError(409, `Later edits changed ${names} after this update. Undo those edits first, or keep the update.`);
  }
  for (const c of rows.sort((a, b) => b.id - a.id)) await revertChange(c);
  await db.update(designProposalsTable).set({ status: "undone" }).where(eq(designProposalsTable.id, id));
  await clearFlags(p);
  // Manual changes this update replaced are the user's again; undoing a "sources decide" update locks them again.
  const back = await db.select().from(manualChangesTable).where(eq(manualChangesTable.replacedByUpdateId, id));
  if (back.length) {
    const relock = p.title.startsWith(USE_SOURCE_TITLE);
    await db.update(manualChangesTable).set({ status: "active", replacedByUpdateId: null, ...(relock ? { locked: true } : {}) }).where(inArray(manualChangesTable.id, back.map((e) => e.id)));
    if (relock) await db.update(manualConflictsTable).set({ status: "kept" }).where(and(inArray(manualConflictsTable.manualChangeId, back.map((e) => e.id)), eq(manualConflictsTable.status, "used_source")));
  }
  await addMessage(p.diagramId, "event", opts.message ?? `You undid the automatic update: ${p.title}`);
  await syncLineageFindings(p.modelId);
  const d = await getDiagramRow(p.diagramId);
  if (d) await runLint(d, null);
  return { modelId: p.modelId, changes: rows.length, errors: [] };
}

