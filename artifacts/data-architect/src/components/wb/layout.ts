import dagre from "@dagrejs/dagre";
import { constellationLayout } from "./star-layout";
import type { LayoutProcess } from "./star-layout";

export type { LayoutProcess };
/** What auto layout needs to know about a table: no columns, so it can be sent to a worker cheaply. */
export type LayoutEntity = { id: number; name: string; role: string; x?: number; y?: number };
export type LayoutRel = { parentEntityId: number; childEntityId: number };
export type LayoutSize = { w: number; h: number };
/** The layouts on offer in the Layout menu. */
export type LayoutKind = "constellation" | "grid" | "alphabetical" | "flow";
export const LAYOUT_KINDS: { kind: LayoutKind; label: string; hint: string }[] = [
  { kind: "constellation", label: "Constellation", hint: "One star per business process; shared dimensions between the stars" },
  { kind: "grid", label: "Grid", hint: "An even, compact grid in the current reading order" },
  { kind: "alphabetical", label: "Alphabetical", hint: "An even grid ordered by name" },
  { kind: "flow", label: "Left-to-right flow", hint: "Parents to the left of the tables that reference them" },
];
export type LayoutRequest = {
  kind?: LayoutKind;
  entities: LayoutEntity[];
  rels: LayoutRel[];
  sizes: [number, LayoutSize][];
  /** Business processes from the bus matrix (constellation only); facts in none are worked out from the tables. */
  processes?: LayoutProcess[];
};
export type LayoutResult = [number, { x: number; y: number }][];

const GRID_GAP_X = 48;
const GRID_GAP_Y = 40;

/**
 * Constellation: dimensional models are drawn as stars, one per business process, its facts in the middle of
 * their dimensions; tables in no process go below. Without any fact it falls back to the left-to-right flow (dagre).
 * `sizes` holds the drawn size of every table.
 */
export function autoLayout(entities: LayoutEntity[], rels: LayoutRel[], sizes: Map<number, LayoutSize>, processes?: LayoutProcess[]) {
  const size = (id: number) => sizes.get(id) ?? { w: 248, h: 60 };
  const stars = constellationLayout(entities, rels, size, processes);
  if (!stars) return flowLayout(entities, rels, size);
  const out = new Map<number, { x: number; y: number }>();
  let bottom = 0;
  for (const [id, p] of stars.pos) {
    out.set(id, { x: Math.round(p.x + 20), y: Math.round(p.y + 20) });
    bottom = Math.max(bottom, p.y + 20 + size(id).h);
  }
  if (stars.rest.length) {
    const restIds = new Set(stars.rest);
    const rest = flowLayout(entities.filter((e) => restIds.has(e.id)), rels.filter((r) => restIds.has(r.parentEntityId) && restIds.has(r.childEntityId)), size);
    for (const [id, p] of rest) out.set(id, { x: p.x, y: Math.round(p.y + bottom + 120) });
  }
  return out;
}

function flowLayout(entities: LayoutEntity[], rels: LayoutRel[], size: (id: number) => LayoutSize) {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 36, ranksep: 90, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  entities.forEach((e) => {
    const s = size(e.id);
    g.setNode(String(e.id), { width: s.w, height: s.h });
  });
  rels.forEach((r) => r.parentEntityId !== r.childEntityId && g.setEdge(String(r.parentEntityId), String(r.childEntityId)));
  dagre.layout(g);
  const out = new Map<number, { x: number; y: number }>();
  entities.forEach((e) => {
    const n = g.node(String(e.id));
    if (n) out.set(e.id, { x: Math.round(n.x - n.width / 2), y: Math.round(n.y - n.height / 2) });
  });
  return out;
}

/**
 * Tables in rows, in the given order: as many columns as keep the grid a little wider than tall, columns as wide as
 * their widest table and rows as tall as their tallest, so the grid stays even and compact.
 */
export function gridLayout(ordered: LayoutEntity[], size: (id: number) => LayoutSize) {
  const out = new Map<number, { x: number; y: number }>();
  if (!ordered.length) return out;
  const ss = ordered.map((e) => size(e.id));
  const avgW = ss.reduce((a, s) => a + s.w, 0) / ss.length + GRID_GAP_X;
  const avgH = ss.reduce((a, s) => a + s.h, 0) / ss.length + GRID_GAP_Y;
  const cols = Math.max(1, Math.min(ordered.length, Math.round(Math.sqrt((ordered.length * avgH * 1.6) / avgW))));
  const colW = Array.from({ length: cols }, (_, c) => Math.max(...ss.filter((_, i) => i % cols === c).map((s) => s.w)));
  const colX: number[] = [];
  colW.reduce((x, w, c) => ((colX[c] = x), x + w + GRID_GAP_X), 20);
  let y = 20;
  for (let r = 0; r * cols < ordered.length; r++) {
    const row = ordered.slice(r * cols, r * cols + cols);
    row.forEach((e, c) => out.set(e.id, { x: Math.round(colX[c]!), y: Math.round(y) }));
    y += Math.max(...row.map((e) => size(e.id).h)) + GRID_GAP_Y;
  }
  return out;
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Run the layout from a plain request (used by the worker and by the in-page fallback). */
export function runLayout(req: LayoutRequest): LayoutResult {
  const sizes = new Map(req.sizes);
  const size = (id: number) => sizes.get(id) ?? { w: 248, h: 60 };
  const kind = req.kind ?? "constellation";
  let out: Map<number, { x: number; y: number }>;
  if (kind === "flow") out = flowLayout(req.entities, req.rels, size);
  else if (kind === "grid") {
    // keep the current reading order: top to bottom, then left to right (rows of roughly one table height)
    const band = 120;
    const ordered = [...req.entities].sort((a, b) => Math.floor((a.y ?? 0) / band) - Math.floor((b.y ?? 0) / band) || (a.x ?? 0) - (b.x ?? 0) || a.id - b.id);
    out = gridLayout(ordered, size);
  } else if (kind === "alphabetical") out = gridLayout([...req.entities].sort((a, b) => byName.compare(a.name, b.name) || a.id - b.id), size);
  else out = autoLayout(req.entities, req.rels, sizes, req.processes);
  return [...out.entries()];
}
