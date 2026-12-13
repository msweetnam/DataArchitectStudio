import { memo } from "react";
import { Handle, Position, useInternalNode } from "@xyflow/react";
import type { Node, NodeProps, Edge, EdgeProps, InternalNode } from "@xyflow/react";
import { starLayout } from "./star-layout";
import dagre from "@dagrejs/dagre";
import { AlertTriangle, Plus } from "lucide-react";
import type { Entity, Relationship, Attribute, Finding } from "@workspace/api-client-react";
import { useWb, ROLE_COLOR } from "./ctx";
import { keyMarkers } from "./keys";
import { ManualMarker } from "./manual-marks";
import { EntityDriftMarker, AttrDriftMarker } from "./drift";

export type EntityNodeT = Node<{ entity: Entity }, "entity">;
export type RelEdgeT = Edge<{ rel: Relationship }, "rel">;

export const NODE_W = 248;

function worst(fs: Finding[] | undefined) {
  if (!fs?.length) return null;
  return fs.some((f) => f.severity === "critical") ? "critical" : fs.some((f) => f.severity === "warning") ? "warning" : "info";
}
const SEV = { critical: "hsl(352 70% 44%)", warning: "hsl(38 85% 45%)", info: "hsl(190 60% 32%)" } as const;

function AttrRow({ a, entityId, keys }: { a: Attribute; entityId: number; keys: string[] }) {
  const { selection, select, findingsByAttr, manual } = useWb();
  const mm = manual.byAttr.get(a.id);
  const sel = selection?.type === "attribute" && selection.id === a.id;
  const w = worst(findingsByAttr.get(a.id));
  const marks: { t: string; c: string }[] = [
    ...(a.isPrimaryKey ? [{ t: "PK", c: "text-primary" }] : []),
    ...(a.isForeignKey ? [{ t: "FK", c: "text-[hsl(var(--teal))]" }] : []),
    ...keys.map((k) => ({ t: k, c: "text-muted-foreground" })),
    ...(!a.isPrimaryKey && !a.isForeignKey && !keys.length && a.isUnique ? [{ t: "UQ", c: "text-muted-foreground" }] : []),
  ];
  const hasRule = !!a.checkExpression || a.allowedValues.length > 0;
  return (
    <div
      onClick={(e) => { e.stopPropagation(); select({ type: "attribute", id: a.id, entityId }); }}
      data-testid={`node-attr-${a.id}`}
      title={findingsByAttr.get(a.id)?.map((f) => f.message).join("\n")}
      className={`grid grid-cols-[26px_1fr_auto_22px] items-center gap-1 px-1.5 h-[19px] text-[11.5px] cursor-default ${sel ? "bg-primary/12 shadow-[inset_2px_0_0_hsl(var(--vermilion))]" : "hover:bg-secondary/70"}`}
      style={w ? { boxShadow: `inset 0 -1.5px 0 ${SEV[w]}` } : undefined}
    >
      <span className="font-mono text-[8px] font-semibold leading-none flex flex-col" title={marks.map((m) => m.t).join(", ")} data-testid={`marks-attr-${a.id}`}>
        {marks.slice(0, 2).map((m) => <span key={m.t} className={m.c}>{m.t}{marks.length > 2 && m === marks[1] ? "+" : ""}</span>)}
      </span>
      <span className={`truncate ${a.isPrimaryKey ? "font-semibold" : ""}`}>
        {a.name}
        {hasRule && <span className="ml-1 font-mono text-[8px] text-[hsl(var(--teal))]" title={[a.checkExpression && `CHECK ${a.checkExpression}`, a.allowedValues.length && `IN (${a.allowedValues.join(", ")})`].filter(Boolean).join("\n")}>ck</span>}
        {w && <AlertTriangle className="inline w-2.5 h-2.5 ml-1 -mt-0.5" style={{ color: SEV[w] }} />}
        {mm && <span className="ml-1 inline-flex align-middle -mt-0.5"><ManualMarker mark={mm} entityId={entityId} attributeId={a.id} label={a.name} /></span>}
        <AttrDriftMarker attributeId={a.id} />
      </span>
      <span className="font-mono text-[10px] text-muted-foreground truncate max-w-[96px]">{a.dataType}</span>
      <span className={`font-mono text-[8.5px] text-right ${a.nullable ? "text-muted-foreground/60" : "text-foreground font-semibold"}`}>{a.nullable ? "N" : "NN"}</span>
    </div>
  );
}

export const EntityNode = memo(function EntityNode({ data }: NodeProps<EntityNodeT>) {
  const e = data.entity;
  const { findingsByEntity, ops, select, isPhysical, manual } = useWb();
  const mm = manual.byEntity.get(e.id);
  const attrs = [...e.attributes].sort((a, b) => a.ordinal - b.ordinal);
  const pk = attrs.filter((a) => a.isPrimaryKey);
  const rest = attrs.filter((a) => !a.isPrimaryKey);
  const fs = findingsByEntity.get(e.id);
  const w = worst(fs);
  const role = ROLE_COLOR[e.role] ?? ROLE_COLOR.entity;
  const km = keyMarkers(e);
  const row = (a: Attribute) => <AttrRow key={a.id} a={a} entityId={e.id} keys={km.get(a.id) ?? []} />;
  return (
    <div className="er-entity bg-card border border-foreground/70 rounded-[3px] shadow-[0_1px_0_hsl(var(--foreground)/0.08),0_6px_16px_-10px_hsl(var(--foreground)/0.35)] group" style={{ width: NODE_W }} data-testid={`node-entity-${e.id}`}>
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !min-w-0 !bg-transparent !border-0" style={{ top: 12 }} />
      <div className="flex items-center gap-1.5 h-6 px-1.5 border-b border-foreground/70" style={{ background: `hsl(${role} / 0.09)`, boxShadow: `inset 3px 0 0 hsl(${role})` }}>
        <span className="font-cond font-semibold text-[12.5px] truncate pl-1">
          {e.schemaName && <span className="text-muted-foreground font-normal">{e.schemaName}.</span>}
          {e.name}
        </span>
        {e.role !== "entity" && <span className="font-mono text-[8.5px] uppercase tracking-wider px-1 rounded-[2px]" style={{ color: `hsl(${role})`, border: `1px solid hsl(${role} / 0.5)` }}>{e.role}</span>}
        <span className="ml-auto flex items-center gap-1">
          {mm && <ManualMarker mark={mm} entityId={e.id} label={e.name} />}
          <EntityDriftMarker entityId={e.id} />
          {w && <span className="flex items-center gap-0.5 font-mono text-[9px] font-semibold" style={{ color: SEV[w] }} title={fs?.map((f) => f.message).join("\n")}><AlertTriangle className="w-3 h-3" />{fs?.length}</span>}
          <button
            className="opacity-0 group-hover:opacity-100 nodrag text-muted-foreground hover:text-primary"
            title="Add attribute"
            data-testid={`button-node-add-attr-${e.id}`}
            onClick={(ev) => {
              ev.stopPropagation();
              ops.createAttribute(e.id, { name: `new_column_${attrs.length + 1}`, dataType: isPhysical ? "varchar(100)" : "String(100)", nullable: true, ordinal: attrs.length + 1 }, (id) => select({ type: "attribute", id, entityId: e.id }));
            }}
          >
            <Plus className="w-3 h-3" />
          </button>
        </span>
      </div>
      <div className="py-px min-h-[10px]">{pk.map(row)}</div>
      <div className="border-t border-foreground/50 py-px min-h-[12px]">{rest.map(row)}</div>
      <Handle type="source" position={Position.Right} className="!w-2.5 !h-2.5 !min-w-0 !rounded-full !bg-card !border-[1.5px] !border-primary opacity-0 group-hover:opacity-100" style={{ top: 12 }} title="Drag to another entity to relate" />
    </div>
  );
});

type Pt = { x: number; y: number };
function rect(n: InternalNode) {
  const w = n.measured?.width ?? NODE_W;
  const h = n.measured?.height ?? 60;
  return { x: n.internals.positionAbsolute.x, y: n.internals.positionAbsolute.y, w, h };
}
function borderPoint(r: { x: number; y: number; w: number; h: number }, toward: Pt): Pt {
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
  const dx = toward.x - cx, dy = toward.y - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const s = Math.min(dx ? r.w / 2 / Math.abs(dx) : Infinity, dy ? r.h / 2 / Math.abs(dy) : Infinity);
  return { x: cx + dx * s, y: cy + dy * s };
}

/** IE notation decoration at endpoint p, u = unit vector pointing away from the entity. */
function endMarks(p: Pt, u: Pt, kind: "zero-or-more" | "one-or-more" | "zero-or-one" | "exactly-one") {
  const n = { x: -u.y, y: u.x };
  const at = (d: number, o = 0) => ({ x: p.x + u.x * d + n.x * o, y: p.y + u.y * d + n.y * o });
  const line = (a: Pt, b: Pt) => `M${a.x},${a.y}L${b.x},${b.y}`;
  const many = kind === "zero-or-more" || kind === "one-or-more";
  const zero = kind === "zero-or-more" || kind === "zero-or-one";
  let d = "";
  if (many) d += line(at(0, -7), at(12)) + line(at(0, 7), at(12)) + line(at(0), at(12));
  else d += line(at(7, -6), at(7, 6));
  if (zero) return { d, circle: at(many ? 18 : 15) };
  d += line(at(many ? 16 : 12, -6), at(many ? 16 : 12, 6));
  return { d, circle: null };
}

export function RelEdge({ id, source, target, data, selected }: EdgeProps<RelEdgeT>) {
  const sn = useInternalNode(source);
  const tn = useInternalNode(target);
  if (!sn || !tn || !data) return null;
  const rel = data.rel;
  const a = rect(sn), b = rect(tn);
  const stroke = selected ? "hsl(var(--vermilion))" : "hsl(var(--foreground) / 0.75)";
  if (source === target) {
    const x = a.x + a.w, y = a.y + 14;
    const d = `M${x},${y} h24 v24 h-${a.w / 2 - 20} v-${24 + 14 + Math.max(0, 0)}`;
    return <g><path d={`M${x},${y} h26 v${a.h + 16} h-${a.w / 2 + 26} v-16`} fill="none" stroke={stroke} strokeWidth={1.25} strokeDasharray={rel.identifying ? undefined : "5 3"} className="er-line" /><path d={d} fill="none" stroke="transparent" strokeWidth={14} /></g>;
  }
  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const p = borderPoint(a, bc); // parent end
  const c = borderPoint(b, ac); // child end
  const len = Math.hypot(c.x - p.x, c.y - p.y) || 1;
  const u = { x: (c.x - p.x) / len, y: (c.y - p.y) / len };
  const pm = endMarks(p, u, rel.parentOptional ? "zero-or-one" : "exactly-one");
  const cm = endMarks(c, { x: -u.x, y: -u.y }, rel.cardinality);
  const mid = { x: (p.x + c.x) / 2, y: (p.y + c.y) / 2 };
  return (
    <g data-testid={`edge-rel-${id}`}>
      <path d={`M${p.x},${p.y}L${c.x},${c.y}`} fill="none" stroke="transparent" strokeWidth={16} />
      <path d={`M${p.x},${p.y}L${c.x},${c.y}`} fill="none" stroke={stroke} strokeWidth={selected ? 2 : 1.25} strokeDasharray={rel.identifying ? undefined : "5 3"} className="er-line" />
      <path d={pm.d + cm.d} fill="none" stroke={stroke} strokeWidth={1.25} />
      {[pm.circle, cm.circle].map((cc, i) => cc && <circle key={i} cx={cc.x} cy={cc.y} r={3.6} fill="hsl(var(--card))" stroke={stroke} strokeWidth={1.25} />)}
      {selected && rel.name && (
        <text x={mid.x} y={mid.y - 5} textAnchor="middle" className="font-mono" fontSize={10} fill="hsl(var(--vermilion))" style={{ paintOrder: "stroke", stroke: "hsl(var(--background))", strokeWidth: 3 }}>{rel.name}</text>
      )}
    </g>
  );
}

/**
 * Auto layout. Dimensional models (any fact table among the tables shown) are drawn as stars, each fact in the
 * middle of its dimensions; other tables go below them. Everything else uses a left-to-right flow (dagre).
 */
export function autoLayout(entities: Entity[], rels: Relationship[], sizes: Map<string, { w: number; h: number }>) {
  const size = (id: number) => sizes.get(String(id)) ?? { w: NODE_W, h: 34 + (entities.find((e) => e.id === id)?.attributes.length ?? 0) * 19 };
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
      const rest = flowLayout(entities.filter((e) => restIds.has(e.id)), rels.filter((r) => restIds.has(r.parentEntityId) && restIds.has(r.childEntityId)), sizes);
      for (const [id, p] of rest) out.set(id, { x: p.x, y: Math.round(p.y + bottom + 120) });
    }
    return out;
  }
  return flowLayout(entities, rels, sizes);
}

function flowLayout(entities: Entity[], rels: Relationship[], sizes: Map<string, { w: number; h: number }>) {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 36, ranksep: 90, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  entities.forEach((e) => {
    const s = sizes.get(String(e.id)) ?? { w: NODE_W, h: 34 + e.attributes.length * 19 };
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
