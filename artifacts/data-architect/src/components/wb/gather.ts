/** Which relationship lines the diagram draws. */
export type RelMode = "all" | "visible" | "selected" | "none";

export const REL_MODES: { mode: RelMode; label: string; hint: string }[] = [
  { mode: "all", label: "All relationships", hint: "Every line on this canvas" },
  { mode: "visible", label: "Relationships of visible tables", hint: "Lines between tables that are in view" },
  { mode: "selected", label: "Relationships of selected tables", hint: "Only lines touching the selection; related tables gather around it" },
  { mode: "none", label: "Hide all", hint: "No lines" },
];

/** The chosen mode per diagram, kept while the app is open. */
const modeByDiagram = new Map<number, RelMode>();
export function savedRelMode(diagramId: number): RelMode {
  return modeByDiagram.get(diagramId) ?? "all";
}
export function rememberRelMode(diagramId: number, mode: RelMode) {
  modeByDiagram.set(diagramId, mode);
}

export type Rect = { x: number; y: number; w: number; h: number };
export type Pt = { x: number; y: number };

const GAP = 40;
const PAD = 18;
/** A related table whose edge is already this close to the selection stays where it is. */
const NEAR = 160;

function overlaps(a: Rect, b: Rect, pad = PAD) {
  return a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
}
function distance(a: Rect, b: Rect) {
  const dx = Math.max(0, b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(0, b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.hypot(dx, dy);
}

/**
 * Temporary arrangement for "selected only": tables related to the selection move next to it, without overlapping
 * any other table. `rects` holds every table on the canvas at its normal position. Returns new top-left positions
 * for the tables that move (related tables already close by stay put).
 */
export function gatherRelated(selected: Set<number>, related: Set<number>, rects: Map<number, Rect>): Map<number, Pt> {
  const out = new Map<number, Pt>();
  const sel = [...selected].map((id) => rects.get(id)).filter((r): r is Rect => !!r);
  if (!sel.length) return out;
  const bx = Math.min(...sel.map((r) => r.x)), by = Math.min(...sel.map((r) => r.y));
  const box: Rect = { x: bx, y: by, w: Math.max(...sel.map((r) => r.x + r.w)) - bx, h: Math.max(...sel.map((r) => r.y + r.h)) - by };
  const c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };

  const moving = [...related].filter((id) => !selected.has(id) && rects.has(id) && distance(rects.get(id)!, box) > NEAR);
  if (!moving.length) return out;
  const movingSet = new Set(moving);
  // everything that is not moving stays where it is and must not be covered
  const occupied: Rect[] = [];
  for (const [id, r] of rects) if (!movingSet.has(id)) occupied.push(r);

  const angleOf = (r: Rect) => Math.atan2(r.y + r.h / 2 - c.y, r.x + r.w / 2 - c.x);
  // place in angular order so tables keep their rough direction from the selection
  moving.sort((a, b) => angleOf(rects.get(a)!) - angleOf(rects.get(b)!));
  const STEPS = 32;
  for (const id of moving) {
    const r = rects.get(id)!;
    const a0 = angleOf(r);
    const angles = [a0];
    for (let j = 1; j <= STEPS / 2; j++) angles.push(a0 + (j * Math.PI * 2) / STEPS, a0 - (j * Math.PI * 2) / STEPS);
    let placed: Rect | null = null;
    for (let ring = 0; ring < 40 && !placed; ring++) {
      const m = GAP + ring * 110;
      // the table's centre goes on a rectangle around the selection, far enough out that the table clears it
      const hw = box.w / 2 + m + r.w / 2, hh = box.h / 2 + m + r.h / 2;
      for (const a of angles) {
        const dx = Math.cos(a), dy = Math.sin(a);
        const s = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
        const cand = { x: Math.round(c.x + dx * s - r.w / 2), y: Math.round(c.y + dy * s - r.h / 2), w: r.w, h: r.h };
        if (!occupied.some((o) => overlaps(cand, o))) { placed = cand; break; }
      }
    }
    // no free spot: it stays where it is, and others must not land on it
    if (!placed) { occupied.push(r); continue; }
    occupied.push(placed);
    out.set(id, { x: placed.x, y: placed.y });
  }
  return out;
}
