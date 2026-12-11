/**
 * Problems carry through: a target table, join, filter or column whose source was removed, whose field is gone, or
 * whose link the user rejected is marked with the reason. Worked out from the current sources every time, so a fixed
 * join, a restored source or an undo clears the mark with no extra bookkeeping. The marks are kept in the logical
 * diagram's findings (source "lineage") so the diagram's findings overlay shows them.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db, diagramsTable, entitiesTable, attributesTable, findingsTable, sourceLinksTable, type EntityRow, type AttributeRow, type SourceLinkRow, type TableLineage } from "@workspace/db";
import { loadSourceIndex, type SourceIndex } from "../demand/sourceIndex";

export function fieldLabel(idx: SourceIndex, fieldId: number): string {
  const f = idx.fields.get(fieldId);
  const t = f && idx.tables.get(f.sourceTableId);
  return f && t ? `${t.name}.${f.name}` : `field #${fieldId}`;
}

export type LineageProblem = {
  entityId: number;
  attributeId: number | null;
  /** source | join | filter | column */
  part: "source" | "join" | "filter" | "column";
  /** Index of the join or filter in the table's lineage. */
  index: number | null;
  severity: "warning" | "critical";
  message: string;
};

export async function logicalDiagramOf(modelId: number) {
  const [d] = await db.select().from(diagramsTable).where(and(eq(diagramsTable.modelId, modelId), eq(diagramsTable.kind, "logical")));
  return d ?? null;
}

function fieldProblem(idx: SourceIndex, fieldId: number): string | null {
  const e = idx.effective(fieldId);
  return e.ok ? null : e.problem;
}

export function joinProblem(idx: SourceIndex, links: SourceLinkRow[], j: TableLineage["joins"][number]): string | null {
  for (const fid of [...j.leftFieldIds, ...j.rightFieldIds]) {
    const p = fieldProblem(idx, fid);
    if (p) return p;
  }
  if (j.linkId) {
    const l = links.find((x) => x.id === j.linkId);
    if (!l) return "The link it relied on was deleted";
    if (l.status === "rejected") return `It relies on the link ${linkLabel(idx, l)}, which you rejected`;
  }
  return null;
}

function linkLabel(idx: SourceIndex, l: SourceLinkRow) {
  return `${l.childFieldIds.map((f) => fieldLabel(idx, f)).join("+")} → ${l.parentFieldIds.map((f) => fieldLabel(idx, f)).join("+")}`;
}

export function joinText(idx: SourceIndex, j: TableLineage["joins"][number]) {
  return `${j.leftFieldIds.map((f) => fieldLabel(idx, f)).join(" + ")} = ${j.rightFieldIds.map((f) => fieldLabel(idx, f)).join(" + ")}`;
}

export function computeProblems(idx: SourceIndex, links: SourceLinkRow[], entities: EntityRow[], attributes: AttributeRow[]): LineageProblem[] {
  const out: LineageProblem[] = [];
  for (const e of entities) {
    const l = e.lineage;
    if (!l) continue;
    for (const tid of l.sourceTableIds) {
      const t = idx.tables.get(tid);
      if (!t) out.push({ entityId: e.id, attributeId: null, part: "source", index: null, severity: "critical", message: `${e.name} is built from a source table that was deleted` });
      else if (!t.active) out.push({ entityId: e.id, attributeId: null, part: "source", index: null, severity: "critical", message: `${e.name} is built from ${t.name}, but ${t.file.removedAt ? `${t.file.fileName} was removed` : "it is no longer in the model"}` });
    }
    l.joins.forEach((j, i) => {
      const p = joinProblem(idx, links, j);
      if (p) out.push({ entityId: e.id, attributeId: null, part: "join", index: i, severity: "critical", message: `Join ${joinText(idx, j)} in ${e.name}: ${p}` });
    });
    l.filters.forEach((f, i) => {
      const p = f.fieldIds.map((fid) => fieldProblem(idx, fid)).find(Boolean);
      if (p) out.push({ entityId: e.id, attributeId: null, part: "filter", index: i, severity: "warning", message: `Filter ${f.expression} in ${e.name}: ${p}` });
    });
  }
  const ents = new Map(entities.map((e) => [e.id, e]));
  for (const a of attributes) {
    const l = a.lineage;
    if (!l) continue;
    const p = l.fieldIds.map((fid) => fieldProblem(idx, fid)).find(Boolean);
    if (p) out.push({ entityId: a.entityId, attributeId: a.id, part: "column", index: null, severity: "warning", message: `${ents.get(a.entityId)?.name ?? "?"}.${a.name}: ${p}` });
  }
  return out;
}

export async function lineageProblems(modelId: number) {
  const d = await logicalDiagramOf(modelId);
  if (!d) return { diagramId: null, problems: [] as LineageProblem[] };
  const entities = await db.select().from(entitiesTable).where(eq(entitiesTable.diagramId, d.id));
  const attributes = entities.length ? await db.select().from(attributesTable).where(inArray(attributesTable.entityId, entities.map((e) => e.id))) : [];
  if (!entities.some((e) => e.lineage) && !attributes.some((a) => a.lineage)) return { diagramId: d.id, problems: [] };
  const idx = await loadSourceIndex(db, modelId);
  const links = await db.select().from(sourceLinksTable).where(eq(sourceLinksTable.modelId, modelId));
  return { diagramId: d.id, problems: computeProblems(idx, links, entities, attributes) };
}

const ruleOf = (p: LineageProblem) => `lineage:${p.part}:${p.entityId}:${p.attributeId ?? ""}:${p.index ?? ""}`;

/** Bring the logical diagram's lineage findings in line with the current problems. A dismissed mark stays dismissed while the problem is the same. */
export async function syncLineageFindings(modelId: number): Promise<LineageProblem[]> {
  const { diagramId, problems } = await lineageProblems(modelId);
  if (!diagramId) return problems;
  const existing = await db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, diagramId), eq(findingsTable.source, "lineage")));
  const want = new Map(problems.map((p) => [`${ruleOf(p)}|${p.message}`, p]));
  const keep = new Set<string>();
  const drop: number[] = [];
  for (const f of existing) {
    const k = `${f.ruleId}|${f.message}`;
    if (want.has(k) && !keep.has(k)) keep.add(k);
    else drop.push(f.id);
  }
  if (drop.length) await db.delete(findingsTable).where(inArray(findingsTable.id, drop));
  const add = [...want.entries()].filter(([k]) => !keep.has(k)).map(([, p]) => ({
    diagramId,
    entityId: p.entityId,
    attributeId: p.attributeId,
    severity: p.severity,
    source: "lineage",
    ruleId: ruleOf(p),
    message: p.message,
    suggestion: p.part === "join" ? "Open the table's sources and change the join to fields that are still there, or restore what was removed." : "Point it at another source field, or restore what was removed.",
    status: "open",
  }));
  if (add.length) await db.insert(findingsTable).values(add);
  return problems;
}

/** Target tables that rely on a source file: shown before the file is removed. */
export async function targetDependents(modelId: number, sourceFileId: number) {
  const d = await logicalDiagramOf(modelId);
  if (!d) return [];
  const entities = (await db.select().from(entitiesTable).where(eq(entitiesTable.diagramId, d.id))).filter((e) => e.lineage);
  if (!entities.length) return [];
  const idx = await loadSourceIndex(db, modelId);
  const attributes = await db.select().from(attributesTable).where(inArray(attributesTable.entityId, entities.map((e) => e.id)));
  const inFile = (fid: number) => idx.tables.get(idx.fields.get(fid)?.sourceTableId ?? -1)?.sourceFileId === sourceFileId;
  const out: { kind: string; name: string; problem: string }[] = [];
  for (const e of entities) {
    const l = e.lineage!;
    const reasons: string[] = [];
    const joins = l.joins.filter((j) => [...j.leftFieldIds, ...j.rightFieldIds].some(inFile));
    if (joins.length) reasons.push(`joins on ${joins.map((j) => joinText(idx, j)).join("; ")}`);
    const tables = l.sourceTableIds.map((t) => idx.tables.get(t)).filter((t) => t?.sourceFileId === sourceFileId);
    if (tables.length) reasons.push(`is built from ${tables.map((t) => t!.name).join(", ")}`);
    const cols = attributes.filter((a) => a.entityId === e.id && a.lineage?.fieldIds.some(inFile));
    if (cols.length && !tables.length) reasons.push(`${cols.length} column${cols.length === 1 ? "" : "s"} come from it`);
    if (reasons.length) out.push({ kind: `target ${e.role === "entity" ? "table" : e.role}`, name: e.name, problem: `${e.name} ${reasons.join("; ")}` });
  }
  return out;
}
