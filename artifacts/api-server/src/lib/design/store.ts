/**
 * The design as the user sees it: processes and grains, bus matrix, conformed dimensions, traceability of every
 * table, column and demand item, assumptions, problems and proposals. Worked out from the logical diagram and the
 * current sources each time it is read.
 */
import { desc, eq } from "drizzle-orm";
import {
  db,
  designsTable,
  designAssumptionsTable,
  designProposalsTable,
  diagramsTable,
  entitiesTable,
  attributesTable,
  type TableLineage,
  type ColumnLineage,
} from "@workspace/db";
import { loadDiagramGraph, stringOptions, updateEntity, updateAttribute } from "../modelStore";
import { loadDesignInputs, readable, linkText, Resolver, fieldLabel, designTables, designFieldsOf } from "./data";
import { computeProblems, joinProblem, joinText, syncLineageFindings, logicalDiagramOf } from "./problems";
import { DesignError } from "./errors";
import { DESIGN_STYLES, OPTION_LABELS, styleDef } from "./styles";
import { normalizeZone, zonesOf } from "./zones";
import { styleIssues } from "../lintStyles";

type Inputs = Awaited<ReturnType<typeof loadDesignInputs>>;

function fieldRef(inp: Inputs, fid: number) {
  const f = inp.idx.fields.get(fid);
  const t = f ? inp.idx.tables.get(f.sourceTableId) : undefined;
  const e = inp.idx.effective(fid);
  return { fieldId: fid, label: fieldLabel(inp.idx, fid), fileName: t?.file.fileName ?? "", active: e.ok };
}

export async function getDesign(modelId: number) {
  const d = await logicalDiagramOf(modelId);
  const [row] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
  const inp = await loadDesignInputs(modelId);
  const g = d ? await loadDiagramGraph(d.id) : null;
  const entities = g?.entities ?? [];
  const attributes = g?.attributes ?? [];
  const problems = computeProblems(inp.idx, inp.links, entities, attributes);
  const assumptions = await db.select().from(designAssumptionsTable).where(eq(designAssumptionsTable.modelId, modelId)).orderBy(designAssumptionsTable.id);
  const proposals = await db.select().from(designProposalsTable).where(eq(designProposalsTable.modelId, modelId)).orderBy(desc(designProposalsTable.id));
  const itemById = new Map(inp.items.map((i) => [i.id, i]));
  const itemRef = (id: number) => ({ itemId: id, kind: itemById.get(id)?.kind ?? "", name: itemById.get(id)?.name ?? `item #${id}`, active: itemById.has(id) });
  const entName = new Map(entities.map((e) => [e.id, e.name]));
  const activeAssumptions = assumptions.filter((a) => a.status === "active");

  const styleOf = styleDef(row?.style);
  const tables = entities.map((e) => {
    const o = stringOptions(e.options);
    const l = e.lineage;
    const cols = attributes.filter((a) => a.entityId === e.id).sort((a, b) => a.ordinal - b.ordinal || a.id - b.id);
    return {
      entityId: e.id,
      name: e.name,
      role: e.role,
      definition: e.definition,
      grain: o.grain ?? null,
      history: o.history ?? null,
      process: o.process ?? null,
      subjectArea: o.subjectArea ?? null,
      zone: normalizeZone(row?.style, o.zone),
      format: o.format?.trim() || null,
      partitionBy: o.partitionBy?.trim() || null,
      mergeKeys: o.mergeKeys?.trim() || null,
      schemaOnRead: o.schemaOnRead?.trim() || null,
      consumers: o.consumers?.trim() || null,
      styleOptions: styleOf.optionFields.map(([, key]) => ({ key, label: OPTION_LABELS[key] ?? key, value: o[key]?.trim() ?? "" })).filter((x) => x.value),
      designed: !!l,
      sources: (l?.sourceTableIds ?? []).map((tid) => {
        const t = inp.idx.tables.get(tid);
        return { tableId: tid, name: t?.name ?? `table #${tid}`, fileName: t?.file.fileName ?? "", active: !!t?.active };
      }),
      joins: (l?.joins ?? []).map((j, i) => ({
        index: i,
        text: joinText(inp.idx, j),
        kind: j.kind,
        linkId: j.linkId,
        note: j.note,
        leftFieldIds: j.leftFieldIds,
        rightFieldIds: j.rightFieldIds,
        problem: joinProblem(inp.idx, inp.links, j),
      })),
      filters: (l?.filters ?? []).map((f, i) => ({ index: i, expression: readable(inp.idx, f.expression), problem: problems.find((p) => p.entityId === e.id && p.part === "filter" && p.index === i)?.message ?? null })),
      notes: readable(inp.idx, l?.notes ?? ""),
      serves: (l?.demandItemIds ?? []).map(itemRef),
      columns: cols.map((a) => ({
        attributeId: a.id,
        name: a.name,
        dataType: a.dataType,
        isPrimaryKey: a.isPrimaryKey,
        sources: (a.lineage?.fieldIds ?? []).map((fid) => fieldRef(inp, fid)),
        expression: readable(inp.idx, a.lineage?.expression ?? ""),
        serves: (a.lineage?.demandItemIds ?? []).map(itemRef),
        problem: problems.find((p) => p.attributeId === a.id)?.message ?? null,
        assumptionIds: activeAssumptions.filter((x) => x.affects.attributeIds.includes(a.id)).map((x) => x.id),
      })),
      assumptionIds: activeAssumptions.filter((x) => x.affects.entityIds.includes(e.id)).map((x) => x.id),
      problems: problems.filter((p) => p.entityId === e.id).map((p) => p.message),
    };
  });

  const style = styleDef(row?.style);
  const star = style.id === "star";
  // bus matrix (Star schema only): each fact (business process) against the dimensions it references
  const facts = star ? entities.filter((e) => e.role === "fact") : [];
  const dimIds = new Set(entities.filter((e) => e.role === "dimension").map((e) => e.id));
  const processes = row?.processes ?? [];
  const busRows = facts.map((f) => {
    const o = stringOptions(f.options);
    const proc = processes.find((p) => p.factTable.toLowerCase() === f.name.toLowerCase());
    const dims = [...new Set((g?.relationships ?? []).filter((r) => r.childEntityId === f.id && dimIds.has(r.parentEntityId)).map((r) => r.parentEntityId))];
    return { factEntityId: f.id, fact: f.name, process: o.process ?? proc?.name ?? f.name, grain: o.grain ?? proc?.grain ?? "", dimensionEntityIds: dims };
  });
  const usage = new Map<number, number>();
  for (const r of busRows) for (const id of r.dimensionEntityIds) usage.set(id, (usage.get(id) ?? 0) + 1);
  const dimensions = entities
    .filter((e) => star && e.role === "dimension")
    .map((e) => ({ entityId: e.id, name: e.name, factCount: usage.get(e.id) ?? 0, conformed: (usage.get(e.id) ?? 0) >= 2 }))
    .sort((a, b) => b.factCount - a.factCount || a.name.localeCompare(b.name));

  // demand coverage: each item is served by part of the target, or listed as left out
  const coverage = inp.items.map((i) => {
    const servedBy = [
      ...entities.filter((e) => e.lineage?.demandItemIds.includes(i.id)).map((e) => ({ entityId: e.id, attributeId: null as number | null, label: e.name })),
      ...attributes.filter((a) => a.lineage?.demandItemIds.includes(i.id)).map((a) => ({ entityId: a.entityId, attributeId: a.id, label: `${entName.get(a.entityId)}.${a.name}` })),
    ];
    const left = activeAssumptions.find((a) => a.kind === "left_out" && a.affects.demandItemIds.includes(i.id));
    return { itemId: i.id, kind: i.kind, name: i.name, status: servedBy.length ? "served" : left ? "left_out" : "gap", servedBy, assumptionId: left?.id ?? null, reason: left?.reason ?? null };
  });

  // OLTP: entities grouped by subject area, and the normalization checks of the style
  const areas = new Map<string, number[]>();
  if (style.id === "oltp") {
    for (const e of entities) {
      const a = stringOptions(e.options).subjectArea?.trim() || "Unassigned";
      areas.set(a, [...(areas.get(a) ?? []), e.id]);
    }
  }
  const subjectAreas = [...areas.entries()]
    .map(([name, ids]) => ({ name, entityIds: ids }))
    .sort((a, b) => (a.name === "Unassigned" ? 1 : b.name === "Unassigned" ? -1 : a.name.localeCompare(b.name)));
  // Lakehouse and Data lake: tables by zone (raw → curated, or raw → cleaned → serving), in flow order
  const zoneDefs = zonesOf(style.id);
  const zones = zoneDefs.length
    ? [
        ...zoneDefs.map((z) => ({ id: z.id, label: z.label, definition: z.definition, entityIds: tables.filter((t) => t.zone === z.id).map((t) => t.entityId) })),
        { id: "none", label: "No zone stated", definition: "Tables that do not say which zone they belong to.", entityIds: tables.filter((t) => !t.zone).map((t) => t.entityId) },
      ].filter((z) => z.id !== "none" || z.entityIds.length)
    : [];
  const styleChecks = g && row?.designedAt ? styleIssues(g, style.id) : [];

  const sourceTables = designTables(inp.idx).map((t) => ({ tableId: t.id, name: t.name, fileName: t.file.fileName, fields: designFieldsOf(inp.idx, t.id).map((f) => ({ fieldId: f.id, name: f.name })) }));

  const knownF = new Set(row?.knownFieldIds ?? []);
  const knownI = new Set(row?.knownItemIds ?? []);
  const pending = row?.designedAt
    ? { fields: [...inp.idx.fields.values()].filter((f) => f.active && !knownF.has(f.id)).length, items: inp.items.filter((i) => !knownI.has(i.id)).length }
    : { fields: 0, items: 0 };

  return {
    modelId,
    pending,
    diagramId: d?.id ?? null,
    status: row?.status ?? "idle",
    statusMessage: row?.statusMessage ?? null,
    summary: row?.summary ?? "",
    designedAt: row?.designedAt?.toISOString() ?? null,
    style: style.id,
    styleLabel: style.label,
    styles: DESIGN_STYLES.map((x) => ({ id: x.id, label: x.label, description: x.description, architectId: x.architectId })),
    subjectAreas,
    zones,
    styleChecks: styleChecks.map((i) => ({ entityId: i.entityId, attributeId: i.attributeId, severity: i.severity, ruleId: i.ruleId, message: i.message, suggestion: i.suggestion })),
    processes: processes.map((p) => ({ ...p, factEntityId: entities.find((e) => e.name.toLowerCase() === p.factTable.toLowerCase())?.id ?? null })),
    tables,
    busMatrix: { rows: busRows, dimensions },
    assumptions: assumptions.map((a) => ({
      id: a.id,
      kind: a.kind,
      title: a.title,
      reason: a.reason,
      status: a.status,
      instead: a.instead,
      replacesId: a.replacesId,
      tables: a.affects.entityIds.filter((id) => entName.has(id)).map((id) => ({ entityId: id, name: entName.get(id)! })),
      columns: a.affects.attributeIds.map((id) => attributes.find((x) => x.id === id)).filter((x) => !!x).map((x) => ({ attributeId: x!.id, name: `${entName.get(x!.entityId)}.${x!.name}` })),
      items: a.affects.demandItemIds.map(itemRef),
      sources: a.affects.sourceTableIds.map((tid) => ({ tableId: tid, name: inp.idx.tables.get(tid)?.name ?? `table #${tid}` })),
      createdAt: a.createdAt.toISOString(),
    })),
    coverage,
    problems: problems.map((p) => ({ ...p, entityName: entName.get(p.entityId) ?? "" })),
    proposals: proposals.map((p) => {
      const tableIds = new Set([...p.entityIds, ...p.attributeIds.map((id) => attributes.find((a) => a.id === id)?.entityId ?? -1)]);
      return {
        id: p.id,
        title: p.title,
        reason: p.reason,
        status: p.status,
        result: p.result,
        changeCount: p.changeIds.length || p.operations.length,
        createdAt: p.createdAt.toISOString(),
        tables: [...tableIds].filter((id) => entName.has(id)).map((id) => entName.get(id)!),
        swap: p.swap
          ? {
              direction: p.swap.direction,
              demandTableName: p.swap.demandTableName,
              realTableName: p.swap.realTableName,
              fileName: p.swap.fileName,
              fields: p.swap.fields.map((f) => ({ demandName: f.demandName, realName: f.realName, guessedType: f.guessedType, realType: f.realType })),
              stillFromDemand: p.swap.stillFromDemand,
              notUsed: p.swap.notUsed.map((f) => f.name),
              retyped: p.swap.retyped.map((r) => ({ column: r.column, from: r.from, to: r.to, real: r.real ?? r.to, widened: r.widened ?? null, rows: r.rows ?? null })),
              typeChoice: p.swap.typeChoice ?? "real",
              targets: p.swap.targets,
              reversal: p.swap.reversal ?? null,
            }
          : null,
      };
    }),
    sourceTables,
    links: inp.links
      .filter((l) => inp.idx.tables.get(l.childTableId)?.active && inp.idx.tables.get(l.parentTableId)?.active)
      .map((l) => ({ id: l.id, text: readable(inp.idx, linkText(inp.idx, l)), status: l.status })),
  };
}
export type DesignView = Awaited<ReturnType<typeof getDesign>>;

async function entityInModel(entityId: number) {
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, entityId));
  if (!e) throw new DesignError(404, "Table not found");
  const [d] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, e.diagramId));
  if (d?.kind !== "logical") throw new DesignError(400, "Sources are kept on the logical model's tables");
  return { e, modelId: d.modelId };
}

const ownField = (inp: Inputs, ids: number[]) => {
  for (const id of ids) if (!inp.idx.fields.has(id)) throw new DesignError(400, `Field ${id} is not a source field of this model`);
};

/** The user edits how a target table is built: sources, joins, filters, notes, demand served. Logged and undoable. */
export async function setTableLineage(
  entityId: number,
  input: { sourceTableIds: number[]; joins: { leftFieldIds: number[]; rightFieldIds: number[]; kind?: string; linkId?: number | null; note?: string }[]; filters: { expression: string }[]; notes?: string; demandItemIds: number[] },
) {
  const { e, modelId } = await entityInModel(entityId);
  const inp = await loadDesignInputs(modelId);
  const res = new Resolver(inp);
  for (const t of input.sourceTableIds) if (!inp.idx.tables.has(t)) throw new DesignError(400, `Table ${t} is not a source table of this model`);
  const joins = input.joins.map((j) => {
    ownField(inp, [...j.leftFieldIds, ...j.rightFieldIds]);
    if (!j.leftFieldIds.length || j.leftFieldIds.length !== j.rightFieldIds.length) throw new DesignError(400, "A join needs the same number of fields on each side");
    const named = j.linkId && inp.links.some((l) => l.id === j.linkId) ? j.linkId : null;
    return { leftFieldIds: j.leftFieldIds, rightFieldIds: j.rightFieldIds, kind: j.kind ?? "inner", linkId: res.linkFor(j.leftFieldIds, j.rightFieldIds, named), note: j.note ?? "" };
  });
  const tables = new Set(input.sourceTableIds);
  for (const j of joins) for (const f of [...j.leftFieldIds, ...j.rightFieldIds]) tables.add(inp.idx.fields.get(f)!.sourceTableId);
  const lineage: TableLineage = {
    sourceTableIds: [...tables],
    joins,
    filters: input.filters.filter((f) => f.expression.trim()).map((f) => ({ expression: f.expression, fieldIds: res.fieldsIn(f.expression) })),
    notes: input.notes ?? e.lineage?.notes ?? "",
    demandItemIds: input.demandItemIds,
  };
  await updateEntity(entityId, { lineage }, "user");
  await syncLineageFindings(modelId);
  return modelId;
}

export async function setColumnLineage(attributeId: number, input: { fieldIds: number[]; expression?: string; demandItemIds?: number[] }) {
  const [a] = await db.select().from(attributesTable).where(eq(attributesTable.id, attributeId));
  if (!a) throw new DesignError(404, "Column not found");
  const { modelId } = await entityInModel(a.entityId);
  const inp = await loadDesignInputs(modelId);
  ownField(inp, input.fieldIds);
  const lineage: ColumnLineage = { fieldIds: input.fieldIds, expression: input.expression ?? a.lineage?.expression ?? "", demandItemIds: input.demandItemIds ?? a.lineage?.demandItemIds ?? [] };
  await updateAttribute(attributeId, { lineage }, "user");
  await syncLineageFindings(modelId);
  return modelId;
}

/** Trace any column back to its source fields: a physical column goes through the logical column it came from. */
export async function traceAttribute(attributeId: number) {
  const [a] = await db.select().from(attributesTable).where(eq(attributesTable.id, attributeId));
  if (!a) throw new DesignError(404, "Column not found");
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, a.entityId));
  const [d] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, e!.diagramId));
  let logical = d!.kind === "logical" ? a : null;
  let logicalEntity = d!.kind === "logical" ? e! : null;
  if (!logical && a.sourceAttributeId) {
    [logical] = await db.select().from(attributesTable).where(eq(attributesTable.id, a.sourceAttributeId));
    if (logical) [logicalEntity] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, logical.entityId));
  }
  const base = { attributeId, logical: logical && logicalEntity ? { attributeId: logical.id, entityId: logicalEntity.id, name: `${logicalEntity.name}.${logical.name}` } : null };
  if (!logical?.lineage) return { ...base, fields: [], expression: "", note: logical ? "The logical column has no source fields recorded" : "This column has no logical column it came from" };
  const inp = await loadDesignInputs(d!.modelId);
  return { ...base, fields: logical.lineage.fieldIds.map((fid) => fieldRef(inp, fid)), expression: readable(inp.idx, logical.lineage.expression), note: "" };
}

export async function modelOfAssumption(id: number) {
  const [a] = await db.select({ modelId: designAssumptionsTable.modelId }).from(designAssumptionsTable).where(eq(designAssumptionsTable.id, id));
  return a?.modelId ?? null;
}

