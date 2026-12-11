/**
 * Push (logical → physical, through the target architect) and pull (physical → logical, deterministic) for
 * selected compare items. Every change goes through the normal change log, and each batch records the sync marks
 * it replaced so undoing the batch brings the differences back.
 */
import { and, eq } from "drizzle-orm";
import { db, diagramsTable, entitiesTable, attributesTable, constraintsTable, type ChangeRow, type AttributeRow, type SyncBatch } from "@workspace/db";
import {
  getDiagramRow,
  createEntity,
  updateEntity,
  deleteEntity,
  createAttribute,
  updateAttribute,
  deleteAttribute,
  createRelationship,
  updateRelationship,
  deleteRelationship,
  createConstraint,
  updateConstraint,
  deleteConstraint,
  lastUndoable,
  undoLast,
  loadDiagramGraph,
} from "./modelStore";
import {
  compareDiagrams,
  relinkCreated,
  markKey,
  updateSyncState,
  typeClass,
  stripIdentity,
  snake,
  singular,
  TABLE_PREFIX,
  AUDIT_RE,
  CompareError,
  clearOutOfSyncCache,
  type CompareResult,
  type DiffItem,
  type CompareContext,
} from "./compare";
import {
  applyOperations,
  architectSystem,
  knowledgePack,
  loadTarget,
  describeGraph,
  saveDecisions,
  saveArchitectFindings,
  addMessage,
  opsSpecFor,
  transformationContext,
  type AiOp,
  type AiDecision,
  type AiFinding,
} from "./architect";
import { complete, extractJson } from "./ai";
import { runLint } from "./lint";

export type SyncResult = { diagramId: number; changes: ChangeRow[]; errors: string[] };
export type PushOperation = { summary: string; op: AiOp };
export type PushPreview = {
  reply: string;
  operations: PushOperation[];
  decisions: AiDecision[];
  findings: AiFinding[];
};

function pick(cmp: CompareResult, keys: string[]): DiffItem[] {
  const set = new Set(keys);
  const items = cmp.items.filter((i) => set.has(i.key));
  if (!items.length) throw new CompareError("None of the selected differences exist any more. Refresh the comparison.");
  return items;
}

// ---------------- marks & batches ----------------

/** Sync-mark keys for an item, including the children of a whole entity on the side(s) it exists on. */
function markKeysFor(ctx: CompareContext, it: DiffItem): string[] {
  const out: string[] = [];
  if (it.logical) out.push(markKey("L", it.kind, it.logical.id));
  if (it.physical) out.push(markKey("P", it.kind, it.physical.id));
  if (it.kind === "entity") {
    if (it.logical) {
      for (const a of ctx.L.attributes) if (a.entityId === it.logical.id) out.push(markKey("L", "attribute", a.id));
      for (const c of ctx.L.constraints) if (c.entityId === it.logical.id) out.push(markKey("L", "constraint", c.id));
      for (const r of ctx.L.relationships)
        if (r.parentEntityId === it.logical.id || r.childEntityId === it.logical.id) out.push(markKey("L", "relationship", r.id));
    }
    if (it.physical) {
      for (const a of ctx.P.attributes) if (a.entityId === it.physical.id) out.push(markKey("P", "attribute", a.id));
      for (const c of ctx.P.constraints) if (c.entityId === it.physical.id) out.push(markKey("P", "constraint", c.id));
    }
  }
  return out;
}

function createdKeys(side: "L" | "P", changes: ChangeRow[]): string[] {
  const out: string[] = [];
  for (const c of changes) {
    if (c.objectId) out.push(markKey(side, c.objectType, c.objectId));
    const after = (c.after ?? {}) as { createdAttributes?: AttributeRow[] };
    for (const a of after.createdAttributes ?? []) out.push(markKey(side, "attribute", a.id));
  }
  return out;
}

async function recordBatch(physicalDiagramId: number, keys: string[], changes: ChangeRow[], lineage: SyncBatch["lineage"] = []) {
  const now = new Date().toISOString();
  await updateSyncState(physicalDiagramId, (s) => {
    const marks = { ...(s.marks ?? {}) };
    const prevMarks: Record<string, string | null> = {};
    for (const k of new Set(keys)) {
      prevMarks[k] = marks[k] ?? null;
      marks[k] = now;
    }
    const batches: SyncBatch[] = [...(s.batches ?? []), { changeIds: changes.map((c) => c.id), prevMarks, lineage, at: now }].slice(-20);
    return { ...s, marks, batches };
  });
}

/** Undo the change rows of a push or pull batch (newest first) and restore the sync marks it replaced. */
export async function undoBatch(physicalDiagramId: number, changeIds: number[]): Promise<SyncResult> {
  const d = await getDiagramRow(physicalDiagramId);
  if (!d) throw new CompareError("Diagram not found");
  const ids = new Set(changeIds);
  const diagramIds = [d.id, d.sourceDiagramId].filter((x): x is number => !!x);
  const undone: ChangeRow[] = [];
  const errors: string[] = [];
  for (const did of diagramIds) {
    for (;;) {
      const last = await lastUndoable(did);
      if (!last || !ids.has(last.id)) break;
      const u = await undoLast(did);
      if (!u) break;
      undone.push(u);
      ids.delete(last.id);
    }
  }
  if (ids.size) errors.push(`${ids.size} change(s) could not be undone because later edits were made on top of them.`);
  const state = (d.syncState ?? {}) as { batches?: SyncBatch[] };
  const batch = (state.batches ?? []).find((b) => b.changeIds.some((id) => changeIds.includes(id)));
  // Only restore marks and lineage when the whole batch was undone; otherwise its objects are still in place.
  if (batch && ids.size === 0) {
    await updateSyncState(physicalDiagramId, (s) => {
      const marks = { ...(s.marks ?? {}) };
      for (const [k, v] of Object.entries(batch.prevMarks)) {
        if (v) marks[k] = v;
        else delete marks[k];
      }
      return { ...s, marks, batches: (s.batches ?? []).filter((b) => b.at !== batch.at) };
    });
    for (const x of batch.lineage ?? []) {
      if (x.table === "entity") await db.update(entitiesTable).set({ sourceEntityId: x.prev }).where(eq(entitiesTable.id, x.id));
      if (x.table === "attribute") await db.update(attributesTable).set({ sourceAttributeId: x.prev }).where(eq(attributesTable.id, x.id));
      if (x.table === "constraint") await db.update(constraintsTable).set({ sourceConstraintId: x.prev }).where(eq(constraintsTable.id, x.id));
    }
  }
  for (const did of diagramIds) {
    const row = await getDiagramRow(did);
    if (row) await runLint(row, (await loadTarget(row.targetId ?? ""))?.family ?? null);
  }
  return { diagramId: physicalDiagramId, changes: undone, errors };
}

// ---------------- push ----------------

function describeItem(it: DiffItem): string {
  const where = (s: DiffItem["logical"]) => (s ? (s.entityName ? `${s.entityName}.${s.name}` : s.name) : "");
  if (it.status === "only_logical")
    return `- [${it.key}] NEW IN LOGICAL ${it.kind} ${where(it.logical)} (${it.logical!.detail}) — add it to the physical model`;
  if (it.status === "only_physical")
    return `- [${it.key}] ${it.origin === "logical" ? "DELETED FROM LOGICAL" : "ONLY IN PHYSICAL"} ${it.kind} ${where(it.physical)} (${it.physical!.detail}) — remove it from the physical model`;
  const props = it.props
    .filter((p) => !p.expected)
    .map((p) => `${p.label}: logical ${JSON.stringify(p.logical)} vs physical ${JSON.stringify(p.physical)}`)
    .join("; ");
  return `- [${it.key}] CHANGED ${it.kind} logical ${where(it.logical)} ↔ physical ${where(it.physical)}: ${props} — make the physical side follow the logical side`;
}

export function describeOp(op: AiOp): string {
  switch (op.op) {
    case "add_table":
      return `Add table ${op.table} (${(op.columns ?? []).length} columns)`;
    case "update_table":
      return `Update table ${op.table}: ${Object.keys(op.set ?? {}).join(", ")}`;
    case "drop_table":
      return `Drop table ${op.table}`;
    case "add_column":
      return `Add column ${op.table}.${op.column.name} ${op.column.type}`;
    case "update_column":
      return `Update ${op.table}.${op.column}: ${Object.entries(op.set ?? {})
        .map(([k, v]) => `${k} ${JSON.stringify(v)}`)
        .join(", ")}`;
    case "drop_column":
      return `Drop column ${op.table}.${op.column}`;
    case "add_relationship":
      return `Add relationship ${op.parent} → ${op.child}`;
    case "drop_relationship":
      return `Drop relationship ${op.parent} → ${op.child}`;
    case "update_relationship":
      return `Update relationship ${op.parent} → ${op.child}: ${Object.keys(op.set ?? {}).join(", ")}`;
    case "add_key":
      return `Add alternate key on ${op.table} (${op.columns.join(", ")})`;
    case "add_index":
      return `Add index on ${op.table} (${op.columns.join(", ")})`;
    case "add_check":
      return `Add check on ${op.table}: ${op.expression}`;
    case "drop_constraint":
      return `Drop ${op.name} on ${op.table}`;
    case "set_column_rules":
      return `Set check / allowed values on ${op.table}.${op.column}`;
    case "bind_domain":
      return op.domain ? `Bind ${op.table}.${op.column} to domain ${op.domain}` : `Unbind domain from ${op.table}.${op.column}`;
    case "add_transformation":
      return `Add transformation ${op.name ?? ""} (${op.from ?? "?"} → ${op.to ?? "?"})`;
    case "update_transformation":
      return `Update transformation ${op.name}: ${Object.keys(op.set ?? {}).join(", ")}`;
    case "drop_transformation":
      return `Remove transformation ${op.name}`;
    default:
      return JSON.stringify(op);
  }
}

function isDomainOnly(it: DiffItem) {
  const real = it.props.filter((p) => !p.expected);
  return it.kind === "attribute" && it.status === "changed" && real.length > 0 && real.every((p) => p.prop === "domainId");
}

/** Ask the target architect how to bring the selected logical changes into the physical model. Nothing is applied. */
export async function pushPreview(physicalDiagramId: number, keys: string[]): Promise<PushPreview> {
  const cmp = await compareDiagrams(physicalDiagramId);
  const items = pick(cmp, keys);
  const { ctx } = cmp;
  const pEnt = new Map(ctx.P.entities.map((e) => [e.id, e]));
  const pAttr = new Map(ctx.P.attributes.map((a) => [a.id, a]));
  const ops: AiOp[] = [];
  for (const it of items.filter(isDomainOnly)) {
    const a = pAttr.get(it.physical!.id)!;
    ops.push({ op: "bind_domain", table: pEnt.get(a.entityId)!.name, column: a.name, domain: it.props.find((p) => p.prop === "domainId")!.logical });
  }
  const rest = items.filter((i) => !isDomainOnly(i));
  if (!rest.length) {
    return { reply: "These are domain bindings only, so they are applied directly without the architect.", operations: ops.map((op) => ({ op, summary: describeOp(op) })), decisions: [], findings: [] };
  }
  const target = ctx.physicalRow.targetId ? await loadTarget(ctx.physicalRow.targetId) : null;
  if (!target) throw new CompareError("The physical model's target no longer exists.");
  const system = architectSystem(target, await knowledgePack(target), ctx.physicalRow);
  const prompt = `The user changed the LOGICAL model after you converted it and wants to bring these differences into the PHYSICAL model you own.

LOGICAL MODEL (source of truth for the selected differences):
${describeGraph(ctx.L)}

CURRENT PHYSICAL MODEL:
${describeGraph(ctx.physicalRow.architecture === "medallion" ? await loadDiagramGraph(ctx.physicalRow.id) : ctx.P)}
${ctx.physicalRow.architecture === "medallion" ? `${await transformationContext(ctx.physicalRow, await loadDiagramGraph(ctx.physicalRow.id))}
This is a medallion design. The differences were found against the ${(ctx.mirrorLayer ?? "silver").toUpperCase()} layer, which implements the logical model. Apply them to the ${ctx.mirrorLayer ?? "silver"} tables, then carry them through: add or adjust the upstream columns and tables that supply them (bronze${ctx.mirrorLayer === "gold" ? ", silver" : ""}), ${ctx.mirrorLayer === "gold" ? "" : "the gold tables that consume them, "}and the transformations between the layers.
` : ""}
SELECTED DIFFERENCES TO PUSH:
${rest.map(describeItem).join("\n")}

Apply each difference the way you would have at conversion: physical naming, mapped types for ${target.name}, your earlier modeling approach (dimensional or normalized), and the target's best practices. If a difference should not be carried over as-is (for example the platform does not support it), adapt it and explain why in a decision. Only touch what the selected differences need.
On add_table, add_column columns and add_key/add_index/add_check set "source" to the logical object it comes from ("LogicalEntity", "LogicalEntity.LogicalAttribute" or "LogicalEntity.LogicalKeyName") so lineage is kept.

${opsSpecFor(ctx.physicalRow)}

Return JSON:
{"reply":"short Markdown summary for the user of what you will change and why","operations":[...],"decisions":[{"object":"table.column","title":"...","rationale":"...","practice":"... or null"}],"findings":[{"object":"...","severity":"info|warning|critical","message":"...","suggestion":"..."}]}`;
  const text = await complete({ system, prompt, maxOutputTokens: 16000 });
  const parsed = extractJson<{ reply?: string; operations?: AiOp[]; decisions?: AiDecision[]; findings?: AiFinding[] }>(text);
  if (!parsed) throw new Error("The architect did not return a usable plan. Try again.");
  const all = [...ops, ...(parsed.operations ?? []).filter((o) => o && typeof o === "object" && typeof o.op === "string")];
  return {
    reply: parsed.reply ?? "",
    operations: all.map((op) => ({ op, summary: describeOp(op) })),
    decisions: (parsed.decisions ?? [])
      .filter((d) => d && d.title && d.rationale)
      .map((d) => ({ object: String(d.object ?? ""), title: String(d.title), rationale: String(d.rationale), practice: d.practice ?? null })),
    findings: (parsed.findings ?? [])
      .filter((f) => f && f.message)
      .map((f) => ({
        object: String(f.object ?? ""),
        severity: ["info", "warning", "critical"].includes(f.severity ?? "") ? f.severity! : "info",
        message: String(f.message),
        suggestion: f.suggestion ?? null,
      })),
  };
}

/** Apply a push preview the user approved. */
export async function pushApply(
  physicalDiagramId: number,
  input: { keys: string[]; operations: AiOp[]; decisions: AiDecision[]; findings: AiFinding[]; reply: string },
): Promise<SyncResult> {
  const cmp = await compareDiagrams(physicalDiagramId);
  const items = cmp.items.filter((i) => input.keys.includes(i.key));
  const { changes, errors } = await applyOperations(physicalDiagramId, input.operations, { lineage: cmp.ctx.L, actor: "architect" });
  const created = { entity: [] as number[], attribute: [] as number[], constraint: [] as number[] };
  for (const c of changes) {
    if (c.action !== "create" || !c.objectId) continue;
    if (c.objectType === "entity") created.entity.push(c.objectId);
    if (c.objectType === "attribute") created.attribute.push(c.objectId);
    if (c.objectType === "constraint") created.constraint.push(c.objectId);
    for (const a of ((c.after ?? {}) as { createdAttributes?: AttributeRow[] }).createdAttributes ?? []) created.attribute.push(a.id);
  }
  // entity creation logs its columns as separate create rows, which the loop above already collected
  await relinkCreated(physicalDiagramId, created);
  const g = await loadDiagramGraph(physicalDiagramId);
  await saveDecisions(physicalDiagramId, g, input.decisions);
  await saveArchitectFindings(physicalDiagramId, g, input.findings);
  // Items count as in sync only when every operation applied; otherwise they stay flagged so the user can push again.
  const itemKeys = errors.length ? [] : items.flatMap((i) => markKeysFor(cmp.ctx, i));
  if (itemKeys.length || changes.length) await recordBatch(physicalDiagramId, [...itemKeys, ...createdKeys("P", changes)], changes);
  if (changes.length || input.reply) {
    await addMessage(physicalDiagramId, "event", `You pushed ${items.length} logical change${items.length === 1 ? "" : "s"} to this physical model.`);
    const reply = (input.reply || "Done.") + (errors.length ? `\n\n_Some changes could not be applied: ${errors.join("; ")}_` : "");
    await addMessage(physicalDiagramId, "assistant", reply, changes.map((c) => c.summary));
  }
  const d = (await getDiagramRow(physicalDiagramId))!;
  await runLint(d, cmp.ctx.family);
  return { diagramId: physicalDiagramId, changes, errors };
}

// ---------------- pull ----------------

function pascal(s: string): string {
  return snake(s)
    .split("_")
    .filter(Boolean)
    .map((w) => (w === "id" ? "ID" : w[0]!.toUpperCase() + w.slice(1)))
    .join("");
}

type NameStyle = "pascal" | "snake" | "same";

function styleOf(names: string[]): NameStyle {
  if (!names.length) return "same";
  const snakeN = names.filter((n) => /_/.test(n) || /^[a-z0-9]+$/.test(n)).length;
  const pascalN = names.filter((n) => /^[A-Z][A-Za-z0-9]*$/.test(n)).length;
  return pascalN >= snakeN ? "pascal" : "snake";
}

function styled(name: string, style: NameStyle): string {
  return style === "pascal" ? pascal(name) : style === "snake" ? snake(name) : name;
}

function logicalEntityName(physical: string, ctx: CompareContext): string {
  const last = physical.split(".").pop() ?? physical;
  const base = singular(snake(last).replace(TABLE_PREFIX, ""));
  return styled(base, styleOf(ctx.L.entities.map((e) => e.name)));
}

function logicalAttrName(physical: string, ctx: CompareContext, logicalAttrIdOfP?: number) {
  if (logicalAttrIdOfP) {
    const l = ctx.L.attributes.find((a) => a.id === logicalAttrIdOfP);
    if (l) return l.name;
  }
  return styled(physical, styleOf(ctx.L.attributes.map((a) => a.name)));
}

/** Map a physical type back to the logical model's type vocabulary. */
export function logicalType(physical: string, ctx: CompareContext): string {
  const pc = typeClass(physical);
  const params = pc.params.length ? `(${pc.params.join(",")})` : "";
  // 1) reuse a type spelling the logical model already uses for the same family
  const counts = new Map<string, number>();
  for (const a of ctx.L.attributes) {
    const lc = typeClass(a.dataType);
    if (lc.cls !== pc.cls || (pc.cls === "int" && lc.size !== pc.size)) continue;
    const base = stripIdentity(a.dataType).replace(/\s*\(.*$/, "").trim();
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (best) return /^(string|decimal)$/.test(pc.cls) ? `${best}${params}` : best;
  // 2) reverse the target's type mapping (physical type or the Warehouse spelling in notes)
  const candidates = ctx.typeMappings.filter((m) => {
    const alts = [m.physicalType, ...((m.notes ?? "").match(/Warehouse:\s*([^;(]+(?:\([^)]*\))?)/i)?.slice(1) ?? [])];
    return alts.some((t) => {
      const c = typeClass(t.replace(/\((n|p,\s*s|max)\)/i, ""));
      return c.cls === pc.cls && (pc.cls !== "int" || c.size === pc.size);
    });
  });
  const m = candidates.sort((a, b) => Number(/\(/.test(a.logicalType)) - Number(/\(/.test(b.logicalType)))[0];
  if (m) {
    const first = m.logicalType.split("/")[0]!.trim();
    return /\(/.test(first) ? first.replace(/\([^)]*\)/, params) : first;
  }
  return stripIdentity(physical);
}

/** Copy the selected physical-side differences into the logical model. Deterministic; no AI. */
export async function pull(physicalDiagramId: number, keys: string[]): Promise<SyncResult> {
  const cmp = await compareDiagrams(physicalDiagramId);
  const items = pick(cmp, keys);
  const { ctx, matching: mt } = cmp;
  const L = ctx.logicalRow.id;
  const actor = "system" as const;
  const changes: ChangeRow[] = [];
  const errors: string[] = [];
  const lineage: { table: "entity" | "attribute" | "constraint"; pid: number; lid: number }[] = [];
  const pAttr = new Map(ctx.P.attributes.map((a) => [a.id, a]));
  const pEnt = new Map(ctx.P.entities.map((e) => [e.id, e]));
  const attrLofP = new Map(mt.attrLofP);
  const entityLofP = new Map(mt.entityLofP);

  const order: Record<string, number> = { entity: 0, attribute: 1, constraint: 2, relationship: 3 };
  const sorted = [...items].sort((a, b) => order[a.kind]! - order[b.kind]! || (a.status === "only_logical" ? 1 : 0) - (b.status === "only_logical" ? 1 : 0));

  const attrSpec = (p: AttributeRow) => ({
    name: logicalAttrName(p.name, ctx),
    dataType: logicalType(p.dataType, ctx),
    nullable: p.nullable,
    isPrimaryKey: p.isPrimaryKey,
    isUnique: p.isUnique,
    defaultValue: p.defaultValue,
    definition: p.definition,
    checkExpression: p.checkExpression,
    allowedValues: p.allowedValues ?? [],
    domainId: p.domainId,
  });

  const succeeded: DiffItem[] = [];
  for (const it of sorted) {
    try {
      if (it.status === "only_logical") {
        const id = it.logical!.id;
        const r =
          it.kind === "entity"
            ? await deleteEntity(id, actor)
            : it.kind === "attribute"
              ? await deleteAttribute(id, actor)
              : it.kind === "constraint"
                ? await deleteConstraint(id, actor)
                : await deleteRelationship(id, actor);
        if (r) changes.push(r.change);
        succeeded.push(it);
        continue;
      }
      if (it.status === "only_physical") {
        const pid = it.physical!.id;
        if (it.kind === "entity") {
          const p = pEnt.get(pid)!;
          const r = await createEntity(L, { name: logicalEntityName(p.name, ctx), definition: p.definition }, actor);
          changes.push(r.change);
          lineage.push({ table: "entity", pid, lid: r.entity.id });
          entityLofP.set(pid, r.entity.id);
          for (const a of ctx.P.attributes.filter((x) => x.entityId === pid).sort((x, y) => x.ordinal - y.ordinal)) {
            if (AUDIT_RE.test(snake(a.name))) continue;
            const ar = await createAttribute(r.entity.id, attrSpec(a), actor);
            if (!ar) continue;
            changes.push(ar.change);
            lineage.push({ table: "attribute", pid: a.id, lid: ar.attribute.id });
            attrLofP.set(a.id, ar.attribute.id);
          }
          for (const k of ctx.P.constraints.filter((x) => x.entityId === pid && x.kind !== "ie")) {
            const ids = (k.attributeIds ?? []).map((x) => attrLofP.get(x)).filter((x): x is number => !!x);
            if (k.kind !== "check" && !ids.length) continue;
            const cr = await createConstraint(r.entity.id, { name: k.name, kind: k.kind as "ak", attributeIds: ids, expression: k.expression }, actor);
            if (!cr) continue;
            changes.push(cr.change);
            lineage.push({ table: "constraint", pid: k.id, lid: cr.constraint.id });
          }
        } else if (it.kind === "attribute") {
          const p = pAttr.get(pid)!;
          const le = entityLofP.get(p.entityId);
          if (!le) throw new Error(`${it.physical!.entityName} has no matching logical entity; pull the table first`);
          const r = await createAttribute(le, attrSpec(p), actor);
          if (r) {
            changes.push(r.change);
            lineage.push({ table: "attribute", pid, lid: r.attribute.id });
            attrLofP.set(pid, r.attribute.id);
          }
        } else if (it.kind === "constraint") {
          const k = ctx.P.constraints.find((x) => x.id === pid)!;
          const le = entityLofP.get(k.entityId);
          if (!le) throw new Error(`${it.physical!.entityName} has no matching logical entity; pull the table first`);
          const ids = (k.attributeIds ?? []).map((x) => attrLofP.get(x));
          if (ids.some((x) => !x)) throw new Error(`${k.name}: some columns have no logical attribute; pull those columns first`);
          const r = await createConstraint(le, { name: k.name, kind: k.kind as "ak", attributeIds: ids as number[], expression: k.expression }, actor);
          if (r) {
            changes.push(r.change);
            lineage.push({ table: "constraint", pid, lid: r.constraint.id });
          }
        } else {
          const rel = ctx.P.relationships.find((x) => x.id === pid)!;
          const lp = entityLofP.get(rel.parentEntityId);
          const lc = entityLofP.get(rel.childEntityId);
          if (!lp || !lc) throw new Error(`relationship ${it.physical!.name || it.physical!.detail}: pull both tables first`);
          const pairs = (rel.columnPairs ?? [])
            .map((cp) => ({ parentAttributeId: attrLofP.get(cp.parentAttributeId), childAttributeId: attrLofP.get(cp.childAttributeId) }))
            .filter((cp): cp is { parentAttributeId: number; childAttributeId: number } => !!cp.parentAttributeId && !!cp.childAttributeId);
          const r = await createRelationship(
            L,
            {
              parentEntityId: lp,
              childEntityId: lc,
              identifying: rel.identifying,
              cardinality: rel.cardinality,
              parentOptional: rel.parentOptional,
              ...(pairs.length ? { columnPairs: pairs } : {}),
            },
            actor,
          );
          changes.push(r.change);
        }
        succeeded.push(it);
        continue;
      }
      // changed: copy the real (non-expected) physical values onto the logical object
      const real = it.props.filter((p) => !p.expected).map((p) => p.prop);
      const lid = it.logical!.id;
      const pid = it.physical!.id;
      if (it.kind === "entity") {
        const p = pEnt.get(pid)!;
        const r = await updateEntity(
          lid,
          {
            ...(real.includes("name") ? { name: logicalEntityName(p.name, ctx) } : {}),
            ...(real.includes("definition") ? { definition: p.definition } : {}),
          },
          actor,
        );
        if (r?.change) changes.push(r.change);
      } else if (it.kind === "attribute") {
        const s = attrSpec(pAttr.get(pid)!);
        const patch: Record<string, unknown> = {};
        for (const f of real) if (f in s) patch[f] = s[f as keyof typeof s];
        const r = await updateAttribute(lid, patch, actor);
        if (r?.change) changes.push(r.change);
      } else if (it.kind === "constraint") {
        const k = ctx.P.constraints.find((x) => x.id === pid)!;
        const ids = (k.attributeIds ?? []).map((x) => attrLofP.get(x));
        if (real.includes("columns") && ids.some((x) => !x)) throw new Error(`${k.name}: some columns have no logical attribute`);
        const r = await updateConstraint(
          lid,
          {
            ...(real.includes("name") ? { name: k.name } : {}),
            ...(real.includes("columns") ? { attributeIds: ids as number[] } : {}),
            ...(real.includes("expression") ? { expression: k.expression } : {}),
          },
          actor,
        );
        if (r?.change) changes.push(r.change);
      } else {
        const rel = ctx.P.relationships.find((x) => x.id === pid)!;
        const r = await updateRelationship(
          lid,
          {
            ...(real.includes("identifying") ? { identifying: rel.identifying } : {}),
            ...(real.includes("cardinality") ? { cardinality: rel.cardinality } : {}),
            ...(real.includes("parentOptional") ? { parentOptional: rel.parentOptional } : {}),
          },
          actor,
        );
        if (r?.change) changes.push(r.change);
      }
      succeeded.push(it);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  // lineage: physical objects now point at the logical objects they were pulled into (not logged)
  for (const x of lineage) {
    if (x.table === "entity") await db.update(entitiesTable).set({ sourceEntityId: x.lid }).where(eq(entitiesTable.id, x.pid));
    if (x.table === "attribute") await db.update(attributesTable).set({ sourceAttributeId: x.lid }).where(eq(attributesTable.id, x.pid));
    if (x.table === "constraint") await db.update(constraintsTable).set({ sourceConstraintId: x.lid }).where(eq(constraintsTable.id, x.pid));
  }
  const prevOf = (x: (typeof lineage)[number]) =>
    x.table === "entity"
      ? (pEnt.get(x.pid)?.sourceEntityId ?? null)
      : x.table === "attribute"
        ? (pAttr.get(x.pid)?.sourceAttributeId ?? null)
        : (ctx.P.constraints.find((c) => c.id === x.pid)?.sourceConstraintId ?? null);
  const keysToMark = [...succeeded.flatMap((i) => markKeysFor(ctx, i)), ...createdKeys("L", changes)];
  if (keysToMark.length || changes.length || lineage.length)
    await recordBatch(
      physicalDiagramId,
      keysToMark,
      changes,
      lineage.map((x) => ({ table: x.table, id: x.pid, prev: prevOf(x) })),
    );
  await runLint(ctx.logicalRow, null);
  return { diagramId: L, changes, errors };
}

// ---------------- update from the logical model ----------------

/** Differences that come from the logical model and are not yet in the physical model (what the out-of-sync count counts). */
export function logicalChanges(items: DiffItem[]): DiffItem[] {
  return items.filter((i) => !i.expected && !i.ignored && (i.origin === "logical" || i.origin === "both"));
}

async function setDiagramStatus(id: number, status: string, statusMessage: string | null, onlyIf?: string) {
  const where = onlyIf ? and(eq(diagramsTable.id, id), eq(diagramsTable.status, onlyIf)) : eq(diagramsTable.id, id);
  await db.update(diagramsTable).set({ status, statusMessage }).where(where);
  clearOutOfSyncCache(id);
}

/**
 * "Generate physical" for a platform that already has a physical model: push every logical change it does not have yet
 * through its target architect, in the background. The diagram is "updating" meanwhile.
 */
export async function startUpdateFromLogical(physicalDiagramId: number): Promise<{ started: boolean; message: string; changes: number }> {
  const row = await getDiagramRow(physicalDiagramId);
  if (!row) throw new CompareError("Diagram not found");
  if (row.status === "updating" || row.status === "converting") throw new UpdateBusyError("The architect is already working on this physical model.");
  if (row.status !== "ready") throw new CompareError("This physical model did not finish. Delete it and generate it again.");
  const cmp = await compareDiagrams(physicalDiagramId);
  const items = logicalChanges(cmp.items);
  if (!items.length) return { started: false, message: "This physical model already has every change from the logical model.", changes: 0 };
  const keys = items.map((i) => i.key);
  await setDiagramStatus(physicalDiagramId, "updating", `Bringing in ${keys.length} change${keys.length === 1 ? "" : "s"} from the logical model`);
  void (async () => {
    try {
      const preview = await pushPreview(physicalDiagramId, keys);
      const r = await pushApply(physicalDiagramId, { keys, operations: preview.operations.map((o) => o.op), decisions: preview.decisions, findings: preview.findings, reply: preview.reply });
      await setDiagramStatus(physicalDiagramId, "ready", r.errors.length ? `Updated from the logical model; some changes could not be applied: ${r.errors.join("; ")}` : null, "updating");
    } catch (err) {
      const { describeAiError } = await import("./ai");
      await setDiagramStatus(physicalDiagramId, "ready", `The update from the logical model failed: ${describeAiError(err)}`, "updating");
    }
  })();
  return { started: true, message: `The architect is bringing ${keys.length} logical change${keys.length === 1 ? "" : "s"} into this physical model.`, changes: keys.length };
}

export class UpdateBusyError extends Error {}
