/**
 * Cross-step consistency check, run after a job that worked in steps: the same thing designed twice under two names,
 * a source field mapped two ways, and inconsistent naming or type choices. Each problem becomes a finding (source
 * "consistency") that replaces the previous check's open findings.
 */
import { and, eq } from "drizzle-orm";
import { db, findingsTable, type AttributeRow, type EntityRow } from "@workspace/db";
import { loadDiagramGraph } from "./modelStore";
import { GraphIndex } from "./jobs/context";
import { typeClass } from "./compare";
import { layerOf } from "./medallion";

type Finding = { entityId: number | null; attributeId: number | null; ruleId: string; severity: "info" | "warning"; message: string; suggestion: string | null };

type Style = "snake" | "camel" | "pascal" | "upper" | "other";
export function nameStyle(n: string): Style {
  if (/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(n)) return "snake";
  if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(n)) return "upper";
  if (/^[a-z][a-z0-9]*([A-Z][a-z0-9]*)+$/.test(n)) return "camel";
  if (/^[A-Z][a-z0-9]+([A-Z][a-z0-9]*)*$/.test(n)) return "pascal";
  return "other";
}
const STYLE_LABEL: Record<Style, string> = { snake: "snake_case", camel: "camelCase", pascal: "PascalCase", upper: "UPPER_CASE", other: "mixed" };

/** Base type without size, so varchar(50) and varchar(100) count as one choice for "same column, different type". */
const baseType = (t: string) => t.toLowerCase().replace(/\s+/g, " ").replace(/\(.*\)/, "").trim();

/** Columns that are generic enough to differ legitimately between tables. */
const GENERIC = new Set(["id", "name", "description", "code", "status", "type", "value", "notes", "created_at", "updated_at", "key"]);

export function consistencyFindings(g: { entities: EntityRow[]; attributes: AttributeRow[]; relationships: import("@workspace/db").RelationshipRow[] }): Finding[] {
  const ix = new GraphIndex(g);
  const out: Finding[] = [];
  const name = (e: EntityRow) => (e.schemaName ? `${e.schemaName}.${e.name}` : e.name);

  // 1. designed twice under two names: two tables (same layer) built from the same logical table or the same sources
  const bySource = new Map<string, EntityRow[]>();
  for (const e of g.entities) {
    const keys: string[] = [];
    if (e.sourceEntityId) keys.push(`L${e.sourceEntityId}:${layerOf(e) ?? ""}`);
    const st = e.lineage?.sourceTableIds ?? [];
    if (st.length && e.role !== "fact") keys.push(`S${[...st].sort((a, b) => a - b).join(",")}:${e.role}`);
    for (const k of keys) {
      if (!bySource.has(k)) bySource.set(k, []);
      bySource.get(k)!.push(e);
    }
  }
  const pairSeen = new Set<string>();
  const dup = (a: EntityRow, b: EntityRow, why: string) => {
    const k = [a.id, b.id].sort().join(":");
    if (pairSeen.has(k)) return;
    pairSeen.add(k);
    out.push({ entityId: b.id, attributeId: null, ruleId: "consistency.duplicate", severity: "warning", message: `${name(b)} and ${name(a)} look like the same thing designed twice under two names (${why}).`, suggestion: `Keep one of them and point relationships at it, or say why both are needed.` });
  };
  for (const [k, list] of bySource) {
    if (list.length < 2) continue;
    const why = k.startsWith("L") ? "both are built from the same logical table" : "both are built from the same source tables";
    for (let i = 1; i < list.length; i++) dup(list[0]!, list[i]!, why);
  }
  // same column set under different names (3+ columns, ignoring audit columns)
  const sig = new Map<string, EntityRow>();
  for (const e of g.entities) {
    const cols = (ix.attrsOf.get(e.id) ?? []).map((a) => a.name.toLowerCase()).filter((n) => !/^(created|updated|modified|load|etl|dw|record)_/.test(n));
    if (cols.length < 3) continue;
    const k = `${layerOf(e) ?? ""}|${[...cols].sort().join(",")}`;
    const prev = sig.get(k);
    if (prev && prev.name.toLowerCase() !== e.name.toLowerCase()) dup(prev, e, "they have exactly the same columns");
    else sig.set(k, e);
  }

  // 2. a source field mapped two ways: the same logical attribute or source field in different types
  const mappings = new Map<string, { a: AttributeRow; e: EntityRow }[]>();
  const fkCols = ix.fk;
  for (const a of g.attributes) {
    const e = ix.byId.get(a.entityId);
    if (!e || fkCols.has(a.id)) continue;
    const keys = [...(a.sourceAttributeId ? [`L${a.sourceAttributeId}:${layerOf(e) ?? ""}`] : []), ...(a.lineage?.fieldIds?.length === 1 && !a.lineage.expression ? [`F${a.lineage.fieldIds[0]}`] : [])];
    for (const k of keys) {
      if (!mappings.has(k)) mappings.set(k, []);
      mappings.get(k)!.push({ a, e });
    }
  }
  for (const [, list] of mappings) {
    const classes = new Set(list.map((x) => typeClass(x.a.dataType).cls));
    if (list.length < 2 || classes.size < 2) continue;
    const [first, ...rest] = list;
    const other = rest.find((x) => typeClass(x.a.dataType).cls !== typeClass(first!.a.dataType).cls)!;
    out.push({
      entityId: other.e.id,
      attributeId: other.a.id,
      ruleId: "consistency.mapped-two-ways",
      severity: "warning",
      message: `The same source field is mapped two ways: ${name(first!.e)}.${first!.a.name} is ${first!.a.dataType} but ${name(other.e)}.${other.a.name} is ${other.a.dataType}.`,
      suggestion: `Use one type for this field everywhere it lands, unless the difference is intended.`,
    });
  }

  // 3a. naming style: tables or columns in a minority style
  const flagStyle = (names: { n: string; entityId: number; attributeId: number | null }[], what: string) => {
    const counts = new Map<Style, number>();
    for (const x of names) counts.set(nameStyle(x.n), (counts.get(nameStyle(x.n)) ?? 0) + 1);
    const total = names.length;
    const [major, majorCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["other", 0];
    if (total < 4 || major === "other" || majorCount / total < 0.7) return;
    const odd = names.filter((x) => { const s = nameStyle(x.n); return s !== major && !(s === "other" && /^[a-z0-9_]+$/.test(x.n) && major === "snake"); });
    if (!odd.length) return;
    for (const x of odd.slice(0, 15)) {
      out.push({ entityId: x.entityId, attributeId: x.attributeId, ruleId: "consistency.naming", severity: "info", message: `${x.n} breaks the naming style of the other ${what} (${STYLE_LABEL[major]}).`, suggestion: `Rename it in ${STYLE_LABEL[major]}.` });
    }
    if (odd.length > 15) out.push({ entityId: odd[15]!.entityId, attributeId: null, ruleId: "consistency.naming", severity: "info", message: `${odd.length - 15} more ${what} break the ${STYLE_LABEL[major]} naming style.`, suggestion: null });
  };
  flagStyle(g.entities.map((e) => ({ n: e.name, entityId: e.id, attributeId: null })), "tables");
  flagStyle(g.attributes.map((a) => ({ n: a.name, entityId: a.entityId, attributeId: a.id })), "columns");

  // 3b. the same column name with different types in different tables
  const byName = new Map<string, AttributeRow[]>();
  for (const a of g.attributes) {
    const n = a.name.toLowerCase();
    if (GENERIC.has(n)) continue;
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n)!.push(a);
  }
  let typeFindings = 0;
  for (const [n, list] of byName) {
    const types = new Map<string, AttributeRow[]>();
    for (const a of list) {
      const t = typeClass(a.dataType).cls === "other" ? baseType(a.dataType) : typeClass(a.dataType).cls;
      if (!types.has(t)) types.set(t, []);
      types.get(t)!.push(a);
    }
    if (types.size < 2) continue;
    if (++typeFindings > 30) break;
    const sorted = [...types.entries()].sort((a, b) => b[1].length - a[1].length);
    const odd = sorted[1]![1][0]!;
    out.push({
      entityId: odd.entityId,
      attributeId: odd.id,
      ruleId: "consistency.types",
      severity: "info",
      message: `Column ${n} has different types in different tables: ${sorted.map(([, as]) => `${as[0]!.dataType} (${as.length})`).join(", ")}.`,
      suggestion: `Use one type for ${n} unless the tables hold different things.`,
    });
  }
  return out;
}

/** Run the check on a diagram and replace its open consistency findings. Returns how many were raised. */
export async function checkConsistency(diagramId: number): Promise<number> {
  const g = await loadDiagramGraph(diagramId);
  const list = consistencyFindings(g);
  await db.delete(findingsTable).where(and(eq(findingsTable.diagramId, diagramId), eq(findingsTable.source, "consistency"), eq(findingsTable.status, "open")));
  if (list.length) {
    await db.insert(findingsTable).values(list.map((f) => ({ diagramId, entityId: f.entityId, attributeId: f.attributeId, severity: f.severity, source: "consistency", ruleId: f.ruleId, message: f.message, suggestion: f.suggestion, status: "open" })));
  }
  return list.length;
}
