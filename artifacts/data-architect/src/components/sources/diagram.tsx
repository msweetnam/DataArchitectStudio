import { memo, useEffect, useMemo } from "react";
import { ReactFlow, Background, BackgroundVariant, Controls, Handle, Position, MarkerType, useNodesState } from "@xyflow/react";
import type { Node, NodeProps, Edge } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import dagre from "@dagrejs/dagre";
import type { SourcesView, SourceTable, SourceLink } from "@workspace/api-client-react";
import { KIND_LABEL } from "./upload";

const W = 230;
const ROW = 18;
const HEAD = 28;
const PAD = 16;
const LABEL = 26;

type TableNodeT = Node<{ table: SourceTable; onField: (tableId: number, fieldId: number) => void }, "table">;
type FileNodeT = Node<{ label: string; sub: string }, "file">;

const TableNode = memo(function TableNode({ data, selected }: NodeProps<TableNodeT>) {
  const t = data.table;
  return (
    <div className={`bg-card border rounded-sm shadow-sm text-[11.5px] ${selected ? "outline outline-2 outline-[hsl(var(--vermilion))]" : ""}`} style={{ width: W }} data-testid={`node-source-table-${t.id}`}>
      <Handle type="target" position={Position.Left} className="!opacity-0" />
      <Handle type="source" position={Position.Right} className="!opacity-0" />
      <div className="px-2 flex items-center justify-between border-b bg-secondary/60" style={{ height: HEAD }}>
        <span className="font-semibold truncate">{t.name}</span>
        {t.rowCount !== null && <span className="font-mono text-[9.5px] text-muted-foreground">{t.rowCount.toLocaleString()} rows</span>}
      </div>
      {t.fields.map((f) => (
        <div
          key={f.id}
          onDoubleClick={(e) => { e.stopPropagation(); data.onField(t.id, f.id); }}
          className="grid grid-cols-[18px_1fr_auto] items-center gap-1 px-1.5 hover:bg-secondary/70 cursor-default"
          style={{ height: ROW }}
          title={`${f.sourceType} · ${f.confidenceNote}\nDouble-click to correct`}
        >
          <span className="font-mono text-[8px] font-semibold text-primary">{f.isKey ? "PK" : ""}</span>
          <span className={`truncate ${f.nullable ? "" : "font-medium"}`}>{f.name}</span>
          <span className={`font-mono text-[10px] ${f.confidence < 0.6 ? "text-[hsl(var(--amber))]" : "text-muted-foreground"}`}>{f.logicalType}</span>
        </div>
      ))}
    </div>
  );
});

const FileNode = memo(function FileNode({ data }: NodeProps<FileNodeT>) {
  return (
    <div className="w-full h-full border border-dashed border-foreground/25 rounded-sm bg-secondary/20">
      <div className="px-2 flex items-baseline gap-2" style={{ height: LABEL, lineHeight: `${LABEL}px` }}>
        <span className="font-mono text-[11px] font-semibold">{data.label}</span>
        <span className="font-mono text-[9.5px] uppercase tracking-wider text-muted-foreground">{data.sub}</span>
      </div>
    </div>
  );
});

const nodeTypes = { table: TableNode, file: FileNode };

function layout(view: SourcesView, onField: (t: number, f: number) => void) {
  const g = new dagre.graphlib.Graph({ compound: true });
  g.setGraph({ rankdir: "LR", nodesep: 28, ranksep: view.links.some(l => l.origin === "user") ? 190 : 80, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  const h = (t: SourceTable) => HEAD + Math.max(1, t.fields.length) * ROW + 2;
  for (const f of view.files) g.setNode(`f${f.id}`, { paddingTop: LABEL + PAD, paddingLeft: PAD, paddingRight: PAD, paddingBottom: PAD });
  for (const t of view.tables) {
    g.setNode(`t${t.id}`, { width: W, height: h(t) });
    g.setParent(`t${t.id}`, `f${t.sourceFileId}`);
  }
  for (const l of view.links) if (l.status !== "rejected" && l.childTableId !== l.parentTableId) g.setEdge(`t${l.parentTableId}`, `t${l.childTableId}`);
  dagre.layout(g);

  const nodes: Node[] = [];
  const box = new Map<number, { x: number; y: number }>();
  for (const f of view.files) {
    const tables = view.tables.filter((t) => t.sourceFileId === f.id);
    if (!tables.length) continue;
    // the group's box from its tables (dagre's cluster box ignores the label padding in LR layouts)
    const ns = tables.map((t) => g.node(`t${t.id}`));
    const x0 = Math.min(...ns.map((n) => n.x - n.width / 2)) - PAD;
    const y0 = Math.min(...ns.map((n) => n.y - n.height / 2)) - PAD - LABEL;
    const x1 = Math.max(...ns.map((n) => n.x + n.width / 2)) + PAD;
    const y1 = Math.max(...ns.map((n) => n.y + n.height / 2)) + PAD;
    box.set(f.id, { x: x0, y: y0 });
    nodes.push({
      id: `f${f.id}`,
      type: "file",
      position: { x: x0, y: y0 },
      data: { label: f.fileName, sub: `${KIND_LABEL[f.kind]} · ${f.structure === "stated" ? "stated" : "worked out"}` },
      style: { width: x1 - x0, height: y1 - y0 },
      selectable: false,
      draggable: true,
      zIndex: -1,
    });
  }
  for (const t of view.tables) {
    const n = g.node(`t${t.id}`);
    const b = box.get(t.sourceFileId)!;
    nodes.push({
      id: `t${t.id}`,
      type: "table",
      parentId: `f${t.sourceFileId}`,
      extent: "parent",
      position: { x: n.x - n.width / 2 - b.x, y: n.y - n.height / 2 - b.y },
      data: { table: t, onField },
    });
  }
  return nodes;
}

function edgeOf(l: SourceLink, selected: boolean): Edge {
  const suggested = l.status === "suggested";
  const color = selected ? "hsl(var(--vermilion))" : suggested ? "hsl(var(--amber))" : "hsl(var(--teal))";
  return {
    id: `l${l.id}`,
    source: `t${l.parentTableId}`,
    target: `t${l.childTableId}`,
    type: "smoothstep",
    data: { linkId: l.id },
    selected,
    label: l.origin === "user" ? "Confirmed · Added by you" : suggested ? "unconfirmed" : undefined,
    labelStyle: { fontFamily: "var(--font-mono, monospace)", fontSize: 10, fill: color },
    labelBgStyle: { fill: "hsl(var(--background))" },
    style: { stroke: color, strokeWidth: selected ? 2.25 : 1.5, strokeDasharray: suggested ? "6 4" : undefined },
    markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
    interactionWidth: 18,
  };
}

/** All sources on one canvas, grouped by file. Suggested links are dashed and say "unconfirmed"; click one to decide. */
export function SourcesDiagram({ view, selectedLink, onLink, onField }: { view: SourcesView; selectedLink: number | null; onLink: (id: number | null) => void; onField: (tableId: number, fieldId: number) => void }) {
  const laidOut = useMemo(() => layout(view, onField), [view, onField]);
  const [nodes, setNodes, onNodesChange] = useNodesState(laidOut);
  useEffect(() => setNodes(laidOut), [laidOut, setNodes]);
  const edges = useMemo(() => view.links.filter((l) => l.status !== "rejected").map((l) => edgeOf(l, l.id === selectedLink)), [view, selectedLink]);
  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      onNodesChange={onNodesChange}
      nodeTypes={nodeTypes}
      fitView
      minZoom={0.15}
      proOptions={{ hideAttribution: true }}
      onEdgeClick={(_, e) => onLink((e.data as { linkId: number }).linkId)}
      onPaneClick={() => onLink(null)}
      nodesConnectable={false}
    >
      <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}
