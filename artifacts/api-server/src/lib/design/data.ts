/**
 * What the architect designs from: every active source table, field and link, and every demand item, with short
 * handles (T12, T12.email, F345, L7, D4) the AI uses to say where a target table or column comes from.
 * All names and text here come from user files. They are passed as data only and quoted, never as instructions.
 */
import { eq } from "drizzle-orm";
import { db, sourceLinksTable, type SourceLinkRow, type TableLineage, type ColumnLineage } from "@workspace/db";
import { loadSourceIndex, type SourceIndex, type IdxField } from "../demand/sourceIndex";
import { getDemand, type DemandView } from "../demand/store";

export type DesignInputs = Awaited<ReturnType<typeof loadDesignInputs>>;
export type DemandItemView = DemandView["items"][number];

export async function loadDesignInputs(modelId: number) {
  const idx = await loadSourceIndex(db, modelId);
  const links = await db.select().from(sourceLinksTable).where(eq(sourceLinksTable.modelId, modelId));
  const demand = await getDemand(modelId);
  const items = demand.items.filter((i) => !i.removed);
  return { modelId, idx, links, items, demand };
}

/** One-line, quoted, length-capped rendering of file text, so it reads as data and cannot break the prompt layout. */
export function q(s: string | null | undefined, max = 120): string {
  const t = String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return JSON.stringify(t.length > max ? `${t.slice(0, max)}…` : t);
}

/**
 * Fields the architect designs from. A field built from demand that a real file now holds is left out: the real
 * field stands for it (and a table built from demand that a real file fully took over is left out too).
 */
export const designFieldsOf = (idx: SourceIndex, tableId: number) => {
  const t = idx.tables.get(tableId);
  const fs = idx.fieldsOf(tableId).filter((f) => f.active);
  return t?.fromDemand && t.replacedByTableId ? fs.filter((f) => { const e = idx.effective(f.id); return !(e.ok && e.movedFrom); }) : fs;
};
export const designTables = (idx: SourceIndex) =>
  [...idx.tables.values()]
    .filter((t) => t.active && (!t.fromDemand || !t.replacedByTableId || designFieldsOf(idx, t.id).length > 0))
    .sort((a, b) => a.sourceFileId - b.sourceFileId || a.ordinal - b.ordinal || a.id - b.id);
const activeTables = designTables;
const activeFieldsOf = designFieldsOf;

import { fieldLabel } from "./problems";
export { fieldLabel };

/** The data block the architect reads: sources, links and demand, with handles. */
export function dataBlock(inp: DesignInputs, only?: { tables?: Set<number>; items?: Set<number> }): string {
  const { idx } = inp;
  const out: string[] = ["SOURCES (table handle T<id>, name, file; then its fields as F<id> name type [PK]; refer to a field as F<id> or T<id>.name)"];
  const all = activeTables(idx);
  const shown = only?.tables ? all.filter((t) => only.tables!.has(t.id)) : all;
  if (shown.length < all.length) out[0] += `. Only the ${shown.length} source tables this step needs are shown, of ${all.length}.`;
  for (const t of shown) {
    const keys = t.keys.map((k) => `${k.kind}(${k.fields.join(",")})`).join(" ");
    out.push(
      `T${t.id} ${q(t.schemaName ? `${t.schemaName}.${t.name}` : t.name)} file=${q(t.file.fileName)}${t.fromDemand ? " BUILT-FROM-DEMAND(no real file yet)" : ""}${t.rowCount != null ? ` rows=${t.rowCount}` : ""}${keys ? ` keys=${q(keys)}` : ""}${t.definition ? ` note=${q(t.definition, 80)}` : ""}`,
    );
    const fs = activeFieldsOf(idx, t.id).map((f) => `F${f.id} ${q(f.name, 60)} ${f.logicalType}${f.isKey ? " PK" : ""}`);
    out.push(`  fields: ${fs.join(", ")}`);
  }
  const live = inp.links.filter(
    (l) =>
      l.status !== "rejected" &&
      idx.tables.get(l.childTableId)?.active &&
      idx.tables.get(l.parentTableId)?.active &&
      (!only?.tables || only.tables.has(l.childTableId) || only.tables.has(l.parentTableId)),
  );
  out.push("", "LINKS (handle: child fields -> parent fields, status)");
  for (const l of live) out.push(`L${l.id} ${linkText(idx, l)} ${l.status}${l.origin === "declared" ? " declared" : ""}`);
  if (!live.length) out.push("(none)");
  out.push("", "DEMAND ITEMS (handle kind name: source fields; files asking)");
  const items = only?.items ? inp.items.filter((i) => only.items!.has(i.id)) : inp.items;
  for (const i of items) {
    const fields = i.bindings.filter((b) => !b.problem).map((b) => `T${b.tableId}.${b.fieldName}`).join(", ");
    const calc = i.calculation ? ` calc=${q(i.calculation, 160)}` : "";
    out.push(`D${i.id} ${i.kind} ${q(i.name, 80)}${i.aggregation ? ` agg=${i.aggregation}` : ""}${i.level ? ` level=${i.level}` : ""}${calc}: ${fields || "(no source field)"}; files=${i.fileCount}${i.important ? " IMPORTANT" : ""}`);
  }
  if (!items.length) out.push("(none)");
  return out.join("\n");
}

export function linkText(idx: SourceIndex, l: SourceLinkRow): string {
  // a link found in demand between fields a real file now holds reads as a link between the real fields
  const side = (tid: number, ids: number[]) =>
    ids
      .map((id) => {
        const e = idx.effective(id);
        if (e.ok && e.movedFrom) return `T${e.table.id}.${e.field.name}`;
        return `T${tid}.${idx.fields.get(id)?.name ?? `#${id}`}`;
      })
      .join("+");
  return `${side(l.childTableId, l.childFieldIds)} -> ${side(l.parentTableId, l.parentFieldIds)}`;
}

// ---------------- handles -> ids ----------------

export type AiTableLineage = {
  from?: string[];
  joins?: { left?: string[]; right?: string[]; kind?: string; link?: string | null; note?: string }[];
  filters?: (string | { expression?: string })[];
  notes?: string;
  serves?: string[];
};
export type AiColumnLineage = { from?: string[]; expression?: string; serves?: string[] };

export class Resolver {
  readonly errors: string[] = [];
  constructor(readonly inp: DesignInputs) {}

  table(h: string | null | undefined): number | null {
    const m = /^\s*T(\d+)\s*$/i.exec(String(h ?? ""));
    if (m) {
      const id = Number(m[1]);
      if (this.inp.idx.tables.has(id)) return id;
    }
    // tolerate a plain table name
    const name = String(h ?? "").trim().toLowerCase();
    const t = activeTables(this.inp.idx).find((x) => x.name.toLowerCase() === name || `${x.schemaName ?? ""}.${x.name}`.toLowerCase() === name);
    if (t) return t.id;
    if (h) this.errors.push(`unknown source table ${h}`);
    return null;
  }

  field(h: string | null | undefined): number | null {
    const s = String(h ?? "").trim();
    let m = /^F(\d+)$/i.exec(s);
    if (m && this.inp.idx.fields.has(Number(m[1]))) return Number(m[1]);
    m = /^T(\d+)\.(.+)$/i.exec(s);
    if (m) {
      const tid = Number(m[1]);
      const name = m[2]!.replace(/^["`[]|["`\]]$/g, "").toLowerCase();
      const f = this.inp.idx.fieldsOf(tid).find((x) => x.name.toLowerCase() === name);
      if (f) return f.id;
    }
    if (s) this.errors.push(`unknown source field ${s}`);
    return null;
  }

  item(h: string | null | undefined): number | null {
    const m = /^\s*D(\d+)\s*$/i.exec(String(h ?? ""));
    const id = m ? Number(m[1]) : NaN;
    if (this.inp.items.some((i) => i.id === id)) return id;
    if (h) this.errors.push(`unknown demand item ${h}`);
    return null;
  }

  link(h: string | null | undefined): number | null {
    const m = /^\s*L(\d+)\s*$/i.exec(String(h ?? ""));
    const id = m ? Number(m[1]) : NaN;
    return this.inp.links.some((l) => l.id === id) ? id : null;
  }

  /** Field handles written inside an expression (T12.amount or F45). */
  fieldsIn(expr: string): number[] {
    const ids = new Set<number>();
    for (const m of expr.matchAll(/\b(T\d+\.[A-Za-z_][\w$]*|F\d+)\b/g)) {
      const id = this.field(m[1]);
      if (id) ids.add(id);
    }
    return [...ids];
  }

  /** The link a join rests on: the one named, or the one joining the same fields (either way round). */
  linkFor(left: number[], right: number[], named: number | null): number | null {
    if (named) return named;
    const same = (link: SourceLinkRow, a: number[], b: number[]) =>
      a.length === link.childFieldIds.length && b.length === link.parentFieldIds.length && a.length === b.length &&
      a.every((id, i) => link.parentFieldIds[link.childFieldIds.indexOf(id)] === b[i]);
    const matches = this.inp.links.filter(x => same(x, left, right) || same(x, right, left));
    const l = matches.find(x => x.status === "confirmed") ?? matches[0];
    return l?.id ?? null;
  }

  tableLineage(spec: AiTableLineage | null | undefined): TableLineage {
    const s = spec ?? {};
    const ids = (hs: string[] | undefined, f: (h: string) => number | null) => [...new Set((hs ?? []).map(f).filter((x): x is number => x != null))];
    const joins = (s.joins ?? []).map((j) => {
      const left = ids(j.left, (h) => this.field(h));
      const right = ids(j.right, (h) => this.field(h));
      return { leftFieldIds: left, rightFieldIds: right, kind: String(j.kind ?? "inner").toLowerCase(), linkId: this.linkFor(left, right, this.link(j.link)), note: String(j.note ?? "") };
    }).filter((j) => j.leftFieldIds.length && j.rightFieldIds.length);
    const filters = (s.filters ?? []).map((f) => {
      const expression = typeof f === "string" ? f : String(f?.expression ?? "");
      return { expression, fieldIds: this.fieldsIn(expression) };
    }).filter((f) => f.expression.trim());
    const tables = new Set(ids(s.from, (h) => this.table(h)));
    // a table a join uses is a source too
    for (const j of joins) for (const fid of [...j.leftFieldIds, ...j.rightFieldIds]) tables.add(this.inp.idx.fields.get(fid)!.sourceTableId);
    return { sourceTableIds: [...tables], joins, filters, notes: String(s.notes ?? ""), demandItemIds: ids(s.serves, (h) => this.item(h)) };
  }

  columnLineage(spec: AiColumnLineage | null | undefined): ColumnLineage {
    const s = spec ?? {};
    const expression = String(s.expression ?? "");
    const fieldIds = new Set((s.from ?? []).map((h) => this.field(h)).filter((x): x is number => x != null));
    for (const id of this.fieldsIn(expression)) fieldIds.add(id);
    return { fieldIds: [...fieldIds], expression, demandItemIds: [...new Set((s.serves ?? []).map((h) => this.item(h)).filter((x): x is number => x != null))] };
  }
}

// ---------------- ids -> text ----------------

/** Expression text with handles turned into table.field names for people to read. */
export function readable(idx: SourceIndex, expr: string): string {
  return expr.replace(/\b(T(\d+)\.([A-Za-z_][\w$]*)|F(\d+))\b/g, (all, _h, tid, fname, fid) => {
    if (fid) return idx.fields.has(Number(fid)) ? fieldLabel(idx, Number(fid)) : all;
    const t = idx.tables.get(Number(tid));
    return t ? `${t.name}.${fname}` : all;
  });
}

/** Table lineage in handle form, for prompts. */
export function lineageForPrompt(l: TableLineage | null): string {
  if (!l) return "(no sources)";
  const parts = [`from ${l.sourceTableIds.map((id) => `T${id}`).join(", ") || "-"}`];
  for (const j of l.joins) parts.push(`${j.kind} join ${j.leftFieldIds.map((x) => `F${x}`).join("+")} = ${j.rightFieldIds.map((x) => `F${x}`).join("+")}${j.linkId ? ` (L${j.linkId})` : ""}`);
  for (const f of l.filters) parts.push(`filter ${f.expression}`);
  if (l.demandItemIds.length) parts.push(`serves ${l.demandItemIds.map((x) => `D${x}`).join(", ")}`);
  return parts.join("; ");
}

export function columnLineageForPrompt(l: ColumnLineage | null): string {
  if (!l) return "(no sources)";
  return [l.fieldIds.length ? `from ${l.fieldIds.map((x) => `F${x}`).join(", ")}` : "", l.expression ? `= ${l.expression}` : "", l.demandItemIds.length ? `serves ${l.demandItemIds.map((x) => `D${x}`).join(", ")}` : ""].filter(Boolean).join(" ");
}

export function fieldHandleList(idx: SourceIndex, ids: Iterable<number>): string {
  return [...ids].map((id) => `F${id}=${q(fieldLabel(idx, id), 80)}`).join(", ");
}

export type { IdxField };
