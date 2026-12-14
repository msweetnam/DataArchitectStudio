import { useEffect, useMemo, useRef } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { ArrowLeftRight } from "lucide-react";
import { getCompareDiagramQueryOptions, getCompareDiagramQueryKey } from "@workspace/api-client-react";
import type { DiagramSummary, DiffItem } from "@workspace/api-client-react";
import { useCanvas, useCanvasActions, sameHits } from "./canvas-store";

/** One physical diagram the current canvas is compared against. */
export type DriftTarget = { physicalDiagramId: number; short: string; title: string };
/** Real (not by-design, not ignored) differences touching one table or column, against one physical diagram. */
export type DriftHit = { target: DriftTarget; entityId: number; items: DiffItem[] };
export type Drift = { byEntity: Map<number, DriftHit[]>; byAttr: Map<number, DriftHit[]>; targets: DriftTarget[] };

export const EMPTY_DRIFT: Drift = { byEntity: new Map(), byAttr: new Map(), targets: [] };

const STATUS_WORD: Record<DiffItem["status"], string> = { only_logical: "only in logical", only_physical: "only in physical", changed: "differs" };

/** Short human description of one difference, for tooltips. */
export function describeDiff(i: DiffItem): string {
  const s = i.logical ?? i.physical;
  const name = s ? (i.kind === "relationship" ? s.detail : s.name) : "";
  const kind = i.kind === "entity" ? "table" : i.kind === "attribute" ? "column" : i.kind === "constraint" ? "key/check" : "relationship";
  const props = i.status === "changed" ? i.props.filter((p) => !p.expected).map((p) => p.label.toLowerCase()) : [];
  return `${kind} ${name}: ${props.length ? props.join(", ") : STATUS_WORD[i.status]}`;
}

function shortName(name: string) {
  const words = name.replace(/\(.*?\)/g, " ").split(/[^A-Za-z0-9]+/).filter(Boolean);
  return (words.length > 1 ? words.map((w) => w[0]).join("") : name.slice(0, 3)).slice(0, 4).toUpperCase();
}

/**
 * Loads compare results for the physical diagrams related to the current canvas and indexes the real
 * differences by table and column on this canvas's side. A physical canvas compares against its own logical
 * source; a logical canvas compares against every ready physical diagram derived from it.
 */
export function useDrift(diagram: DiagramSummary | undefined, diagrams: DiagramSummary[], diagramVersion: number): Drift {
  const qc = useQueryClient();
  const side = diagram?.kind === "physical" ? "physical" : "logical";
  const targets: DriftTarget[] = useMemo(() => {
    if (!diagram || diagram.status !== "ready") return [];
    const list =
      diagram.kind === "physical"
        ? diagram.sourceDiagramId ? [diagram] : []
        : diagrams.filter((x) => x.kind === "physical" && x.status === "ready" && x.sourceDiagramId === diagram.id);
    return list.map((x) => {
      const label = x.targetName ?? x.name;
      return { physicalDiagramId: x.id, short: shortName(label), title: `${label} · ${x.name}` };
    });
  }, [diagram, diagrams]);

  const results = useQueries({
    queries: targets.map((t) => getCompareDiagramQueryOptions(t.physicalDiagramId, { query: { retry: false, staleTime: 5_000 } })),
  });

  // Any change to the diagram (user edits, architect edits, undo) can change drift: refresh the comparisons.
  const seen = useRef<number | null>(null);
  useEffect(() => {
    if (seen.current !== null && seen.current !== diagramVersion) {
      for (const t of targets) qc.invalidateQueries({ queryKey: getCompareDiagramQueryKey(t.physicalDiagramId) });
    }
    seen.current = diagramVersion;
  }, [diagramVersion, targets, qc]);

  const datas = results.map((r) => r.data);
  const version = results.map((r) => r.dataUpdatedAt).join(",");
  return useMemo(() => {
    const byEntity = new Map<number, DriftHit[]>();
    const byAttr = new Map<number, DriftHit[]>();
    const add = (m: Map<number, DriftHit[]>, key: number, target: DriftTarget, entityId: number, item: DiffItem) => {
      const list = m.get(key) ?? [];
      let hit = list.find((h) => h.target.physicalDiagramId === target.physicalDiagramId);
      if (!hit) {
        hit = { target, entityId, items: [] };
        list.push(hit);
        m.set(key, list);
      }
      hit.items.push(item);
    };
    targets.forEach((t, idx) => {
      const data = datas[idx];
      if (!data) return;
      for (const i of data.items) {
        if (i.expected || i.ignored) continue;
        const entityId = side === "physical" ? i.physicalEntityId : i.logicalEntityId;
        if (!entityId) continue;
        add(byEntity, entityId, t, entityId, i);
        const own = i[side];
        if (i.kind === "attribute" && own) add(byAttr, own.id, t, entityId, i);
      }
    });
    return { byEntity, byAttr, targets };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targets, side, version]);
}

const AMBER = "hsl(var(--amber))";

function hitTitle(h: DriftHit, multi: boolean) {
  const lines = h.items.slice(0, 8).map(describeDiff);
  if (h.items.length > 8) lines.push(`…and ${h.items.length - 8} more`);
  return `${h.items.length} out of sync${multi ? ` with ${h.target.title}` : ""}\n${lines.join("\n")}\nClick to open Compare for this table`;
}

/** Marker in a table header: one chip per physical diagram with drift on this table. */
export function EntityDriftMarker({ entityId }: { entityId: number }) {
  const { openCompare } = useCanvasActions();
  const hits = useCanvas((s) => s.drift.byEntity.get(entityId), sameHits);
  const multi = useCanvas((s) => s.drift.targets.length > 1);
  if (!hits?.length) return null;
  return (
    <>
      {hits.map((h) => (
        <button
          key={h.target.physicalDiagramId}
          className="nodrag flex items-center gap-0.5 h-4 px-1 rounded-[2px] font-mono text-[9px] font-semibold leading-none hover:bg-[hsl(var(--amber))]/15"
          style={{ color: AMBER, border: `1px solid hsl(var(--amber) / 0.55)` }}
          title={hitTitle(h, multi)}
          aria-label={`Open Compare for this table (${h.items.length} out of sync)`}
          data-testid={`drift-entity-${entityId}-${h.target.physicalDiagramId}`}
          onClick={(ev) => { ev.stopPropagation(); openCompare(h.target.physicalDiagramId, entityId); }}
        >
          <ArrowLeftRight className="w-2.5 h-2.5" />
          {multi && <span>{h.target.short}</span>}
          {h.items.length}
        </button>
      ))}
    </>
  );
}

/** Small marker after a column name when that column has drift. */
export function AttrDriftMarker({ attributeId }: { attributeId: number }) {
  const { openCompare } = useCanvasActions();
  const hits = useCanvas((s) => s.drift.byAttr.get(attributeId), sameHits);
  const multi = useCanvas((s) => s.drift.targets.length > 1);
  if (!hits?.length) return null;
  return (
    <>
      {hits.map((h) => (
        <button
          key={h.target.physicalDiagramId}
          className="nodrag inline-flex align-middle ml-1 -mt-0.5 hover:opacity-70"
          style={{ color: AMBER }}
          title={hitTitle(h, multi)}
          aria-label="Open Compare for this table"
          data-testid={`drift-attr-${attributeId}-${h.target.physicalDiagramId}`}
          onClick={(ev) => { ev.stopPropagation(); openCompare(h.target.physicalDiagramId, h.entityId); }}
        >
          <ArrowLeftRight className="w-2.5 h-2.5" />
        </button>
      ))}
    </>
  );
}
