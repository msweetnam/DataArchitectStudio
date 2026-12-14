import { memo, useMemo } from "react";
import { Handle, Position, useInternalNode, useViewportStore } from "@xyflow/react";
import type { Node, NodeProps, Edge, EdgeProps, InternalNode } from "@xyflow/react";
import { AlertTriangle, Plus } from "lucide-react";
import type { Entity, Relationship, Attribute, Finding } from "@workspace/api-client-react";
import { ROLE_COLOR } from "./ctx";
import { keyMarkers } from "./keys";
import { ManualMarker } from "./manual-marks";
import { EntityDriftMarker, AttrDriftMarker } from "./drift";
import { useCanvas, useCanvasActions, sameList, sameMark } from "./canvas-store";

export type EntityNodeT = Node<{ entity: Entity }, "entity">;
export type RelEdgeT = Edge<{ rel: Relationship }, "rel">;

export const NODE_W = 248;

/** How much of each table is drawn, by zoom: full column list, header with a column count, or a named box. */
export type Detail = "full" | "compact" | "min";
export const DETAIL_FULL_ZOOM = 0.45;
export const DETAIL_COMPACT_ZOOM = 0.2;
export function detailAt(zoom: number): Detail {
  return zoom >= DETAIL_FULL_ZOOM ? "full" : zoom >= DETAIL_COMPACT_ZOOM ? "compact" : "min";
}
export function useDetail(): Detail {
  return useViewportStore((s) => detailAt(s.transform[2]));
}

/** Non-key columns shown in the full view before "+N more"; small overflows are shown in full. */
export const COL_CAP = 20;
const CAP_SLACK = 4;

const ROW_H = 19;
/** Height of a table in the full view (for layout while zoomed out, when the drawn size is smaller). */
export function fullHeight(e: Entity, expanded: boolean): number {
  const pk = e.attributes.filter((a) => a.isPrimaryKey).length;
  const rest = e.attributes.length - pk;
  const fk = e.attributes.filter((a) => !a.isPrimaryKey && a.isForeignKey).length;
  const plain = rest - fk;
  const capped = !expanded && plain > COL_CAP + CAP_SLACK;
  const rows = pk + (capped ? fk + COL_CAP : rest);
  return 26 + Math.max(10, pk * ROW_H) + 4 + Math.max(12, (rows - pk) * ROW_H) + (capped || (expanded && plain > COL_CAP + CAP_SLACK) ? 20 : 0);
}

const NO_KEYS: string[] = [];

function worst(fs: Finding[] | undefined) {
  if (!fs?.length) return null;
  return fs.some((f) => f.severity === "critical") ? "critical" : fs.some((f) => f.severity === "warning") ? "warning" : "info";
}
const SEV = { critical: "hsl(352 70% 44%)", warning: "hsl(38 85% 45%)", info: "hsl(190 60% 32%)" } as const;

const AttrRow = memo(function AttrRow({ a, entityId, keys, modelId }: { a: Attribute; entityId: number; keys: string[]; modelId: number }) {
  const { select } = useCanvasActions();
  const sel = useCanvas((s) => s.selection?.type === "attribute" && s.selection.id === a.id);
  const fs = useCanvas((s) => s.findingsByAttr.get(a.id), sameList);
  const mm = useCanvas((s) => s.manual.byAttr.get(a.id), sameMark);
  const w = worst(fs);
  const marks: { t: string; c: string }[] = [
    ...(a.isPrimaryKey ? [{ t: "PK", c: "text-primary" }] : []),
    ...(a.isForeignKey ? [{ t: "FK", c: "text-[hsl(var(--teal))]" }] : []),
    ...keys.map((k) => ({ t: k, c: "text-muted-foreground" })),
    ...(!a.isPrimaryKey && !a.isForeignKey && !keys.length && a.isUnique ? [{ t: "UQ", c: "text-muted-foreground" }] : []),
  ];
  const hasRule = !!a.checkExpression || a.allowedValues.length > 0;
  // document models: embedded members are dotted paths (address.city), drawn indented under their Object / Array parent
  const depth = a.name.split(".").length - 1;
  const struct = /^array/i.test(a.dataType) ? "[]" : /^(object|struct|map)$/i.test(a.dataType.trim()) ? "{}" : null;
  return (
    <div
      onClick={(e) => { e.stopPropagation(); select({ type: "attribute", id: a.id, entityId }); }}
      data-testid={`node-attr-${a.id}`}
      title={fs?.map((f) => f.message).join("\n")}
      className={`grid grid-cols-[26px_1fr_auto_22px] items-center gap-1 px-1.5 h-[19px] text-[11.5px] cursor-default ${sel ? "bg-primary/12 shadow-[inset_2px_0_0_hsl(var(--vermilion))]" : "hover:bg-secondary/70"}`}
      style={w ? { boxShadow: `inset 0 -1.5px 0 ${SEV[w]}` } : undefined}
    >
      <span className="font-mono text-[8px] font-semibold leading-none flex flex-col" title={marks.map((m) => m.t).join(", ")} data-testid={`marks-attr-${a.id}`}>
        {marks.slice(0, 2).map((m) => <span key={m.t} className={m.c}>{m.t}{marks.length > 2 && m === marks[1] ? "+" : ""}</span>)}
      </span>
      <span className={`truncate ${a.isPrimaryKey || struct ? "font-semibold" : ""}`} style={depth ? { paddingLeft: depth * 10 } : undefined} title={depth ? a.name : undefined}>
        {depth > 0 && <span className="text-muted-foreground/70 mr-0.5">└</span>}
        {depth > 0 ? a.name.slice(a.name.lastIndexOf(".") + 1) : a.name}
        {struct && <span className={`ml-1 font-mono text-[8.5px] border rounded-[2px] px-[2px] ${struct === "[]" ? "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/50" : "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/50"}`} title={struct === "[]" ? "Embedded array" : "Embedded object"} data-testid={`mark-struct-${a.id}`}>{struct}</span>}
        {hasRule && <span className="ml-1 font-mono text-[8px] text-[hsl(var(--teal))]" title={[a.checkExpression && `CHECK ${a.checkExpression}`, a.allowedValues.length && `IN (${a.allowedValues.join(", ")})`].filter(Boolean).join("\n")}>ck</span>}
        {w && <AlertTriangle className="inline w-2.5 h-2.5 ml-1 -mt-0.5" style={{ color: SEV[w] }} />}
        {mm && <span className="ml-1 inline-flex align-middle -mt-0.5"><ManualMarker mark={mm} modelId={modelId} entityId={entityId} attributeId={a.id} label={a.name} /></span>}
        <AttrDriftMarker attributeId={a.id} />
      </span>
      <span className="font-mono text-[10px] text-muted-foreground truncate max-w-[96px]">{a.dataType}</span>
      <span className={`font-mono text-[8.5px] text-right ${a.nullable ? "text-muted-foreground/60" : "text-foreground font-semibold"}`}>{a.nullable ? "N" : "NN"}</span>
    </div>
  );
});

/** Columns of one table split for drawing: keys first, then the rest in order; worked out once per table change. */
function useColumns(e: Entity) {
  return useMemo(() => {
    const attrs = [...e.attributes].sort((a, b) => a.ordinal - b.ordinal);
    const pk = attrs.filter((a) => a.isPrimaryKey);
    const rest = attrs.filter((a) => !a.isPrimaryKey);
    const plain = rest.filter((a) => !a.isForeignKey).length;
    return { attrs, pk, rest, capped: plain > COL_CAP + CAP_SLACK, km: keyMarkers(e) };
  }, [e]);
}

export const EntityNode = memo(function EntityNode({ data }: NodeProps<EntityNodeT>) {
  const e = data.entity;
  const detail = useDetail();
  const { addAttribute, toggleExpanded } = useCanvasActions();
  const modelId = useCanvas((s) => s.modelId);
  const fs = useCanvas((s) => s.findingsByEntity.get(e.id), sameList);
  const mm = useCanvas((s) => s.manual.byEntity.get(e.id), sameMark);
  const hasDrift = useCanvas((s) => !!s.drift.byEntity.get(e.id)?.length);
  const expanded = useCanvas((s) => s.expanded.has(e.id));
  // a selected column stays visible even when it is past the column cap
  const selAttr = useCanvas((s) => (s.selection?.type === "attribute" && s.selection.entityId === e.id ? s.selection.id : null));
  const cols = useColumns(e);
  const w = worst(fs);
  const role = ROLE_COLOR[e.role] ?? ROLE_COLOR.entity;
  const full = detail === "full";

  const shownRest = useMemo(() => {
    if (!cols.capped || expanded) return cols.rest;
    let n = 0;
    return cols.rest.filter((a) => a.isForeignKey || a.id === selAttr || n++ < COL_CAP);
  }, [cols, expanded, selAttr]);
  const hidden = cols.rest.length - shownRest.length;

  const handles = (
    <>
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !min-w-0 !bg-transparent !border-0" style={{ top: 12 }} isConnectable={full} />
      <Handle type="source" position={Position.Right} isConnectable={full}
        className={`!w-2.5 !h-2.5 !min-w-0 !rounded-full !bg-card !border-[1.5px] !border-primary opacity-0 ${full ? "group-hover:opacity-100" : "pointer-events-none"}`}
        style={{ top: 12 }} title={full ? "Drag to another entity to relate" : undefined} />
    </>
  );

  if (detail === "min") {
    return (
      <div className="er-entity bg-card border-2 border-foreground/70 rounded-[3px] flex items-center gap-2 px-3 py-2 min-h-[64px]" style={{ width: NODE_W, background: `linear-gradient(hsl(${role} / 0.1), hsl(${role} / 0.1)), hsl(var(--card))`, boxShadow: `inset 6px 0 0 hsl(${role})` }} data-testid={`node-entity-${e.id}`} data-detail="min" title={`${e.schemaName ? `${e.schemaName}.` : ""}${e.name} · ${e.attributes.length} columns`}>
        {handles}
        <span className="font-cond font-semibold text-[26px] leading-[1.05] break-all line-clamp-2 pl-1 flex-1 min-w-0">{e.name}</span>
        <span className="flex flex-col gap-1.5 shrink-0">
          {hasDrift && <span className="w-3.5 h-3.5 rounded-full bg-[hsl(var(--amber))]" title="Out of sync" data-testid={`min-drift-${e.id}`} />}
          {mm && <span className={`w-3.5 h-3.5 rounded-[2px] ${mm.open ? "bg-[hsl(var(--amber))]" : "bg-foreground/60"}`} title="Your changes" />}
          {w && <span className="w-3.5 h-3.5 rotate-45" style={{ background: SEV[w] }} title={`${fs?.length} findings`} />}
        </span>
      </div>
    );
  }

  return (
    <div className="er-entity bg-card border border-foreground/70 rounded-[3px] shadow-[0_1px_0_hsl(var(--foreground)/0.08),0_6px_16px_-10px_hsl(var(--foreground)/0.35)] group" style={{ width: NODE_W }} data-testid={`node-entity-${e.id}`} data-detail={detail}>
      {handles}
      <div className={`flex items-center gap-1.5 px-1.5 border-b border-foreground/70 ${full ? "h-6" : "h-8"}`} style={{ background: `hsl(${role} / 0.09)`, boxShadow: `inset 3px 0 0 hsl(${role})` }}>
        <span className={`font-cond font-semibold truncate pl-1 ${full ? "text-[12.5px]" : "text-[16px]"}`}>
          {e.schemaName && <span className="text-muted-foreground font-normal">{e.schemaName}.</span>}
          {e.name}
        </span>
        {e.role !== "entity" && <span className="font-mono text-[8.5px] uppercase tracking-wider px-1 rounded-[2px]" style={{ color: `hsl(${role})`, border: `1px solid hsl(${role} / 0.5)` }}>{e.role}</span>}
        <span className="ml-auto flex items-center gap-1">
          {mm && <ManualMarker mark={mm} modelId={modelId} entityId={e.id} label={e.name} />}
          <EntityDriftMarker entityId={e.id} />
          {w && <span className="flex items-center gap-0.5 font-mono text-[9px] font-semibold" style={{ color: SEV[w] }} title={fs?.map((f) => f.message).join("\n")}><AlertTriangle className="w-3 h-3" />{fs?.length}</span>}
          {full && (
            <button
              className="opacity-0 group-hover:opacity-100 nodrag text-muted-foreground hover:text-primary"
              title="Add attribute"
              data-testid={`button-node-add-attr-${e.id}`}
              onClick={(ev) => { ev.stopPropagation(); addAttribute(e.id, cols.attrs.length); }}
            >
              <Plus className="w-3 h-3" />
            </button>
          )}
        </span>
      </div>
      {full ? (
        <>
          <div className="py-px min-h-[10px]">{cols.pk.map((a) => <AttrRow key={a.id} a={a} entityId={e.id} keys={cols.km.get(a.id) ?? NO_KEYS} modelId={modelId} />)}</div>
          <div className="border-t border-foreground/50 py-px min-h-[12px]">{shownRest.map((a) => <AttrRow key={a.id} a={a} entityId={e.id} keys={cols.km.get(a.id) ?? NO_KEYS} modelId={modelId} />)}</div>
          {cols.capped && (
            <button
              className="nodrag w-full h-5 border-t border-foreground/30 font-mono text-[10px] text-muted-foreground hover:text-primary hover:bg-secondary/60"
              onClick={(ev) => { ev.stopPropagation(); toggleExpanded(e.id); }}
              data-testid={`button-node-more-${e.id}`}
            >
              {expanded ? "show less" : `+${hidden} more`}
            </button>
          )}
        </>
      ) : (
        <div className="px-2.5 h-7 flex items-center gap-2 font-mono text-[13px] text-muted-foreground" data-testid={`node-count-${e.id}`}>
          <span>{cols.attrs.length} col{cols.attrs.length === 1 ? "" : "s"}</span>
          {cols.pk.length > 0 && <span className="text-primary">{cols.pk.length} PK</span>}
        </div>
      )}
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

export const RelEdge = memo(function RelEdge({ id, source, target, data, selected }: EdgeProps<RelEdgeT>) {
  const sn = useInternalNode(source);
  const tn = useInternalNode(target);
  const detail = useDetail();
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
  if (detail !== "full" && !selected) {
    // Zoomed out, end marks and dashes are too small to read: a single thin solid path is much cheaper to paint
    // (dashed lines alone made each drag frame on a 1,500-table diagram over ten times slower).
    const dl = `M${p.x},${p.y}L${c.x},${c.y}`;
    return (
      <g data-testid={`edge-rel-${id}`} data-detail={detail}>
        <path d={dl} fill="none" stroke="transparent" strokeWidth={16} />
        <path d={dl} fill="none" stroke={stroke} strokeWidth={1} className="er-line" />
      </g>
    );
  }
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
});
