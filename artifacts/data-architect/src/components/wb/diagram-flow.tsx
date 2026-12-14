import { memo, useEffect } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { ReactFlow, Background, BackgroundVariant, MiniMap, useNodesState, useReactFlow, ConnectionMode, SelectionMode } from "@xyflow/react";
import type { Node, OnConnectEnd, NodeMouseHandler, EdgeMouseHandler } from "@xyflow/react";
import type { Entity } from "@workspace/api-client-react";
import { EntityNode, RelEdge } from "./er";
import type { EntityNodeT, RelEdgeT } from "./er";

const nodeTypes = { entity: EntityNode };
const edgeTypes = { rel: RelEdge };
const minimapNodeColor = () => "hsl(222 47% 13% / 0.55)";
const minimapStyle = { width: 160, height: 100, background: "hsl(42 40% 98%)" };
const connectionLineStyle = { stroke: "hsl(11 88% 50%)", strokeWidth: 1.5, strokeDasharray: "4 3" };
const proOptions = { hideAttribution: true };

export type SetNodes = Dispatch<SetStateAction<EntityNodeT[]>>;

type Props = {
  visibleEntities: Entity[];
  edges: RelEdgeT[];
  /** Where a table is drawn instead of its saved position (gathered, or moved but not saved yet). */
  placedAt: (id: number) => { x: number; y: number } | undefined;
  fitted: MutableRefObject<boolean>;
  /** Receives this canvas's node setter, so the workbench can change nodes without holding them. */
  nodesApi: MutableRefObject<SetNodes | null>;
  onSelectedKey: (key: string) => void;
  showMap: boolean;
  onNodeDragStart: (ev: unknown, node: Node, moved: Node[]) => void;
  onNodeDrag: (ev: MouseEvent | TouchEvent) => void;
  onNodeDragStop: (ev: MouseEvent | TouchEvent, node: Node, moved: Node[]) => void;
  onNodeClick: NodeMouseHandler;
  onEdgeClick: EdgeMouseHandler;
  onPaneClick: () => void;
  onMoveEnd: () => void;
  onConnectEnd: OnConnectEnd;
};

/**
 * The diagram canvas owns the table nodes, so moving a table (every drag frame changes the nodes) redraws only the
 * canvas, not the workbench around it with its panels and dialogs.
 */
export const DiagramFlow = memo(function DiagramFlow({ visibleEntities, edges, placedAt, fitted, nodesApi, onSelectedKey, showMap, onNodeDragStart, onNodeDrag, onNodeDragStop, onNodeClick, onEdgeClick, onPaneClick, onMoveEnd, onConnectEnd }: Props) {
  const rf = useReactFlow();
  const [nodes, setNodes, onNodesChange] = useNodesState<EntityNodeT>([]);
  nodesApi.current = setNodes;
  useEffect(() => () => { if (nodesApi.current === setNodes) nodesApi.current = null; }, [nodesApi, setNodes]);

  useEffect(() => {
    // After a refetch only tables that changed get a new node; the rest keep their node (and are not redrawn).
    setNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]));
      return visibleEntities.map((e) => {
        const id = String(e.id);
        const old = byId.get(id);
        const position = placedAt(e.id) ?? { x: e.x, y: e.y };
        if (old && old.data.entity === e && old.position.x === position.x && old.position.y === position.y) return old;
        if (old) return { ...old, position, data: { entity: e } };
        return { id, type: "entity" as const, position, data: { entity: e }, selected: false };
      });
    });
    if (!fitted.current && visibleEntities.length) {
      fitted.current = true;
      setTimeout(() => rf.fitView({ padding: 0.15, maxZoom: 1 }), 60);
    }
  }, [visibleEntities, setNodes, rf, placedAt, fitted]);

  // the workbench hears about the selection only when it changes, not on every drag frame
  const selectedKey = nodes.filter((n) => n.selected).map((n) => n.id).join(",");
  useEffect(() => onSelectedKey(selectedKey), [selectedKey, onSelectedKey]);

  return (
    <ReactFlow
      nodes={nodes}
      onlyRenderVisibleElements
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      onNodesChange={onNodesChange}
      onNodeDragStart={onNodeDragStart}
      onNodeDrag={onNodeDrag}
      onNodeDragStop={onNodeDragStop}
      onNodeClick={onNodeClick}
      onEdgeClick={onEdgeClick}
      onPaneClick={onPaneClick}
      onMoveEnd={onMoveEnd}
      onConnectEnd={onConnectEnd}
      connectionMode={ConnectionMode.Loose}
      connectionLineStyle={connectionLineStyle}
      deleteKeyCode={null}
      selectionKeyCode="Shift"
      selectionMode={SelectionMode.Partial}
      multiSelectionKeyCode={["Meta", "Control"]}
      minZoom={0.1}
      maxZoom={2.5}
      proOptions={proOptions}
      data-testid="canvas-diagram"
    >
      <Background variant={BackgroundVariant.Lines} gap={24} color="hsl(38 18% 88%)" />
      {showMap && <MiniMap pannable zoomable nodeColor={minimapNodeColor} nodeBorderRadius={0} maskColor="hsl(42 33% 95% / 0.7)" style={minimapStyle} data-testid="minimap" />}
    </ReactFlow>
  );
});
