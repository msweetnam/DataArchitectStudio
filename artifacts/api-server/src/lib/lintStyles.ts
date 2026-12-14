/**
 * Review rules that depend on a logical model's design style. Star schema checks (facts state their grain) run only
 * for Star schema designs; normalization checks run only for OLTP designs. Each style's checks are also the
 * "normalization issues" / star checks shown on the Design page.
 */
import type { Graph } from "./generators";

export type StyleIssue = {
  entityId: number | null;
  attributeId: number | null;
  severity: "info" | "warning" | "critical";
  ruleId: string;
  message: string;
  suggestion: string | null;
};

const AUDIT = /^(created|updated|modified|changed|deleted|inserted)_(at|by|on|date|time|ts)$/i;
const STAR_ROLES = new Set(["fact", "dimension", "bridge"]);

/** Star schema: every fact states its grain. */
export function starIssues(g: Graph): StyleIssue[] {
  const issues: StyleIssue[] = [];
  for (const e of g.entities) {
    if (e.role !== "fact") continue;
    const o = (e.options ?? {}) as Record<string, unknown>;
    if (!String(o.grain ?? "").trim())
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "star-fact-no-grain",
        message: `Fact ${e.name} does not state its grain.`,
        suggestion: "State what one row means (one row per ...) in the table's grain option, or ask the architect to.",
      });
  }
  return issues;
}

/** OLTP (3NF): star roles, repeating groups, entities without a natural key, copied parent attributes, audit columns. */
export function oltpIssues(g: Graph): StyleIssue[] {
  const issues: StyleIssue[] = [];
  const constraints = g.constraints ?? [];
  const colsOf = (id: number) => g.attributes.filter((a) => a.entityId === id);
  const ents = new Map(g.entities.map((e) => [e.id, e]));
  for (const e of g.entities) {
    const cols = colsOf(e.id);
    if (STAR_ROLES.has(e.role ?? ""))
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "oltp-star-role",
        message: `${e.name} is a ${e.role}, which a normalized (OLTP) model does not use.`,
        suggestion: "Make it an entity, a reference table or an associative entity, or redesign the model as a star schema.",
      });
    // repeating groups: phone1, phone2 / address_line_1, address_line_2
    const stems = new Map<string, typeof cols>();
    for (const a of cols) {
      const m = /^(.*?)[_]?(\d+)$/.exec(a.name);
      if (!m || !m[1]) continue;
      const k = m[1].toLowerCase();
      stems.set(k, [...(stems.get(k) ?? []), a]);
    }
    for (const [stem, list] of stems) {
      if (list.length < 3 || /address_line|line/.test(stem)) continue;
      issues.push({
        entityId: e.id, attributeId: list[0]!.id, severity: "warning", ruleId: "oltp-repeating-group",
        message: `${e.name} repeats ${stem} in ${list.map((a) => a.name).join(", ")} (a repeating group).`,
        suggestion: `Move ${stem} into a child entity with one row per value and a foreign key to ${e.name}.`,
      });
    }
    if (e.role === "entity" || e.role === "associative") {
      const pk = cols.filter((a) => a.isPrimaryKey);
      const hasAk = cols.some((a) => a.isUnique && !a.isPrimaryKey) || constraints.some((c) => c.entityId === e.id && c.kind === "ak");
      if (pk.length === 1 && !hasAk)
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "oltp-no-natural-key",
          message: `${e.name} has only its key ${pk[0]!.name}; nothing stops the same ${e.name.replace(/_/g, " ")} being stored twice.`,
          suggestion: e.role === "associative" ? "Add a unique key over the foreign keys it associates." : "Add its natural (business) key as a unique key.",
        });
    }
    if (e.role === "entity" && cols.length && !cols.some((a) => AUDIT.test(a.name)))
      issues.push({
        entityId: e.id, attributeId: null, severity: "info", ruleId: "oltp-no-audit-columns",
        message: `${e.name} has no auditing columns.`,
        suggestion: "Add created_at and updated_at (and created_by / updated_by where users are known).",
      });
  }
  // a child carrying a copy of a parent's non-key attribute (a transitive dependency)
  for (const r of g.relationships) {
    const parent = ents.get(r.parentEntityId);
    const child = ents.get(r.childEntityId);
    if (!parent || !child || parent.id === child.id) continue;
    const fkIds = new Set((r.columnPairs ?? []).map((p) => p.childAttributeId));
    const pcols = colsOf(parent.id).filter((a) => !a.isPrimaryKey && !AUDIT.test(a.name));
    const names = new Map<string, string>();
    for (const a of pcols) {
      names.set(a.name.toLowerCase(), a.name);
      if (!a.name.toLowerCase().startsWith(`${parent.name.toLowerCase()}_`)) names.set(`${parent.name}_${a.name}`.toLowerCase(), a.name);
    }
    for (const a of colsOf(child.id)) {
      if (a.isPrimaryKey || fkIds.has(a.id) || AUDIT.test(a.name)) continue;
      const hit = names.get(a.name.toLowerCase());
      if (!hit || /^(name|code|description|status|type)$/i.test(a.name)) continue;
      issues.push({
        entityId: child.id, attributeId: a.id, severity: "warning", ruleId: "oltp-copied-attribute",
        message: `${child.name}.${a.name} copies ${parent.name}.${hit}, which depends on ${parent.name}'s key, not on ${child.name}'s.`,
        suggestion: `Remove it and read it through the relationship to ${parent.name}, or record why it is kept (e.g. the value at the time of the transaction).`,
      });
    }
  }
  return issues;
}

/** The checks of a design style. */
export function styleIssues(g: Graph, style: string | null | undefined): StyleIssue[] {
  if (style === "oltp") return oltpIssues(g);
  if (style === "star") return starIssues(g);
  return [];
}
