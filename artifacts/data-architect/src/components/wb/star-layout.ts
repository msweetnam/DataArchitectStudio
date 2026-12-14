/**
 * Star-schema layout: each fact sits in the middle of its dimensions, the way dimensional models are drawn.
 *
 * - Facts are tables with role "fact" (or named fact_… / Fact…).
 * - Every table joined directly to a fact belongs to a star. A dimension shared by several facts (conformed) is
 *   drawn once, on the side of its first fact that faces the next one, so it sits between the stars that use it.
 * - Tables reached only through a dimension (outriggers, bridge → tag) are drawn just outside that dimension.
 * - Dimensions are spread over the four sides of the fact to keep each star close to square (compact but readable).
 * - Stars are placed in rows with their facts lined up; facts that share the most dimensions are neighbours.
 * - Anything not connected to a fact is returned as `rest` for the caller to lay out (below the stars).
 */

type Size = { w: number; h: number };
type Pos = { x: number; y: number };
type Side = "top" | "right" | "bottom" | "left";

export type StarEntity = { id: number; name: string; role: string };
export type StarRel = { parentEntityId: number; childEntityId: number };

const GAP_X = 64; // room for crow's-foot ends between a fact and a dimension
const GAP_Y = 56;
const ITEM_GAP = 28; // between neighbouring dimensions on one side
const STAR_GAP_X = 140;
const STAR_GAP_Y = 120;

export function isFact(e: StarEntity) {
  return e.role === "fact" || /^fact_|^f_/i.test(e.name) || /^Fact[A-Z]/.test(e.name);
}

/** A dimension with the tables hanging off it, laid out as one block pointing away from the fact. */
type Block = { id: number; sats: number[]; orient?: Side };

function blockSize(b: Block, placed: Side, size: (id: number) => Size): Size {
  const side = b.orient ?? placed;
  const all = [b.id, ...b.sats].map(size);
  if (side === "top" || side === "bottom") return { w: Math.max(...all.map((s) => s.w)), h: all.reduce((a, s) => a + s.h, 0) + (all.length - 1) * GAP_Y };
  return { w: all.reduce((a, s) => a + s.w, 0) + (all.length - 1) * GAP_X, h: Math.max(...all.map((s) => s.h)) };
}

/** Place a block with its own box at (x, y): the dimension nearest the fact, satellites further out. */
function placeBlock(b: Block, placed: Side, x: number, y: number, size: (id: number) => Size, out: Map<number, Pos>) {
  const box = blockSize(b, placed, size);
  const side = b.orient ?? placed;
  const ids = [b.id, ...b.sats];
  if (side === "top" || side === "bottom") {
    const order = side === "top" ? [...ids].reverse() : ids; // top: dimension at the bottom of the block
    let cy = y;
    for (const id of order) {
      const s = size(id);
      out.set(id, { x: x + (box.w - s.w) / 2, y: cy });
      cy += s.h + GAP_Y;
    }
  } else {
    const order = side === "left" ? [...ids].reverse() : ids; // left: dimension at the right of the block
    let cx = x;
    for (const id of order) {
      const s = size(id);
      out.set(id, { x: cx, y: y + (box.h - s.h) / 2 });
      cx += s.w + GAP_X;
    }
  }
}

type Star = { fact: number; sides: Record<Side, Block[]> };

function starBox(st: Star, size: (id: number) => Size) {
  const along = (side: Side) => {
    const bs = st.sides[side].map((b) => blockSize(b, side, size));
    if (!bs.length) return { w: 0, h: 0 };
    return side === "top" || side === "bottom"
      ? { w: bs.reduce((a, s) => a + s.w, 0) + (bs.length - 1) * ITEM_GAP, h: Math.max(...bs.map((s) => s.h)) }
      : { w: Math.max(...bs.map((s) => s.w)), h: bs.reduce((a, s) => a + s.h, 0) + (bs.length - 1) * ITEM_GAP };
  };
  const f = size(st.fact);
  const top = along("top"), bottom = along("bottom"), left = along("left"), right = along("right");
  const midH = Math.max(f.h, left.h, right.h);
  // widths either side of the fact's centre line, so rows above and below stay centred on the fact
  const leftHalf = Math.max(f.w / 2 + (left.w ? left.w + GAP_X : 0), top.w / 2, bottom.w / 2);
  const rightHalf = Math.max(f.w / 2 + (right.w ? right.w + GAP_X : 0), top.w / 2, bottom.w / 2);
  const w = leftHalf + rightHalf;
  const h = (top.h ? top.h + GAP_Y : 0) + midH + (bottom.h ? bottom.h + GAP_Y : 0);
  return { w, h, top, bottom, left, right, midH, leftHalf, f };
}

function placeStar(st: Star, ox: number, oy: number, size: (id: number) => Size, out: Map<number, Pos>) {
  const b = starBox(st, size);
  const midY = oy + (b.top.h ? b.top.h + GAP_Y : 0);
  const fx = ox + b.leftHalf - b.f.w / 2;
  out.set(st.fact, { x: fx, y: midY + (b.midH - b.f.h) / 2 });
  // top / bottom rows, centred on the fact
  for (const side of ["top", "bottom"] as const) {
    const row = side === "top" ? b.top : b.bottom;
    let x = fx + b.f.w / 2 - row.w / 2;
    for (const blk of st.sides[side]) {
      const s = blockSize(blk, side, size);
      placeBlock(blk, side, x, side === "top" ? midY - GAP_Y - s.h : midY + b.midH + GAP_Y, size, out);
      x += s.w + ITEM_GAP;
    }
  }
  // left / right columns, centred on the fact, hugging it
  for (const side of ["left", "right"] as const) {
    const col = side === "left" ? b.left : b.right;
    let y = midY + (b.midH - col.h) / 2;
    for (const blk of st.sides[side]) {
      const s = blockSize(blk, side, size);
      placeBlock(blk, side, side === "left" ? fx - GAP_X - s.w : fx + b.f.w + GAP_X, y, size, out);
      y += s.h + ITEM_GAP;
    }
  }
  return b;
}

export function starLayout(entities: StarEntity[], rels: StarRel[], size: (id: number) => Size, factIds?: Set<number>): { pos: Map<number, Pos>; rest: number[] } | null {
  const ids = new Set(entities.map((e) => e.id));
  const facts = entities.filter((e) => (factIds ? factIds.has(e.id) : isFact(e))).map((e) => e.id);
  if (!facts.length) return null;
  const factSet = new Set(facts);
  const adj = new Map<number, Set<number>>([...ids].map((id) => [id, new Set<number>()]));
  for (const r of rels) {
    if (r.parentEntityId === r.childEntityId || !ids.has(r.parentEntityId) || !ids.has(r.childEntityId)) continue;
    adj.get(r.parentEntityId)!.add(r.childEntityId);
    adj.get(r.childEntityId)!.add(r.parentEntityId);
  }

  // dimensions of each fact (non-fact neighbours); facts that link to each other just sit near each other
  const dimsOf = new Map(facts.map((f) => [f, [...adj.get(f)!].filter((n) => !factSet.has(n))]));
  const factsOf = new Map<number, number[]>();
  for (const [f, ds] of dimsOf) for (const d of ds) factsOf.set(d, [...(factsOf.get(d) ?? []), f]);

  const order = orderFacts(facts, dimsOf, factsOf, adj);
  const rank = new Map(order.map((f, i) => [f, i]));
  // up to four stars side by side, then rows
  const perRow = order.length <= 4 ? order.length : Math.ceil(Math.sqrt(order.length * 1.5));
  const rowOf = (r: number) => Math.floor(r / perRow);

  // satellites: tables not joined to a fact, hung off the nearest dimension (breadth first)
  const home = new Map<number, number>(); // dimension → its fact
  for (const [d, fs] of factsOf) {
    fs.sort((a, b) => rank.get(a)! - rank.get(b)!);
    // shared by two neighbours: the first one (it sits between them); by more: the middle one
    home.set(d, fs.length === 2 ? fs[0]! : fs[Math.floor((fs.length - 1) / 2)]!);
  }
  const sats = new Map<number, number[]>();
  const seen = new Set<number>([...facts, ...home.keys()]);
  let frontier = [...home.keys()].map((d) => ({ node: d, root: d }));
  while (frontier.length) {
    const next: typeof frontier = [];
    for (const { node, root } of frontier)
      for (const n of [...adj.get(node)!].sort((a, b) => a - b)) {
        if (seen.has(n)) continue;
        seen.add(n);
        sats.set(root, [...(sats.get(root) ?? []), n]);
        next.push({ node: n, root });
      }
    frontier = next;
  }

  // build each star: conformed dimensions face the next fact that shares them, the rest balance the sides
  const stars = new Map<number, Star>(order.map((f) => [f, { fact: f, sides: { top: [], right: [], bottom: [], left: [] } }]));
  const dims = [...home.keys()].sort((a, b) => (factsOf.get(b)!.length - factsOf.get(a)!.length) || a - b);
  for (const d of dims) {
    const st = stars.get(home.get(d)!)!;
    const blk: Block = { id: d, sats: sats.get(d) ?? [] };
    const fs = factsOf.get(d)!;
    if (fs.length > 1) {
      const me = rank.get(st.fact)!;
      const others = fs.map((f) => rank.get(f)!).filter((r) => r !== me);
      const sameRow = others.filter((r) => rowOf(r) === rowOf(me));
      let side: Side;
      if (sameRow.length === others.length && others.length === 1 && others[0] === me + 1) side = "right";
      else if (sameRow.length === others.length && others.length === 1 && others[0] === me - 1) side = "left";
      else if (sameRow.length === others.length) side = st.sides.top.length <= st.sides.bottom.length ? "top" : "bottom"; // over the stars between
      else side = others.some((r) => rowOf(r) > rowOf(me)) ? "bottom" : "top";
      // its own tables go along the gap, not across the lines to the other facts
      blk.orient = side === "left" || side === "right" ? "bottom" : "right";
      st.sides[side].push(blk);
      continue;
    }
    let best: Side = "left";
    let bestScore = Infinity;
    for (const side of ["left", "right", "top", "bottom"] as const) {
      st.sides[side].push(blk);
      const b = starBox(st, size);
      st.sides[side].pop();
      const score = b.w + b.h * 1.25 + Math.abs(b.w - b.h * 1.4) * 0.5; // compact, a little wider than tall
      if (score < bestScore - 0.5) { best = side; bestScore = score; }
    }
    st.sides[best].push(blk);
  }

  // place the stars row by row with the facts lined up
  const pos = new Map<number, Pos>();
  let y = 0;
  for (let r = 0; r * perRow < order.length; r++) {
    const row = order.slice(r * perRow, r * perRow + perRow).map((f) => stars.get(f)!);
    const boxes = row.map((st) => starBox(st, size));
    // offset of the fact's centre line from the top of each star; line them up
    const factLine = boxes.map((b) => (b.top.h ? b.top.h + GAP_Y : 0) + b.midH / 2);
    const above = Math.max(...factLine);
    let x = 0;
    let rowH = 0;
    row.forEach((st, i) => {
      const b = placeStar(st, x, y + above - factLine[i]!, size, pos);
      x += b.w + STAR_GAP_X;
      rowH = Math.max(rowH, above - factLine[i]! + b.h);
    });
    y += rowH + STAR_GAP_Y;
  }
  const rest = entities.map((e) => e.id).filter((id) => !pos.has(id));
  return { pos, rest };
}

/** Fact order that keeps facts sharing dimensions close: every order is tried for up to 7 facts, else greedy. */
function orderFacts(facts: number[], dimsOf: Map<number, number[]>, factsOf: Map<number, number[]>, adj: Map<number, Set<number>>): number[] {
  const bySize = [...facts].sort((a, b) => dimsOf.get(b)!.length - dimsOf.get(a)!.length || a - b);
  const groups = [...factsOf.values()].filter((fs) => fs.length > 1);
  for (const f of facts) for (const g of adj.get(f)!) if (facts.includes(g) && f < g) groups.push([f, g]);
  const cost = (order: number[]) => {
    const r = new Map(order.map((f, i) => [f, i]));
    return groups.reduce((a, fs) => {
      const rs = fs.map((f) => r.get(f)!);
      return a + (Math.max(...rs) - Math.min(...rs));
    }, 0);
  };
  if (facts.length <= 7) {
    let best = bySize;
    let bestCost = cost(bySize);
    const perm = (rest: number[], cur: number[]) => {
      if (!rest.length) {
        const c = cost(cur);
        if (c < bestCost) { best = [...cur]; bestCost = c; }
        return;
      }
      for (let i = 0; i < rest.length; i++) perm([...rest.slice(0, i), ...rest.slice(i + 1)], [...cur, rest[i]!]);
    };
    perm(bySize, []);
    return best;
  }
  const shared = (a: number, b: number) => dimsOf.get(a)!.filter((d) => dimsOf.get(b)!.includes(d)).length + (adj.get(a)!.has(b) ? 1 : 0);
  const left = [...bySize];
  const order: number[] = [left.shift()!];
  while (left.length) {
    const last = order[order.length - 1]!;
    left.sort((a, b) => shared(last, b) - shared(last, a) || dimsOf.get(b)!.length - dimsOf.get(a)!.length);
    order.push(left.shift()!);
  }
  return order;
}

/** A business process: the facts (table ids on this diagram) that record it. */
export type LayoutProcess = { name: string; factIds: number[] };

/**
 * Constellation layout: one star per business process. A process with several facts has them stacked in the middle
 * of its star; every other fact on the diagram (in no known process) is a star of its own. Built on the star layout
 * by drawing each process's facts as one block, then placing the facts inside that block.
 */
export function constellationLayout(entities: StarEntity[], rels: StarRel[], size: (id: number) => Size, processes: LayoutProcess[] = []) {
  const ids = new Set(entities.map((e) => e.id));
  const groupOf = new Map<number, number>(); // fact → its process's key (the process's first fact)
  const members = new Map<number, number[]>();
  for (const p of processes) {
    const fs = [...new Set(p.factIds)].filter((id) => ids.has(id) && !groupOf.has(id));
    if (!fs.length) continue;
    members.set(fs[0]!, fs);
    for (const f of fs) groupOf.set(f, fs[0]!);
  }
  for (const e of entities) if (isFact(e) && !groupOf.has(e.id)) { groupOf.set(e.id, e.id); members.set(e.id, [e.id]); }
  if (!members.size) return null;

  // each process's facts, stacked: the block's size stands in for the process key
  const block = new Map<number, Size>();
  for (const [key, fs] of members) {
    const ss = fs.map(size);
    block.set(key, { w: Math.max(...ss.map((s) => s.w)), h: ss.reduce((a, s) => a + s.h, 0) + (ss.length - 1) * GAP_Y });
  }
  const gsize = (id: number) => block.get(id) ?? size(id);
  const to = (id: number) => groupOf.get(id) ?? id;
  const ents = entities.filter((e) => !groupOf.has(e.id) || groupOf.get(e.id) === e.id);
  const seen = new Set<string>();
  const grels: StarRel[] = [];
  for (const r of rels) {
    const a = to(r.parentEntityId), b = to(r.childEntityId);
    if (a === b) continue;
    const k = `${a}:${b}`;
    if (seen.has(k)) continue;
    seen.add(k);
    grels.push({ parentEntityId: a, childEntityId: b });
  }
  const res = starLayout(ents, grels, gsize, new Set(members.keys()));
  if (!res) return null;
  // put each process's facts inside its block, centred, one under the other
  for (const [key, fs] of members) {
    const p = res.pos.get(key);
    if (!p) continue;
    const bw = block.get(key)!.w;
    let y = p.y;
    for (const f of fs) {
      const s = size(f);
      res.pos.set(f, { x: p.x + (bw - s.w) / 2, y });
      y += s.h + GAP_Y;
    }
  }
  return { pos: res.pos, rest: entities.map((e) => e.id).filter((id) => !res.pos.has(id)) };
}
