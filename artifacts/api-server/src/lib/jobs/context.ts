/**
 * What every architect request carries so it works at any model size: a compact summary of the whole model that fits
 * the request budget, full detail for the part in hand, a lookup the architect can call for detail on other tables,
 * and every recorded decision and active design assumption as a stable digest.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  db,
  decisionsTable,
  designAssumptionsTable,
  diagramsTable,
  type AttributeRow,
  type ConstraintRow,
  type EntityRow,
  type RelationshipRow,
} from "@workspace/db";
import { askJson, estimateTokens, IncompleteReplyError, type AiUsage } from "../ai";
import { listSubmodels } from "../modelStore";

export type Graph = { entities: EntityRow[]; attributes: AttributeRow[]; relationships: RelationshipRow[]; constraints?: ConstraintRow[] };

/** Fast lookups over a graph (by entity id, by lower-case name). */
export class GraphIndex {
  readonly attrsOf = new Map<number, AttributeRow[]>();
  readonly byName = new Map<string, EntityRow>();
  readonly byId: Map<number, EntityRow>;
  readonly relsOf = new Map<number, RelationshipRow[]>();
  readonly fk = new Set<number>();
  constructor(readonly g: Graph) {
    this.byId = new Map(g.entities.map((e) => [e.id, e]));
    for (const a of g.attributes) {
      if (!this.attrsOf.has(a.entityId)) this.attrsOf.set(a.entityId, []);
      this.attrsOf.get(a.entityId)!.push(a);
    }
    for (const list of this.attrsOf.values()) list.sort((x, y) => x.ordinal - y.ordinal || x.id - y.id);
    for (const e of g.entities) {
      this.byName.set(e.name.toLowerCase(), e);
      if (e.schemaName) this.byName.set(`${e.schemaName}.${e.name}`.toLowerCase(), e);
    }
    for (const r of g.relationships) {
      for (const id of [r.parentEntityId, r.childEntityId]) {
        if (!this.relsOf.has(id)) this.relsOf.set(id, []);
        this.relsOf.get(id)!.push(r);
      }
      for (const p of r.columnPairs ?? []) this.fk.add(p.childAttributeId);
    }
  }
  find(ref: string): EntityRow | null {
    const r = ref.trim().replace(/^["`[]|["`\]]$/g, "").toLowerCase();
    return this.byName.get(r) ?? this.byName.get(r.split(".").pop() ?? "") ?? null;
  }
  /** The subgraph made of these entities, with relationships that touch them. */
  sub(ids: Iterable<number>): Graph {
    const set = new Set(ids);
    const entities = this.g.entities.filter((e) => set.has(e.id));
    const attributes = entities.flatMap((e) => this.attrsOf.get(e.id) ?? []);
    const relationships = this.g.relationships.filter((r) => set.has(r.childEntityId) || set.has(r.parentEntityId));
    // the other end of a relationship is described too (its key columns), so column pairs read correctly
    const ends = new Set(relationships.flatMap((r) => [r.parentEntityId, r.childEntityId]).filter((id) => !set.has(id)));
    const endEntities = this.g.entities.filter((e) => ends.has(e.id));
    const endAttrs = endEntities.flatMap((e) => (this.attrsOf.get(e.id) ?? []).filter((a) => a.isPrimaryKey || relationships.some((r) => (r.columnPairs ?? []).some((p) => p.parentAttributeId === a.id || p.childAttributeId === a.id))));
    return {
      entities: [...entities, ...endEntities],
      attributes: [...attributes, ...endAttrs],
      relationships,
      constraints: (this.g.constraints ?? []).filter((c) => set.has(c.entityId)),
    };
  }
}

const qn = (e: EntityRow) => (e.schemaName ? `${e.schemaName}.${e.name}` : e.name);

/**
 * One line per table, as detailed as the budget allows: role, keys, what it points at and its area; then less; at the
 * last level names only. The architect uses the lookup for anything it needs in full.
 */
export async function modelSummary(diagramId: number, g: Graph, budgetTokens: number, ix = new GraphIndex(g)): Promise<string> {
  const subs = await listSubmodels(diagramId);
  const areaOf = new Map<number, string>();
  for (const s of subs) for (const m of s.members) if (!areaOf.has(m.entityId)) areaOf.set(m.entityId, s.name);
  const level = (n: number) =>
    g.entities.map((e) => {
      if (n === 3) return qn(e);
      const attrs = ix.attrsOf.get(e.id) ?? [];
      const pk = attrs.filter((a) => a.isPrimaryKey).map((a) => a.name);
      const parents = [...new Set((ix.relsOf.get(e.id) ?? []).filter((r) => r.childEntityId === e.id).map((r) => ix.byId.get(r.parentEntityId)?.name).filter(Boolean))];
      const area = areaOf.get(e.id);
      if (n === 2) return `${qn(e)} [${e.role}] ${attrs.length} cols${area ? ` area=${area}` : ""}`;
      return `${qn(e)} [${e.role}] ${attrs.length} cols${pk.length ? ` pk(${pk.join(",")})` : ""}${parents.length ? ` -> ${parents.join(",")}` : ""}${area ? ` area=${area}` : ""}`;
    });
  for (const n of [1, 2]) {
    const lines = level(n);
    const text = lines.join("\n");
    if (estimateTokens(text) <= budgetTokens) return `ALL ${g.entities.length} TABLES (summary; ask for detail with a lookup):\n${text}`;
  }
  const names = level(3).join(", ");
  if (estimateTokens(names) <= budgetTokens) return `ALL ${g.entities.length} TABLES (names only; ask for detail with a lookup):\n${names}`;
  const keep = Math.max(1, Math.floor((budgetTokens * 3.5) / 20));
  return `ALL ${g.entities.length} TABLES (too many to list; the first ${keep} by name follow; use a lookup with "search" to find others):\n${level(3).slice(0, keep).join(", ")}`;
}

export const LOOKUP_SPEC = `LOOKUP: you see the whole model only as a summary, with full detail for the part in hand. Never guess about a table you have not seen in detail. If you need detail on other tables, reply with ONLY {"lookup":{"tables":["exact table names"],"search":"optional column name or keyword"}} and the app sends their full detail (and tables whose names, columns or definitions match the search); then do the original request. Ask at most a few times.`;

/** Answer a lookup: full detail of the named tables and of tables whose name, columns or definitions match the search. */
export function answerLookup(ix: GraphIndex, describe: (g: Graph) => string, req: { tables?: unknown; search?: unknown }, budgetTokens: number): string {
  const ids = new Set<number>();
  const missing: string[] = [];
  for (const n of Array.isArray(req.tables) ? req.tables : []) {
    const e = typeof n === "string" ? ix.find(n) : null;
    if (e) ids.add(e.id);
    else if (typeof n === "string") missing.push(n);
  }
  const term = typeof req.search === "string" ? req.search.trim().toLowerCase() : "";
  if (term) {
    const words = term.split(/[\s,]+/).filter((w) => w.length >= 2);
    for (const e of ix.g.entities) {
      if (ids.size >= 40) break;
      const hay = [e.name, e.definition, ...(ix.attrsOf.get(e.id) ?? []).flatMap((a) => [a.name, a.definition])].join(" ").toLowerCase();
      if (words.length && words.every((w) => hay.includes(w))) ids.add(e.id);
    }
  }
  const parts: string[] = [];
  let used = 0;
  let cut = 0;
  for (const id of ids) {
    const text = describe({ ...ix.sub([id]), relationships: (ix.relsOf.get(id) ?? []).filter((r) => ix.byId.has(r.parentEntityId) && ix.byId.has(r.childEntityId)) });
    const t = estimateTokens(text);
    if (used + t > budgetTokens && parts.length) {
      cut++;
      continue;
    }
    used += t;
    parts.push(text);
  }
  return [
    parts.join("\n") || "(no tables matched)",
    missing.length ? `Not in the model: ${missing.join(", ")}` : "",
    cut ? `${cut} more matching table(s) did not fit; ask for them by name.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Ask for JSON, answering lookups the architect asks for (up to a few rounds). A cut-off or unreadable reply throws
 * IncompleteReplyError, so nothing partial is kept.
 */
export async function askWithLookup<T>(opts: {
  system: string;
  prompt: string;
  maxOutputTokens: number;
  abortSignal?: AbortSignal;
  lookup?: (req: { tables?: unknown; search?: unknown }) => string;
  rounds?: number;
  onProgress?: (soFar: string) => void;
}): Promise<{ value: T; usage: AiUsage; lookups: number }> {
  let prompt = opts.prompt;
  const usage: AiUsage = { inputTokens: 0, outputTokens: 0 };
  const add = (u: AiUsage) => {
    usage.inputTokens = (usage.inputTokens ?? 0) + (u.inputTokens ?? 0);
    usage.outputTokens = (usage.outputTokens ?? 0) + (u.outputTokens ?? 0);
  };
  const rounds = opts.rounds ?? 3;
  for (let i = 0; ; i++) {
    const { value, reply } = await askJson<T & { lookup?: { tables?: unknown; search?: unknown } }>({ system: opts.system, prompt, maxOutputTokens: opts.maxOutputTokens, abortSignal: opts.abortSignal, onProgress: opts.onProgress });
    add(reply.usage);
    const lk = (value as { lookup?: { tables?: unknown; search?: unknown } }).lookup;
    const keys = Object.keys(value as object);
    if (lk && opts.lookup && keys.length === 1) {
      if (i > rounds) throw new IncompleteReplyError("unparseable", reply);
      if (i === rounds) {
        prompt += `\n\nYou have used every lookup. Do the original request now with what you have; list anything you could not check as a finding.`;
        continue;
      }
      prompt += `\n\nLOOKUP RESULT (${JSON.stringify(lk).slice(0, 300)}):\n${opts.lookup(lk)}\n\nNow do the original request (or look up more if you must).`;
      continue;
    }
    return { value: value as T, usage, lookups: i };
  }
}

// ---------------- decisions ----------------

/** The diagrams whose decisions a job on this diagram should see: itself, and the logical model it was made from. */
async function decisionDiagrams(diagramId: number): Promise<{ ids: number[]; modelId: number | null }> {
  const [d] = await db.select().from(diagramsTable).where(eq(diagramsTable.id, diagramId));
  if (!d) return { ids: [diagramId], modelId: null };
  return { ids: d.sourceDiagramId ? [diagramId, d.sourceDiagramId] : [diagramId], modelId: d.modelId };
}

/**
 * Every recorded decision (with rationale) and every active design assumption, as a digest that fits the budget.
 * Older ones are never dropped: when space runs short the rationales are shortened instead, then titles only, grouped
 * by object. The order is stable (oldest first) so the same decisions give the same text.
 */
export async function decisionDigest(diagramId: number, budgetTokens: number): Promise<string> {
  const { ids, modelId } = await decisionDiagrams(diagramId);
  const rows = await db.select().from(decisionsTable).where(inArray(decisionsTable.diagramId, ids)).orderBy(asc(decisionsTable.id));
  const assumptions = modelId
    ? await db.select().from(designAssumptionsTable).where(and(eq(designAssumptionsTable.modelId, modelId), eq(designAssumptionsTable.status, "active"))).orderBy(asc(designAssumptionsTable.id))
    : [];
  if (!rows.length && !assumptions.length) return "";
  const tag = (diagram: number) => (diagram === diagramId ? "" : " (logical)");
  const firstSentence = (s: string, n: number) => {
    const t = s.replace(/\s+/g, " ").trim();
    const m = t.match(/^.*?[.!?](\s|$)/);
    const x = m ? m[0].trim() : t;
    return x.length > n ? `${x.slice(0, n - 1)}…` : x;
  };
  const render = (level: number) => {
    const out: string[] = [];
    if (rows.length) {
      out.push(`DECISIONS RECORDED ON THIS MODEL (${rows.length}, all of them; follow them unless the user now says otherwise):`);
      if (level <= 1) {
        for (const r of rows) out.push(`- ${r.objectName}${tag(r.diagramId)}: ${r.title} — ${level === 0 ? r.rationale.replace(/\s+/g, " ").trim() : firstSentence(r.rationale, 140)}`);
      } else {
        const by = new Map<string, string[]>();
        for (const r of rows) {
          const k = `${r.objectName}${tag(r.diagramId)}`;
          if (!by.has(k)) by.set(k, []);
          by.get(k)!.push(level === 2 ? r.title : firstSentence(r.title, 60));
        }
        for (const [k, v] of by) out.push(`- ${k}: ${v.join("; ")}`);
      }
    }
    if (assumptions.length) {
      out.push(`ACTIVE DESIGN ASSUMPTIONS (${assumptions.length}):`);
      for (const a of assumptions) out.push(`- [${a.kind}] ${level <= 1 ? a.title : firstSentence(a.title, 80)}${level === 0 && a.reason ? ` — ${a.reason.replace(/\s+/g, " ").trim()}` : level === 1 && a.reason ? ` — ${firstSentence(a.reason, 120)}` : ""}`);
    }
    return out.join("\n");
  };
  let text = "";
  for (const level of [0, 1, 2, 3]) {
    text = render(level);
    if (estimateTokens(text) <= budgetTokens) return text;
  }
  return text;
}
