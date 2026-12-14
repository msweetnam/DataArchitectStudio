import dagre from "@dagrejs/dagre";
import { starLayout } from "./star-layout";

/** What auto layout needs to know about a table: no columns, so it can be sent to a worker cheaply. */
export type LayoutEntity = { id: number; name: string; role: string };
export type LayoutRel = { parentEntityId: number; childEntityId: number };
export type LayoutSize = { w: number; h: number };
export type LayoutRequest = { entities: LayoutEntity[]; rels: LayoutRel[]; sizes: [number, LayoutSize][] };
export type LayoutResult = [number, { x: number; y: number }][];

/**
 * Auto layout. Dimensional models (any fact table among the tables shown) are drawn as stars, each fact in the
 * middle of its dimensions; other tables go below them. Everything else uses a left-to-right flow (dagre).
 * `sizes` holds the drawn size of every table.
 */
export function autoLayout(entities: LayoutEntity[], rels: LayoutRel[], sizes: Map<number, LayoutSize>) {
  const size = (id: number) => sizes.get(id) ?? { w: 248, h: 60 };
  const stars = starLayout(entities, rels, size);
  // only when the stars hold most of the tables (an "all layers" medallion view is mostly bronze/silver)
  if (stars && stars.pos.size >= entities.length / 2) {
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
  return flowLayout(entities, rels, size);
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

/** Run the layout from a plain request (used by the worker and by the in-page fallback). */
export function runLayout(req: LayoutRequest): LayoutResult {
  return [...autoLayout(req.entities, req.rels, new Map(req.sizes)).entries()];
}
