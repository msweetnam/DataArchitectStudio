import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearch } from "wouter";
import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import type { Node, OnConnectEnd, NodeMouseHandler, EdgeMouseHandler } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Plus, GitBranch, LayoutGrid, Maximize, ZoomIn, ZoomOut, Undo2, Trash2, Wand2, AlertOctagon, Eye, Layers, X, ArrowLeftRight, Map as MapIcon, Loader2, Link2, ArrowLeftToLine, Check, Spline, ChevronDown, History as HistoryIcon } from "lucide-react";
import {
  useGetDiagram, useGetDesign, getGetDesignQueryKey, createView, saveDiagramLayout, getListModelViewsQueryKey,
  getGetDiagramQueryKey,
  useCancelConversion,
  useGetModel,
  getGetModelQueryKey,
  useGetTarget,
  getGetTargetQueryKey,
  useListDiagramFindings,
  getListDiagramFindingsQueryKey,
  useSaveDiagramLayout,
  useUndoLastChange,
  useUpdateDiagram,
  useDeleteDiagram,
  getListArchitectMessagesQueryKey,
  useListManualChanges,
  getListManualChangesQueryKey,
  getListDiagramJobsQueryKey,
  getGetDesignQueryOptions,
} from "@workspace/api-client-react";
import type { Finding, Cardinality, Entity, DiagramSummary } from "@workspace/api-client-react";
import { WorkbenchContext, useWb, useDiagramOps, useInvalidateDiagram, useLiveReview } from "@/components/wb/ctx";
import type { Selection, WbCtx, DropKey } from "@/components/wb/ctx";
import { buildManualMarks, EMPTY_MARKS } from "@/components/wb/manual-marks";
import { useDrift } from "@/components/wb/drift";
import { NODE_W, detailAt, fullHeight } from "@/components/wb/er";
import { DiagramFlow } from "@/components/wb/diagram-flow";
import type { SetNodes } from "@/components/wb/diagram-flow";
import { CanvasStoreContext, CanvasActionsContext, createCanvasStore } from "@/components/wb/canvas-store";
import type { CanvasActions } from "@/components/wb/canvas-store";
import { layoutAsync } from "@/components/wb/layout-runner";
import { gatherRelated, savedRelMode, rememberRelMode, REL_MODES } from "@/components/wb/gather";
import type { RelMode, Rect, Pt } from "@/components/wb/gather";
import { LAYOUT_KINDS } from "@/components/wb/layout";
import type { LayoutKind, LayoutProcess } from "@/components/wb/layout";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@/components/ui/dropdown-menu";
import type { RelEdgeT } from "@/components/wb/er";
import { ProcessPanel } from "@/components/wb/process-panel";
import { processesFor } from "@/components/wb/processes";
import { Explorer } from "@/components/wb/explorer";
import { SelectionBar, CopyDialog } from "@/components/wb/selection";
import { Properties } from "@/components/wb/properties";
import { DomainDialog } from "@/components/wb/domains";
import { VersionsDialog } from "@/components/wb/versions";
import { usePanes, PaneMenu, PaneWorkspace } from "@/components/wb/panes";
import { ArchitectPanel, Decisions } from "@/components/wb/chat";
import { BottomPanel } from "@/components/wb/bottom";
import { GenerateDialog } from "@/components/model/generate-physical";
import { JobPanel, JobRunning, useJobs, useJobActions } from "@/components/jobs/job-progress";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";

import { StyleBadge } from "@/components/model/design-style";

import { ExportMenu } from "@/components/export-menu";

/** Above this many tables on the canvas the overview map starts hidden (it redraws every table on each move). */
const MINIMAP_MAX = 250;
// The side panels skip re-rendering while the canvas changes (dragging, zooming) unless their own inputs change.
const ExplorerM = memo(Explorer);
const PropertiesM = memo(Properties);
const ArchitectPanelM = memo(ArchitectPanel);
const BottomPanelM = memo(BottomPanel);

/** Mark exactly these nodes selected; nodes whose selection does not change keep their identity (no redraw). */
function withSelected<N extends { id: string; selected?: boolean }>(ns: N[], ids: Set<string>): N[] {
  let changed = false;
  const out = ns.map((n) => {
    const want = ids.has(n.id);
    if (!!n.selected === want) return n;
    changed = true;
    return { ...n, selected: want };
  });
  return changed ? out : ns;
}
const NO_DIAGRAMS: DiagramSummary[] = [];
const LAYOUT_KEY = "da-layout-kind";
function storedLayout(): LayoutKind {
  try {
    const v = localStorage.getItem(LAYOUT_KEY);
    return LAYOUT_KINDS.some((k) => k.kind === v) ? (v as LayoutKind) : "constellation";
  } catch {
    return "constellation";
  }
}

function ToolBtn({ onClick, title, children, testId, disabled }: { onClick: () => void; title: string; children: React.ReactNode; testId: string; disabled?: boolean }) {
  return (
    <button onClick={onClick} title={title} disabled={disabled} data-testid={testId} className="h-6 px-1.5 rounded-[2px] flex items-center gap-1 text-[11.5px] text-foreground/80 hover:bg-secondary hover:text-foreground disabled:opacity-35">
      {children}
    </button>
  );
}

function Workbench() {
  const params = useParams();
  const modelId = Number(params.modelId);
  const diagramId = Number(params.diagramId);
  const [, nav] = useLocation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const rf = useReactFlow();

  const diagramQ = useGetDiagram(diagramId, {
    query: {
      enabled: !!diagramId,
      queryKey: getGetDiagramQueryKey(diagramId),
      refetchInterval: (q) => (q.state.data?.diagram.status === "converting" || q.state.data?.diagram.status === "updating" ? 2000 : false),
    },
  });
  const modelQ = useGetModel(modelId, { query: { enabled: !!modelId, queryKey: getGetModelQueryKey(modelId) } });
  const d = diagramQ.data;
  const isPhysical = d?.diagram.kind === "physical";
  const status = d?.diagram.status;
  const targetId = d?.diagram.targetId ?? "";
  const targetQ = useGetTarget(targetId, { query: { enabled: !!targetId, queryKey: getGetTargetQueryKey(targetId) } });
  const findingsQ = useListDiagramFindings(diagramId, { query: { enabled: !!diagramId, queryKey: getListDiagramFindingsQueryKey(diagramId) } });

  // status transition: converting -> ready, refresh dependants
  const prevStatus = useRef(status);
  useEffect(() => {
    if ((prevStatus.current === "converting" || prevStatus.current === "updating") && status && status !== prevStatus.current) {
      qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
      qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(diagramId) });
      qc.invalidateQueries({ queryKey: getListArchitectMessagesQueryKey(diagramId) });
      setTimeout(() => rf.fitView({ padding: 0.15 }), 80);
    }
    // a conversion or update just started: show its estimate and progress without a reload
    if ((status === "converting" || status === "updating") && status !== prevStatus.current) qc.invalidateQueries({ queryKey: getListDiagramJobsQueryKey(diagramId) });
    prevStatus.current = status;
  }, [status, qc, modelId, diagramId, rf]);

  const { jobs } = useJobs({ diagramId, busy: status === "converting" || status === "updating" });
  const jobAct = useJobActions({ diagramId });
  const runningJob = jobs.find((j) => j.status === "running") ?? null;
  const lastJob = jobs[0] ?? null;
  useEffect(() => {
    // a job that ended (or continued) changes the diagram status
    qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
  }, [lastJob?.id, lastJob?.status, qc, diagramId]);

  const cancelConv = useCancelConversion();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const doCancel = () =>
    cancelConv.mutate(
      { diagramId },
      {
        onSuccess: () => {
          setConfirmCancel(false);
          qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
          qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
        },
        onError: () => toast({ title: "Could not cancel", description: "Try again in a moment.", variant: "destructive" }),
      },
    );

  const invalidate = useInvalidateDiagram(diagramId, modelId);
  const review = useLiveReview(diagramId, status === "ready");
  const showError = useCallback((message: string) => toast({ title: "Change rejected", description: message, variant: "destructive" }), [toast]);
  const ops = useDiagramOps(diagramId, invalidate, review.touch, showError);
  const saveLayout = useSaveDiagramLayout();
  const undo = useUndoLastChange();
  const updateDiagram = useUpdateDiagram();
  const deleteDiagram = useDeleteDiagram();

  const [selection, setSelection] = useState<Selection>(null);
  // Which relationship lines are drawn; remembered per diagram while the app is open.
  const [relMode, setRelModeState] = useState<RelMode>(() => savedRelMode(diagramId));
  const setRelMode = useCallback((m: RelMode) => { rememberRelMode(diagramId, m); setRelModeState(m); }, [diagramId]);
  // "Selected only" moves related tables next to the selection for a while: where they came from, and where they went.
  const gather = useRef<{ orig: Map<number, Pt>; pos: Map<number, Pt> }>({ orig: new Map(), pos: new Map() });
  const [gatheredCount, setGatheredCount] = useState(0);
  const anim = useRef<{ run: number; targets: Map<number, Pt> }>({ run: 0, targets: new Map() });
  /** Stop a running gather animation (its frames no longer touch the tables). */
  const stopAnim = () => { anim.current = { run: anim.current.run + 1, targets: new Map() }; };
  // the selection whose gathered arrangement the user kept: not gathered again until the selection or mode changes
  const keptFor = useRef<string | null>(null);
  useEffect(() => () => { anim.current = { run: anim.current.run + 1, targets: new Map() }; }, []);
  const [canvas] = useState(() => createCanvasStore());
  type ConfirmState = { message: string; action: () => void; label?: string; alt?: { label: string; action: () => void } };
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [activeSubId, setActiveSubId] = useState<number | null>(null);
  const [activeViewId, setActiveViewId] = useState<number | null>(null);
  const [domainEdit, setDomainEdit] = useState<number | "new" | null>(null);
  const [relDialog, setRelDialog] = useState(false);
  const [genOpen, setGenOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [delDiagram, setDelDiagram] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const askArchitect = useRef<WbCtx["askArchitect"]["current"]>(null);
  const [architectBusy, setArchitectBusy] = useState(false);

  // reset when switching diagrams
  useEffect(() => {
    setProcessKeys(null);
    setSelection(null); setActiveSubId(null); setActiveViewId(null); localPos.current.clear(); fitted.current = false;
    canvas.set({ expanded: new Set() });
    layoutRun.current = 0; setLayoutBusy(false);
    gather.current = { orig: new Map(), pos: new Map() }; setGatheredCount(0); stopAnim(); keptFor.current = null;
    setRelModeState(savedRelMode(diagramId));
  }, [diagramId, canvas]);

  const entities = useMemo(() => d?.entities ?? [], [d]);
  const relationships = useMemo(() => d?.relationships ?? [], [d]);
  const domains = useMemo(() => d?.domains ?? [], [d]);
  const submodels = useMemo(() => d?.submodels ?? [], [d]);
  const views = useMemo(() => d?.views ?? [], [d]);
  // ?view=ID (from the model page) opens that view
  const search = useSearch();
  const askedView = Number(new URLSearchParams(search).get("view")) || null;
  const medallion = d?.diagram.architecture === "medallion";
  const layerSubs = useMemo(() => (["bronze", "silver", "gold"] as const).map((l) => submodels.find((x) => x.layer === l)).filter((x): x is NonNullable<typeof x> => !!x), [submodels]);
  // Medallion diagrams open on the gold layer view; the full diagram stays one click away.
  const openedLayer = useRef<number | null>(null);
  useEffect(() => {
    if (!medallion || status !== "ready" || openedLayer.current === diagramId) return;
    if (askedView) { openedLayer.current = diagramId; return; }
    const gold = layerSubs.find((x) => x.layer === "gold");
    if (!gold) return;
    openedLayer.current = diagramId;
    setActiveSubId(gold.id);
  }, [medallion, status, layerSubs, diagramId, askedView]);
  const openedView = useRef<string | null>(null);
  useEffect(() => {
    if (!askedView || !d || openedView.current === `${diagramId}:${askedView}`) return;
    // the cached diagram may not list a just-created view yet: wait for the refetch before giving up
    if (views.some((v) => v.id === askedView)) { openedView.current = `${diagramId}:${askedView}`; setActiveSubId(null); setActiveViewId(askedView); fitted.current = false; }
  }, [askedView, d, views, diagramId]);
  const activeSubmodel = useMemo(() => submodels.find((x) => x.id === activeSubId) ?? null, [submodels, activeSubId]);
  const activeView = useMemo(() => (activeSubmodel ? null : views.find((x) => x.id === activeViewId) ?? null), [views, activeViewId, activeSubmodel]);
  const subId = activeSubmodel?.id ?? null;
  const viewId = activeView?.id ?? null;
  /** What the canvas shows: the whole diagram, one submodel or one view, each with its own layout. */
  const scope = activeSubmodel ?? activeView;
  const scopeKey = activeSubmodel ? `s${activeSubmodel.id}` : activeView ? `v${activeView.id}` : "main";
  const subIdRef = useRef(scopeKey);
  subIdRef.current = scopeKey;
  const layoutSeq = useRef(0);
  // The canvas shows either the whole diagram or one submodel, each with its own layout.
  // tables placed at their submodel position keep their identity while neither table nor position changes
  const subPlaced = useRef(new Map<number, { src: Entity; e: Entity }>());
  const scopedEntities = useMemo(() => {
    if (!scope) { subPlaced.current.clear(); return entities; }
    const pos = new Map(scope.members.map((m) => [m.entityId, m]));
    const next = new Map<number, { src: Entity; e: Entity }>();
    const out = entities.filter((e) => pos.has(e.id)).map((e) => {
      const p = pos.get(e.id)!;
      const prev = subPlaced.current.get(e.id);
      const placed = prev && prev.src === e && prev.e.x === p.x && prev.e.y === p.y ? prev.e : { ...e, x: p.x, y: p.y };
      next.set(e.id, { src: e, e: placed });
      return placed;
    });
    subPlaced.current = next;
    return out;
  }, [entities, scope]);
  const panes = usePanes();
  const panelOpen = panes.open("processes");
  // null restores the saved scope; [] is an explicit empty selection.
  const [processKeys, setProcessKeys] = useState<string[] | null>(null);
  const [savingFocus, setSavingFocus] = useState(false);
  const design = useGetDesign(modelId, { query: {
    queryKey: getGetDesignQueryKey(modelId), enabled: panelOpen || !!processKeys?.length, staleTime: 30_000, retry: false,
  }});
  const processes = useMemo(() => panelOpen || processKeys?.length ? processesFor(design.data, scopedEntities, isPhysical, relationships) : [],
    [panelOpen, processKeys?.length, design.data, scopedEntities, isPhysical, relationships]);
  const selectedProcesses = useMemo(() => {
    const keys = new Set(processKeys);
    return processes.filter(p => keys.has(p.key));
  }, [processes, processKeys]);
  const focused = processKeys?.length === 0 || selectedProcesses.length > 0;
  const visibleEntities = useMemo(() => {
    if (!focused) return scopedEntities;
    const members = new Set(selectedProcesses.flatMap(p => [...p.members]));
    return scopedEntities.filter(e => members.has(e.id));
  }, [focused, scopedEntities, selectedProcesses]);
  // The transient overlay never enters localPos, pending saves, or relationship gathering.
  const focusPos = useRef(new Map<number, Pt>());
  const focusKey = focused ? JSON.stringify([diagramId, scopeKey, processKeys, visibleEntities.map(e => e.id)]) : '';
  const visibleRels = useMemo(() => {
    if (!scope && !focused) return relationships;
    const ids = new Set(visibleEntities.map((e) => e.id));
    return relationships.filter((r) => ids.has(r.parentEntityId) && ids.has(r.childEntityId));
  }, [relationships, visibleEntities, scope, focused]);

  const findingsByEntity = useMemo(() => {
    const m = new Map<number, Finding[]>();
    findingsQ.data?.filter((f) => f.status === "open" && f.entityId && !f.attributeId).forEach((f) => { const l = m.get(f.entityId!); if (l) l.push(f); else m.set(f.entityId!, [f]); });
    return m;
  }, [findingsQ.data]);
  const manualQ = useListManualChanges(modelId, { query: { enabled: !!modelId && !!d && !isPhysical, queryKey: getListManualChangesQueryKey(modelId) } });
  const manual = useMemo(() => (isPhysical ? EMPTY_MARKS : buildManualMarks(manualQ.data, diagramId)), [isPhysical, manualQ.data, diagramId]);
  const findingsByAttr = useMemo(() => {
    const m = new Map<number, Finding[]>();
    findingsQ.data?.filter((f) => f.status === "open" && f.attributeId).forEach((f) => { const l = m.get(f.attributeId!); if (l) l.push(f); else m.set(f.attributeId!, [f]); });
    return m;
  }, [findingsQ.data]);

  // ---- nodes ----
  const localPos = useRef(new Map<number, { x: number; y: number }>());
  // The nodes live in the canvas component (so drags don't redraw the workbench); changes go through its setter.
  const nodesApi = useRef<SetNodes | null>(null);
  const setNodes: SetNodes = useCallback((u) => nodesApi.current?.(u), []);
  const fitted = useRef(false);
  // where a table is drawn before the server has its position: gathered next to the focus, or moved but not saved yet
  const placedAt = useCallback((id: number) => focused ? focusPos.current.get(id) : gather.current.pos.get(id) ?? localPos.current.get(id), [focused]);

  // One selection of tables, however it was made: canvas click or lasso, the explorer list, properties or findings links.
  // same list (by content) while the selection does not change, e.g. while tables are dragged
  const [selectedKey, setSelectedKey] = useState("");
  const selectedIds = useMemo(() => (selectedKey ? selectedKey.split(",").map(Number) : []), [selectedKey]);
  const selEntityId = selection?.type === "entity" ? selection.id : selection?.type === "attribute" ? selection.entityId : null;
  const selectedTables = useMemo(
    () => (selEntityId == null || selectedIds.includes(selEntityId) ? selectedIds : [...selectedIds, selEntityId]),
    [selectedIds, selEntityId],
  );
  const selectedTablesKey = selectedTables.join(",");
  const selectedTablesKeyRef = useRef(selectedTablesKey);
  selectedTablesKeyRef.current = selectedTablesKey;
  // a lasso or Ctrl-click selection becomes the properties subject when it is one table, and drops a stale one otherwise
  const prevSelKey = useRef("");
  useEffect(() => {
    if (selectedKey === prevSelKey.current) return;
    const prev = new Set(prevSelKey.current ? prevSelKey.current.split(",").map(Number) : []);
    prevSelKey.current = selectedKey;
    if (!selectedIds.length) {
      // the last table was deselected on the canvas (Ctrl-click, empty lasso): it is no longer selected anywhere
      setSelection((s) => (s && s.type !== "relationship" && prev.has(s.type === "entity" ? s.id : s.entityId) ? null : s));
    } else if (selectedIds.length === 1) {
      const id = selectedIds[0]!;
      setSelection((s) => ((s?.type === "entity" && s.id === id) || (s?.type === "attribute" && s.entityId === id) ? s : { type: "entity", id }));
    } else if (selectedIds.length > 1) {
      const set = new Set(selectedIds);
      setSelection((s) => (s && s.type !== "relationship" && !set.has(s.type === "entity" ? s.id : s.entityId) ? null : s));
    }
  }, [selectedKey, selectedIds]);

  // Tables in view, for "relationships of visible tables"; worked out when the view stops moving, not on every frame.
  const [inViewKey, setInViewKey] = useState("");
  const relModeRef = useRef(relMode);
  relModeRef.current = relMode;
  const computeInView = useCallback(() => {
    if (relModeRef.current !== "visible") return;
    const el = document.querySelector(".react-flow") as HTMLElement | null;
    if (!el) return;
    const { x, y, zoom } = rf.getViewport();
    const x0 = -x / zoom, y0 = -y / zoom, x1 = x0 + el.clientWidth / zoom, y1 = y0 + el.clientHeight / zoom;
    const ids = rf.getNodes()
      .filter((n) => n.position.x < x1 && n.position.x + (n.measured?.width ?? NODE_W) > x0 && n.position.y < y1 && n.position.y + (n.measured?.height ?? 60) > y0)
      .map((n) => n.id);
    setInViewKey(ids.join(","));
  }, [rf]);
  useEffect(() => {
    if (relMode !== "visible") return;
    const t = setTimeout(computeInView, 120);
    return () => clearTimeout(t);
  }, [relMode, visibleEntities, computeInView]);
  const inView = useMemo(() => new Set(inViewKey ? inViewKey.split(",").map(Number) : []), [inViewKey]);
  const selectedSet = useMemo(() => new Set(selectedTablesKey ? selectedTablesKey.split(",").map(Number) : []), [selectedTablesKey]);

  // Edges keep their identity unless their relationship or highlight changes, so a selection change redraws only
  // the line that gains or loses the highlight; a display mode change adds or removes lines without redrawing the rest.
  const selectedRelId = selection?.type === "relationship" ? selection.id : null;
  const shownRels = useMemo(() => {
    if (relMode === "all") return visibleRels;
    // a relationship picked in the explorer or properties always shows
    const keep = (r: { id: number; parentEntityId: number; childEntityId: number }) =>
      r.id === selectedRelId ||
      (relMode === "visible" && inView.has(r.parentEntityId) && inView.has(r.childEntityId)) ||
      (relMode === "selected" && (selectedSet.has(r.parentEntityId) || selectedSet.has(r.childEntityId)));
    return visibleRels.filter(keep);
  }, [relMode, visibleRels, selectedRelId, inView, selectedSet]);
  const edgeCache = useRef(new Map<number, RelEdgeT>());
  const edges: RelEdgeT[] = useMemo(() => {
    const next = new Map<number, RelEdgeT>();
    const out = shownRels.map((r) => {
      const selected = selectedRelId === r.id;
      const old = edgeCache.current.get(r.id);
      const ed = old && old.data?.rel === r && !!old.selected === selected
        ? old
        : { id: String(r.id), type: "rel" as const, source: String(r.parentEntityId), target: String(r.childEntityId), data: { rel: r }, selected };
      next.set(r.id, ed);
      return ed;
    });
    edgeCache.current = next;
    return out;
  }, [shownRels, selectedRelId]);

  // debounced layout save
  const pending = useRef(new Map<number, { x: number; y: number }>());
  const pendingSub = useRef<string>("main");
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveMutate = useRef(saveLayout.mutate);
  saveMutate.current = saveLayout.mutate;
  const flushLayout = useCallback(() => {
    if (!pending.current.size) return;
    const positions = [...pending.current.entries()].map(([entityId, p]) => ({ entityId, x: Math.round(p.x), y: Math.round(p.y) }));
    pending.current.clear();
    const key = pendingSub.current;
    const data = key.startsWith("v") ? { positions, viewId: Number(key.slice(1)) } : key.startsWith("s") ? { positions, submodelId: Number(key.slice(1)) } : { positions };
    saveMutate.current({ diagramId, data }, { onSuccess: () => qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) }) });
  }, [diagramId, qc]);
  const queuePositions = useCallback((list: { id: number; x: number; y: number }[]) => {
    if (pendingSub.current !== scopeKey) { flushLayout(); pendingSub.current = scopeKey; }
    list.forEach((p) => { localPos.current.set(p.id, { x: p.x, y: p.y }); pending.current.set(p.id, { x: p.x, y: p.y }); });
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushLayout, 700);
  }, [flushLayout, scopeKey]);

  const openScope = useCallback((sub: number | null, view: number | null) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    flushLayout();
    localPos.current.clear();
    gather.current = { orig: new Map(), pos: new Map() }; setGatheredCount(0); stopAnim(); keptFor.current = null;
    fitted.current = false;
    setProcessKeys(null);
    setActiveSubId(sub);
    setActiveViewId(view);
    setSelection(null);
    setNodes((ns) => withSelected(ns, new Set()));
  }, [flushLayout, setNodes]);
  const setActiveSubmodel = useCallback((id: number | null) => openScope(id, null), [openScope]);
  const setActiveView = useCallback((id: number | null) => openScope(null, id), [openScope]);
  useEffect(() => () => { if (saveTimer.current) clearTimeout(saveTimer.current); flushLayout(); }, [flushLayout]);
  /** Save positions still waiting for the debounce now, and wait for it (before saving a version). */
  const saveLayoutAsync = useRef(saveLayout.mutateAsync);
  saveLayoutAsync.current = saveLayout.mutateAsync;
  const flushLayoutNow = useCallback(async () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (!pending.current.size) return;
    const positions = [...pending.current.entries()].map(([entityId, p]) => ({ entityId, x: Math.round(p.x), y: Math.round(p.y) }));
    pending.current.clear();
    const key = pendingSub.current;
    const data = key.startsWith("v") ? { positions, viewId: Number(key.slice(1)) } : key.startsWith("s") ? { positions, submodelId: Number(key.slice(1)) } : { positions };
    await saveLayoutAsync.current({ diagramId, data });
  }, [diagramId]);
  const afterRestore = useCallback(() => { if (saveTimer.current) clearTimeout(saveTimer.current); pending.current.clear(); localPos.current.clear(); setProcessKeys(null); invalidate(); }, [invalidate]);

  // Dragging tables off the canvas onto a submodel row in the explorer drops them there (and snaps them back on the canvas).
  const dragStart = useRef(new Map<string, { x: number; y: number }>());
  const [dropHover, setDropHover] = useState<DropKey | null>(null);
  const dropTargetAt = (ev: MouseEvent | TouchEvent | { clientX: number; clientY: number }): DropKey | null => {
    const pt = "changedTouches" in ev ? ev.changedTouches[0] : ev;
    if (!pt) return null;
    const el = document.elementFromPoint(pt.clientX, pt.clientY)?.closest("[data-drop-submodel], [data-drop-view]") as HTMLElement | null;
    if (el?.dataset.dropView) return `v${Number(el.dataset.dropView)}`;
    const v = el?.dataset.dropSubmodel;
    return v === "main" ? "main" : v ? Number(v) : null;
  };
  const onNodeDragStart = useCallback((_: unknown, __: Node, moved: Node[]) => {
    // a gather animation still running ends at its targets, so the drag starts from settled tables
    if (anim.current.targets.size) {
      const t = anim.current.targets;
      const dragged = new Set(moved.map((n) => n.id));
      anim.current = { run: anim.current.run + 1, targets: new Map() };
      setNodes((ns) => ns.map((n) => { const p = t.get(Number(n.id)); return p && !dragged.has(n.id) ? { ...n, position: p } : n; }));
    }
    dragStart.current = new Map(moved.map((n) => [n.id, { ...n.position }]));
  }, [setNodes]);
  // only a change of drop target reaches the workbench; plain drag frames do not re-render it
  const dropHoverRef = useRef<DropKey | null>(null);
  const onNodeDrag = useCallback((ev: MouseEvent | TouchEvent) => {
    const t = dropTargetAt(ev);
    if (t !== dropHoverRef.current) { dropHoverRef.current = t; setDropHover(t); }
  }, []);
  const dropRef = useRef<(t: DropKey, ids: number[]) => void>(() => {});
  const onNodeDragStop = useCallback((ev: MouseEvent | TouchEvent, __: Node, moved: Node[]) => {
    dropHoverRef.current = null;
    setDropHover(null);
    const target = dropTargetAt(ev);
    if (target !== null) {
      const start = dragStart.current;
      setNodes((ns) => ns.map((n) => (start.has(n.id) ? { ...n, position: start.get(n.id)! } : n)));
      dropRef.current(target, moved.map((n) => Number(n.id)));
      return;
    }
    if (focused) {
      moved.forEach(n => focusPos.current.set(Number(n.id), { ...n.position }));
      computeInView();
      return;
    }
    const g = gather.current;
    let left = false;
    moved.forEach((n) => { const id = Number(n.id); if (g.pos.delete(id)) { g.orig.delete(id); left = true; } });
    if (left) setGatheredCount(g.pos.size);
    queuePositions(moved.map((n) => ({ id: Number(n.id), x: n.position.x, y: n.position.y })));
    computeInView();
  }, [queuePositions, setNodes, computeInView, focused]);

  // Auto layout runs off the page's main work (in a worker on large diagrams) and can't be started twice.
  const [layoutBusy, setLayoutBusy] = useState(false);
  const layoutRun = useRef(0);
  const [layoutKind, setLayoutKind] = useState<LayoutKind>(storedLayout);
  const runAutoLayout = useCallback((choice?: LayoutKind, initialFocus = false) => {
    if (layoutRun.current || !visibleEntities.length) return;
    const kind = choice ?? layoutKind;
    if (choice && !initialFocus) {
      setLayoutKind(choice);
      try { localStorage.setItem(LAYOUT_KEY, choice); } catch { /* private mode: remembered for this page only */ }
    }
    const full = detailAt(rf.getZoom()) === "full";
    const expanded = canvas.get().expanded;
    const measured = new Map(rf.getNodes().map((n) => [Number(n.id), n.measured]));
    // zoomed out, tables are drawn smaller than they are when read: lay out for their full size
    const sizes: [number, { w: number; h: number }][] = visibleEntities.map((e) => {
      const m = measured.get(e.id);
      return [e.id, full && m?.width && m.height ? { w: m.width, h: m.height } : { w: NODE_W, h: fullHeight(e, expanded.has(e.id)) }];
    });
    const run = ++layoutSeq.current;
    layoutRun.current = run;
    gather.current = { orig: new Map(), pos: new Map() }; setGatheredCount(0);
    stopAnim();
    setLayoutBusy(true);
    const forSub = scopeKey;
    const shown = visibleEntities;
    // the bus matrix is only needed for the constellation; without it the processes are worked out from the facts
    const processes: Promise<LayoutProcess[]> = kind === "constellation"
      ? focused ? Promise.resolve(selectedProcesses.map(({ name, factIds }) => ({ name, factIds }))) : qc.fetchQuery({ ...getGetDesignQueryOptions(modelId), staleTime: 30_000 }).then((dv) => processesFor(dv, shown, isPhysical).map(({ name, factIds }) => ({ name, factIds })), () => [])
      : Promise.resolve([]);
    processes
      .then((procs) => layoutAsync({
        kind,
        entities: shown.map((e) => { const p = focused ? focusPos.current.get(e.id) : localPos.current.get(e.id); return { id: e.id, name: e.name, role: e.role, x: p?.x ?? e.x, y: p?.y ?? e.y }; }),
        rels: visibleRels.map((r) => ({ parentEntityId: r.parentEntityId, childEntityId: r.childEntityId })),
        sizes,
        processes: procs,
      }))
      .then((result) => {
        // the user switched diagram or submodel meanwhile: the result is for another canvas
        if (layoutRun.current !== run || subIdRef.current !== forSub) return;
        const pos = new Map(result);
        setNodes((ns) => ns.map((n) => { const p = pos.get(Number(n.id)); return p && (p.x !== n.position.x || p.y !== n.position.y) ? { ...n, position: p } : n; }));
        if (focused) focusPos.current = pos;
        else queuePositions(result.map(([id, p]) => ({ id, ...p })));
        setTimeout(() => { if (layoutSeq.current === run) rf.fitView({ padding: 0.12, duration: focused ? 0 : 300 }); }, 50);
      })
      .catch((e) => toast({ title: "Layout failed", description: e instanceof Error ? e.message : String(e), variant: "destructive" }))
      .finally(() => {
        if (layoutRun.current === run) { layoutRun.current = 0; setLayoutBusy(false); }
      });
  }, [visibleEntities, visibleRels, rf, setNodes, queuePositions, scopeKey, toast, layoutKind, qc, modelId, isPhysical, focused, selectedProcesses]);

  // Only membership changes restart layout, never a refetch or a drag.
  const lastFocus = useRef('');
  useLayoutEffect(() => {
    if (lastFocus.current === focusKey) return;
    lastFocus.current = focusKey;
    ++layoutSeq.current;
    layoutRun.current = 0;
    setLayoutBusy(false);
    focusPos.current.clear();
    stopAnim();
    gather.current = { orig: new Map(), pos: new Map() };
    setGatheredCount(0);
    keptFor.current = null;
    setSelection(null);
    setSelectedKey('');
    setNodes(ns => withSelected(ns, new Set()));
    fitted.current = focused;
    if (focused) runAutoLayout('constellation', true);
    else setProcessKeys(null);
  }, [focusKey, focused, runAutoLayout, setNodes]);

  const saveFocus = async (name?: string) => {
    if (!focused || !visibleEntities.length || savingFocus || layoutBusy) return false;
    const positions = visibleEntities.map(e => {
      const p = focusPos.current.get(e.id) ?? e;
      return { entityId: e.id, x: Math.round(p.x), y: Math.round(p.y) };
    });
    setSavingFocus(true);
    let created: number | undefined;
    try {
      if (name) {
        const view = await createView(diagramId, { name, entityIds: positions.map(p => p.entityId) });
        created = view.id;
        await saveDiagramLayout(diagramId, { viewId: view.id, positions });
      } else {
        await flushLayoutNow();
        await saveDiagramLayout(diagramId, { positions, ...(viewId ? {viewId} : subId ? {submodelId: subId} : {}) });
        if (lastFocus.current === focusKey) {
          positions.forEach(({entityId, x, y}) => localPos.current.set(entityId, {x,y}));
          setProcessKeys(null);
        }
      }
      toast({ title: name ? `View saved: ${name}` : 'Layout kept', description: name ? 'Open it under Views in the explorer.' : 'Saved the focused positions in this scope.' });
      return true;
    } catch (error) {
      toast({ title: created ? 'View created, but its layout could not be saved' : 'Could not save layout', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
      return false;
    } finally {
      setSavingFocus(false);
      qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
      if (created) qc.invalidateQueries({ queryKey: getListModelViewsQueryKey(modelId) });
    }
  };

  // ---- "selected only": related tables gather around the selection (temporary, not saved unless kept) ----
  const animateTo = useCallback((targets: Map<number, Pt>) => {
    // a move still under way finishes at its own target unless the new one takes the table elsewhere
    const all = new Map(anim.current.targets);
    targets.forEach((p, id) => all.set(id, p));
    const from = new Map<number, Pt>();
    rf.getNodes().forEach((n) => {
      const id = Number(n.id);
      const to = all.get(id);
      if (!to) return;
      if (Math.abs(to.x - n.position.x) < 0.5 && Math.abs(to.y - n.position.y) < 0.5) all.delete(id);
      else from.set(id, { ...n.position });
    });
    if (!from.size) { anim.current = { run: anim.current.run + 1, targets: new Map() }; return; }
    const run = anim.current.run + 1;
    anim.current = { run, targets: all };
    const t0 = performance.now(), D = 340;
    const step = (now: number) => {
      if (anim.current.run !== run) return;
      const k = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - k, 3);
      setNodes((ns) => ns.map((n) => {
        const id = Number(n.id);
        const to = all.get(id), f = from.get(id);
        if (!to || !f) return n;
        return { ...n, position: k >= 1 ? to : { x: f.x + (to.x - f.x) * e, y: f.y + (to.y - f.y) * e } };
      }));
      if (k < 1) requestAnimationFrame(step);
      else anim.current = { run, targets: new Map() };
    };
    requestAnimationFrame(step);
  }, [rf, setNodes]);

  // tables related to the selection; the arrangement is worked out again only when this set (or the selection) changes,
  // not on every refresh of the diagram
  const relatedKey = useMemo(() => {
    if (relMode !== "selected" || !selectedTablesKey) return "";
    const sel = new Set(selectedTablesKey.split(",").map(Number));
    const related = new Set<number>();
    visibleRels.forEach((r) => {
      if (sel.has(r.parentEntityId)) related.add(r.childEntityId);
      if (sel.has(r.childEntityId)) related.add(r.parentEntityId);
    });
    return [...related].sort((a, b) => a - b).join(",");
  }, [relMode, selectedTablesKey, visibleRels]);
  const visibleEntitiesRef = useRef(visibleEntities);
  visibleEntitiesRef.current = visibleEntities;
  useEffect(() => {
    const g = gather.current;
    const sel = new Set(selectedTablesKey ? selectedTablesKey.split(",").map(Number) : []);
    const gatherKey = `${subId}|${selectedTablesKey}`;
    if (keptFor.current !== null && keptFor.current !== gatherKey) keptFor.current = null;
    if (focused || relMode !== "selected" || !sel.size || layoutBusy || keptFor.current === gatherKey) {
      if (relMode !== "selected") keptFor.current = null;
      // leaving the mode (or clearing the selection) puts tables back where they were
      if (g.orig.size) {
        const back = new Map(g.orig);
        gather.current = { orig: new Map(), pos: new Map() };
        setGatheredCount(0);
        animateTo(back);
      }
      return;
    }
    const related = new Set(relatedKey ? relatedKey.split(",").map(Number) : []);
    const full = detailAt(rf.getZoom()) === "full";
    const byId = new Map(visibleEntitiesRef.current.map((e) => [e.id, e]));
    const expanded = canvas.get().expanded;
    // every table at its usual spot; a selected table that was gathered earlier stays where it now is
    const rects = new Map<number, Rect>();
    rf.getNodes().forEach((n) => {
      const id = Number(n.id);
      const e = byId.get(id);
      if (!e) return;
      const p = sel.has(id) ? g.pos.get(id) ?? n.position : g.orig.get(id) ?? anim.current.targets.get(id) ?? n.position;
      const size = full && n.measured?.width && n.measured.height ? { w: n.measured.width, h: n.measured.height } : { w: NODE_W, h: fullHeight(e, expanded.has(id)) };
      rects.set(id, { x: p.x, y: p.y, ...size });
    });
    const moves = gatherRelated(sel, related, rects);
    const orig = new Map<number, Pt>();
    const pos = new Map<number, Pt>();
    const targets = new Map<number, Pt>();
    moves.forEach((p, id) => {
      const r = rects.get(id)!;
      orig.set(id, g.orig.get(id) ?? { x: r.x, y: r.y });
      pos.set(id, p);
      targets.set(id, p);
    });
    g.orig.forEach((o, id) => {
      if (moves.has(id)) return;
      if (sel.has(id)) { orig.set(id, o); pos.set(id, g.pos.get(id) ?? o); return; }
      targets.set(id, o);
    });
    gather.current = { orig, pos };
    setGatheredCount(pos.size);
    animateTo(targets);
  }, [relMode, selectedTablesKey, relatedKey, subId, layoutBusy, rf, canvas, animateTo, focused]);

  /** Save the gathered arrangement as the diagram's layout. */
  const keepArrangement = useCallback(() => {
    const g = gather.current;
    queuePositions([...g.pos].map(([id, p]) => ({ id, ...p })));
    keptFor.current = `${subIdRef.current}|${selectedTablesKeyRef.current}`;
    gather.current = { orig: new Map(), pos: new Map() };
    setGatheredCount(0);
    toast({ title: "Arrangement kept", description: "The tables stay where they are now." });
  }, [queuePositions, toast]);

  const focusEntity = useCallback((id: number) => {
    const n = rf.getNode(String(id));
    if (!n) return;
    rf.setCenter(n.position.x + (n.measured?.width ?? NODE_W) / 2, n.position.y + (n.measured?.height ?? 80) / 2, { zoom: Math.max(rf.getZoom(), 0.9), duration: 300 });
    setNodes((ns) => withSelected(ns, new Set([String(id)])));
  }, [rf, setNodes]);

  /** Select from anywhere (canvas, explorer, properties, findings): the canvas highlights the same table. */
  const select = useCallback((s: Selection) => {
    setSelection(s);
    const id = s?.type === "entity" ? s.id : s?.type === "attribute" ? s.entityId : null;
    setNodes((ns) => withSelected(ns, new Set(id == null ? [] : [String(id)])));
  }, [setNodes]);

  const addEntity = useCallback(() => {
    const vp = rf.getViewport();
    const el = document.querySelector(".react-flow") as HTMLElement | null;
    const w = el?.clientWidth ?? 800, h = el?.clientHeight ?? 600;
    const x = Math.round((w / 2 - vp.x) / vp.zoom - NODE_W / 2), y = Math.round((h / 2 - vp.y) / vp.zoom - 40);
    const base = isPhysical ? "new_table" : "NewEntity";
    let i = entities.length + 1;
    while (entities.some((e) => e.name === `${base}${i}`)) i++;
    ops.createEntity({ name: `${base}${i}`, x, y, role: "entity", submodelId: subId, viewId }, (id) => setSelection({ type: "entity", id }));
  }, [rf, entities, isPhysical, ops, subId, viewId]);

  const newSubmodel = useCallback((parentId: number | null) => {
    const ids = rf.getNodes().filter((n) => n.selected).map((n) => Number(n.id));
    if (!ids.length && selection?.type === "entity") ids.push(selection.id);
    let i = submodels.length + 1;
    while (submodels.some((x) => x.name === `Submodel ${i}`)) i++;
    ops.createSubmodel({ name: `Submodel ${i}`, entityIds: ids, parentId }, (id) => {
      setActiveSubmodel(id);
      toast({ title: `Submodel ${i} created`, description: ids.length ? `${ids.length} entities added. Double-click it in the explorer to rename.` : "It is empty. Add entities from their properties, or press N to create one here." });
    });
  }, [rf, selection, submodels, ops, setActiveSubmodel, toast]);

  const undoMutate = useRef(undo.mutate);
  undoMutate.current = undo.mutate;
  const doUndo = useCallback(() => {
    undoMutate.current({ diagramId }, {
      onSuccess: () => { invalidate(); localPos.current.clear(); },
      onError: (e) => toast({ title: "Nothing to undo", description: (e as { data?: { error?: string } }).data?.error }),
    });
  }, [diagramId, invalidate, toast]);

  const confirm = useCallback((message: string, action: () => void) => setConfirmState({ message, action }), []);

  const subById = useMemo(() => new Map(submodels.map((x) => [x.id, x])), [submodels]);
  /** Path from the top level down to a submodel, inclusive. */
  const pathTo = useCallback((id: number) => {
    const out: number[] = [];
    let cur: number | null | undefined = id;
    while (cur != null && !out.includes(cur)) { out.unshift(cur); cur = subById.get(cur)?.parentId; }
    return out;
  }, [subById]);
  const dropOnSubmodel = useCallback((targetId: number | null, ids: number[]) => {
    if (!ids.length) return;
    const n = ids.length === 1 ? entities.find((e) => e.id === ids[0])?.name ?? "1 table" : `${ids.length} ${isPhysical ? "tables" : "entities"}`;
    const active = activeSubmodel?.id ?? null;
    if (targetId === active) return;
    // Dropping on a parent (or the main diagram) of the open submodel takes the tables out of the branch below that parent.
    const path = active != null ? pathTo(active) : [];
    const at = targetId == null ? -1 : path.indexOf(targetId);
    if (active != null && (targetId == null || at >= 0)) {
      const child = path[at + 1]!;
      const childName = subById.get(child)?.name ?? "submodel";
      ops.updateSubmodel(child, { removeEntityIds: ids }, () => toast({ title: `Removed ${n} from ${childName}`, description: targetId == null ? "They stay in the main diagram." : `They stay in ${subById.get(targetId)?.name}.` }));
      return;
    }
    if (targetId == null) return; // already in the main diagram
    const t = subById.get(targetId);
    ops.updateSubmodel(targetId, { addEntityIds: ids }, () => toast({ title: `Moved ${n} to ${t?.name ?? "submodel"}`, description: t?.parentId != null ? `Also added to its parent submodels; removed from ${t.name}'s siblings.` : "Removed from its sibling submodels, if any." }));
  }, [entities, isPhysical, activeSubmodel, pathTo, subById, ops, toast]);
  const noun = isPhysical ? "tables" : "entities";
  const viewById = useMemo(() => new Map(views.map((x) => [x.id, x])), [views]);
  const addToView = useCallback((vid: number, ids: number[]) => {
    if (!ids.length) return;
    const v = viewById.get(vid);
    const have = new Set(v?.members.map((m) => m.entityId));
    const fresh = ids.filter((x) => !have.has(x)).length;
    ops.updateView(vid, { addEntityIds: ids }, () => toast({
      title: fresh ? `Added ${fresh} ${fresh === 1 ? (isPhysical ? "table" : "entity") : noun} to view ${v?.name ?? ""}` : `Already in view ${v?.name ?? ""}`,
      description: "They also stay in every other view and submodel they are in.",
    }));
  }, [viewById, ops, toast, isPhysical, noun]);
  const newView = useCallback((parentId: number | null, ids: number[]) => {
    let i = views.length + 1;
    while (views.some((x) => x.name === `View ${i}`)) i++;
    ops.createView({ name: `View ${i}`, entityIds: ids, parentId }, (id) => {
      setActiveView(id);
      toast({ title: `View ${i} created`, description: ids.length ? `${ids.length} ${noun} added. Double-click it in the explorer to rename.` : `It is empty. Drag ${noun} onto it in the explorer, or press N to create one here.` });
    });
  }, [views, ops, setActiveView, toast, noun]);
  const expandViewTables = useCallback((vid: number, mode: "related" | "feeders", ids?: number[]) => {
    ops.expandView(vid, { mode, entityIds: ids?.length ? ids : undefined }, (r) => {
      const n = r.addedEntityIds.length;
      const what = mode === "related" ? "related" : "feeder";
      toast({ title: n ? `Added ${n} ${what} ${n === 1 ? (isPhysical ? "table" : "entity") : noun} to ${r.view.name}` : `No more ${what} ${noun} to add`, description: n ? (mode === "feeders" ? "Feeder tables are placed to the left, one column per layer back. Press L to tidy the layout." : "Placed beside the view's tables. Press L to tidy the layout.") : undefined });
    });
  }, [ops, toast, isPhysical, noun]);
  dropRef.current = (t, ids) => {
    if (typeof t === "string" && t.startsWith("v")) addToView(Number(t.slice(1)), ids);
    else dropOnSubmodel(t === "main" ? null : (t as number), ids);
  };

  const selectNodes = useCallback((ids: number[]) => {
    setNodes((ns) => withSelected(ns, new Set(ids.map(String))));
    setSelection(ids.length === 1 ? { type: "entity", id: ids[0]! } : null);
  }, [setNodes]);
  const [copyIds, setCopyIds] = useState<number[] | null>(null);

  const deleteSelection = useCallback(() => {
    const selNodes = rf.getNodes().filter((n) => n.selected);
    const entityIds = selNodes.length > 1 ? selNodes.map((n) => Number(n.id)) : selection?.type === "entity" ? [selection.id] : [];
    if (entityIds.length) {
      const label = entityIds.length > 1 ? `${entityIds.length} entities` : entities.find((x) => x.id === entityIds[0])?.name ?? "entity";
      const del = () => { entityIds.forEach((id) => ops.deleteEntity(id)); setSelection(null); };
      if (activeView) {
        setConfirmState({
          message: `Remove ${label} from view ${activeView.name}, or delete from the whole model?`,
          label: "Delete from model",
          action: del,
          alt: { label: "Remove from view", action: () => { ops.updateView(activeView.id, { removeEntityIds: entityIds }); setSelection(null); } },
        });
      } else if (activeSubmodel) {
        setConfirmState({
          message: `Remove ${label} from submodel ${activeSubmodel.name}, or delete from the whole model?`,
          label: "Delete from model",
          action: del,
          alt: { label: "Remove from submodel", action: () => { ops.updateSubmodel(activeSubmodel.id, { removeEntityIds: entityIds }); setSelection(null); } },
        });
      } else confirm(`Delete ${label}${entityIds.length > 1 ? " and their relationships" : ""}?`, del);
      return;
    }
    if (!selection) return;
    if (selection.type === "attribute") confirm("Delete this attribute?", () => ops.deleteAttribute(selection.id, () => setSelection({ type: "entity", id: selection.entityId })));
    if (selection.type === "relationship") confirm("Delete this relationship?", () => ops.deleteRelationship(selection.id, () => setSelection(null)));
  }, [rf, selection, entities, ops, confirm, activeSubmodel, activeView]);

  // keyboard
  const keyRef = useRef({ addEntity, runAutoLayout, doUndo, deleteSelection, rf });
  keyRef.current = { addEntity, runAutoLayout, doUndo, deleteSelection, rf };
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, select, [contenteditable], [role=dialog]")) return;
      const k = keyRef.current;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); k.doUndo(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "n" || e.key === "N") { e.preventDefault(); k.addEntity(); }
      else if (e.key === "r" || e.key === "R") { e.preventDefault(); setRelDialog(true); }
      else if (e.key === "l" || e.key === "L") k.runAutoLayout(); // repeats the last layout chosen
      else if (e.key === "f" || e.key === "F") k.rf.fitView({ padding: 0.12, duration: 250 });
      else if (e.key === "Delete" || e.key === "Backspace") k.deleteSelection();
      else if (e.key === "Escape") { setSelection(null); k.rf.setNodes((ns) => withSelected(ns, new Set())); }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  const onConnectEnd: OnConnectEnd = useCallback((event, state) => {
    const from = state.fromNode?.id;
    const pt = "changedTouches" in event ? event.changedTouches[0] : event;
    const el = document.elementFromPoint(pt.clientX, pt.clientY)?.closest(".react-flow__node") as HTMLElement | null;
    const to = state.toNode?.id ?? el?.dataset.id;
    if (!from || !to) return;
    ops.createRelationship({ parentEntityId: Number(from), childEntityId: Number(to), identifying: false, cardinality: "zero-or-more", parentOptional: false }, (id) => setSelection({ type: "relationship", id }));
  }, [ops]);

  const onNodeClick: NodeMouseHandler = useCallback((e, n) => { if (!(e.shiftKey || e.metaKey || e.ctrlKey)) setSelection({ type: "entity", id: Number(n.id) }); }, []);
  const onEdgeClick: EdgeMouseHandler = useCallback((_, ed) => setSelection({ type: "relationship", id: Number(ed.id) }), []);

  const typeSuggestions = useMemo(() => {
    const fromTarget = targetQ.data?.typeMappings.map((m) => m.physicalType) ?? [];
    const fromModel = entities.flatMap((e) => e.attributes.map((a) => a.dataType));
    const logical = ["Integer", "BigInteger", "String(50)", "String(100)", "String(255)", "Text", "Decimal(12,2)", "Date", "DateTime", "Boolean", "UUID"];
    return Array.from(new Set([...(isPhysical ? fromTarget : logical), ...fromModel])).slice(0, 80);
  }, [targetQ.data, entities, isPhysical]);

  const targetFamily = isPhysical ? (targetQ.data?.family ?? null) : null;

  const drift = useDrift(d?.diagram, modelQ.data?.diagrams ?? NO_DIAGRAMS, diagramQ.dataUpdatedAt);
  const openCompare = useCallback(
    (physicalDiagramId: number, entityId: number) => nav(`/models/${modelId}/compare/${physicalDiagramId}?${isPhysical ? "pe" : "le"}=${entityId}`),
    [nav, modelId, isPhysical],
  );
  const modelLabel = isPhysical ? `Physical model · ${d?.diagram.targetName ?? d?.diagram.name ?? ""}${medallion ? " (medallion)" : ""}` : "Logical model";

  const ctx: WbCtx = useMemo(
    () => ({ views, activeView, setActiveView, modelLabel, addToView, newView, expandView: expandViewTables, medallion, deleteSelected: deleteSelection, selectedIds, selectedTables, selectNodes, dropOnSubmodel, copyToDiagram: setCopyIds, dropHover, askArchitect, architectBusy, setArchitectBusy, diagramId, isPhysical, selection, select, findingsByEntity, findingsByAttr, manual, ops, confirm, focusEntity, typeSuggestions, targetFamily, modelId, domains, submodels, activeSubmodel, setActiveSubmodel, openDomain: setDomainEdit, drift, openCompare }),
    [views, activeView, setActiveView, modelLabel, addToView, newView, expandViewTables, medallion, deleteSelection, selectedIds, selectedTables, selectNodes, dropOnSubmodel, dropHover, architectBusy, diagramId, isPhysical, selection, select, findingsByEntity, findingsByAttr, manual, ops, confirm, focusEntity, typeSuggestions, targetFamily, modelId, domains, submodels, activeSubmodel, setActiveSubmodel, drift, openCompare],
  );
  const selectedCount = selectedIds.length;

  // The diagram's tables and columns read from the canvas store, so they redraw only when their own slice changes.
  useLayoutEffect(() => {
    canvas.set({ modelId, isPhysical, selection, findingsByEntity, findingsByAttr, manual, drift });
  }, [canvas, modelId, isPhysical, selection, findingsByEntity, findingsByAttr, manual, drift]);
  const canvasRefs = useRef({ select, ops, openCompare });
  canvasRefs.current = { select, ops, openCompare };
  const canvasActions = useMemo<CanvasActions>(() => ({
    select: (s) => canvasRefs.current.select(s),
    openCompare: (pd, eid) => canvasRefs.current.openCompare(pd, eid),
    addAttribute: (entityId, count) => {
      const phys = canvas.get().isPhysical;
      canvasRefs.current.ops.createAttribute(entityId, { name: `new_column_${count + 1}`, dataType: phys ? "varchar(100)" : "String(100)", nullable: true, ordinal: count + 1 }, (id) => canvasRefs.current.select({ type: "attribute", id, entityId }));
    },
    toggleExpanded: (entityId) => {
      const next = new Set(canvas.get().expanded);
      if (next.has(entityId)) next.delete(entityId); else next.add(entityId);
      canvas.set({ expanded: next });
    },
  }), [canvas]);

  const bigCanvas = visibleEntities.length > MINIMAP_MAX;
  const [mapChoice, setMapChoice] = useState<boolean | null>(null);
  const showMap = mapChoice ?? !bigCanvas;
  const onPaneClick = useCallback(() => setSelection(null), []);

  if (diagramQ.isLoading) {
    return <div className="h-full p-3 grid grid-cols-[220px_1fr_300px] gap-3"><Skeleton className="h-full" /><Skeleton className="h-full" /><Skeleton className="h-full" /></div>;
  }
  if (!d) {
    return <div className="p-6">Diagram not available. <button className="text-primary underline" onClick={() => diagramQ.refetch()}>Retry</button> or <Link href={`/models/${modelId}`} className="underline">back to model</Link></div>;
  }

  const diagrams = modelQ.data?.diagrams ?? [];
  const openFindings = findingsQ.data?.filter((f) => f.status === "open").length ?? 0;

  return (
    <WorkbenchContext.Provider value={ctx}>
     <CanvasStoreContext.Provider value={canvas}>
     <CanvasActionsContext.Provider value={canvasActions}>
      <div className="h-full flex flex-col">
        {/* title + diagram tabs */}
        <div className="h-9 flex items-stretch border-b bg-card/70 shrink-0">
          <div className="flex items-center gap-1 px-3 text-[12px] min-w-0">
            <Link href={`/models/${modelId}`} className="text-muted-foreground hover:text-foreground truncate max-w-[180px]" data-testid="link-breadcrumb-model">{modelQ.data?.name ?? "Model"}</Link>
            <ChevronRight className="w-3 h-3 text-muted-foreground" />
            {renaming ? (
              <input autoFocus defaultValue={d.diagram.name} className="h-6 px-1 border border-primary bg-card font-cond font-semibold text-[13px] outline-none" data-testid="input-rename-diagram"
                onBlur={(e) => { const v = e.target.value.trim(); setRenaming(false); if (v && v !== d.diagram.name) updateDiagram.mutate({ diagramId, data: { name: v } }, { onSuccess: invalidate }); }}
                onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setRenaming(false); }} />
            ) : (
              <span className="font-cond font-semibold text-[13.5px] truncate cursor-text" onDoubleClick={() => setRenaming(true)} title="Double-click to rename" data-testid="text-diagram-name">{d.diagram.name}</span>
            )}
          </div>
          <div className="flex items-end ml-4 gap-px overflow-x-auto">
            {diagrams.map((x) => {
              const active = x.id === diagramId;
              return (
                <Link key={x.id} href={`/models/${modelId}/diagrams/${x.id}`} data-testid={`tab-diagram-${x.id}`}
                  className={`h-7 px-3 flex items-center gap-1.5 text-[11.5px] border border-b-0 rounded-t-[3px] whitespace-nowrap ${active ? "bg-background border-border font-semibold -mb-px" : "border-transparent text-muted-foreground hover:text-foreground hover:bg-secondary/60"}`}>
                  <span className={`font-mono text-[9px] uppercase tracking-wider ${x.kind === "logical" ? "" : "text-primary"}`}>{x.kind === "logical" ? "Logical" : "Physical"}</span>
                  {x.kind === "physical" && <span>{x.targetName}</span>}
                  {x.status === "converting" && <span className="w-1.5 h-1.5 rounded-full bg-[hsl(var(--amber))] pulse-dot" />}
                  {x.status === "failed" && <AlertOctagon className="w-3 h-3 text-destructive" />}
                  {x.kind === "physical" && !!x.outOfSyncCount && (
                    <span title={`${x.outOfSyncCount} logical change${x.outOfSyncCount === 1 ? "" : "s"} not yet in this physical model`} className="min-w-[16px] h-4 px-1 rounded-full bg-[hsl(var(--amber))] text-white font-mono text-[9.5px] leading-4 text-center" data-testid={`badge-out-of-sync-${x.id}`}>{x.outOfSyncCount}</span>
                  )}
                </Link>
              );
            })}
            <button onClick={() => setGenOpen(true)} className="h-7 px-2 text-muted-foreground hover:text-primary" title="Generate physical model" data-testid="button-tab-generate"><Plus className="w-3.5 h-3.5" /></button>
          </div>
          <div className="ml-auto flex items-center gap-2 px-3 shrink-0">
            {focused && !panelOpen && <button className="text-xs text-primary hover:underline" onClick={() => setProcessKeys(null)}>Show all tables</button>}
            <PaneMenu panes={panes} />
            {(review.armed || review.reviewing) && (
              <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground" data-testid="status-reviewing">
                <Eye className={`w-3.5 h-3.5 ${review.reviewing ? "text-primary pulse-dot" : ""}`} />
                {review.reviewing ? "Architect is reviewing" : "Review queued"}
              </span>
            )}
            {review.failure && !review.reviewing && !review.armed && (
              <span className="flex items-center gap-1.5 text-[11px] text-destructive max-w-[420px]" title={review.failure} data-testid="status-review-failed">
                <AlertOctagon className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{review.failure}</span>
                <button className="underline shrink-0" onClick={review.retry} data-testid="button-review-retry">Retry</button>
                <button className="shrink-0 text-muted-foreground hover:text-foreground" onClick={review.clearFailure} title="Dismiss"><X className="w-3 h-3" /></button>
              </span>
            )}
            {isPhysical && <button onClick={() => setDelDiagram(true)} className="text-muted-foreground hover:text-destructive" title="Delete this physical diagram" data-testid="button-delete-diagram"><Trash2 className="w-3.5 h-3.5" /></button>}
          </div>
        </div>

        {/* toolbar */}
        <div className="h-8 flex items-center gap-0.5 px-2 border-b shrink-0 bg-background">
          <ToolBtn onClick={addEntity} title="New entity (N)" testId="button-add-entity" disabled={status !== "ready"}><Plus className="w-3.5 h-3.5" />{isPhysical ? "Table" : "Entity"}</ToolBtn>
          <ToolBtn onClick={() => setRelDialog(true)} title="New relationship (R) or drag from an entity's right edge" testId="button-add-relationship" disabled={entities.length < 1}><GitBranch className="w-3.5 h-3.5" />Relationship</ToolBtn>
          <span className="w-px h-4 bg-border mx-1" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={layoutBusy}>
              <button title={layoutBusy ? "Laying out the diagram…" : "Choose a layout (L repeats the last one)"} data-testid="button-auto-layout" disabled={layoutBusy} className="h-6 px-1.5 rounded-[2px] flex items-center gap-1 text-[11.5px] text-foreground/80 hover:bg-secondary hover:text-foreground disabled:opacity-35">
                {layoutBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <LayoutGrid className="w-3.5 h-3.5" />}{layoutBusy ? "Laying out…" : "Layout"}
                {!layoutBusy && <ChevronDown className="w-3 h-3 opacity-60" />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-72">
              <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">Lay out {activeSubmodel ? `submodel ${activeSubmodel.name}` : "the diagram"} · L repeats the last one</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {LAYOUT_KINDS.map((k) => (
                <DropdownMenuItem key={k.kind} onSelect={() => runAutoLayout(k.kind)} data-testid={`menu-layout-${k.kind}`} className="items-start gap-2">
                  <Check className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${layoutKind === k.kind ? "text-primary" : "invisible"}`} />
                  <span className="flex flex-col">
                    <span className="text-[12px]">{k.label}</span>
                    <span className="text-[10.5px] text-muted-foreground leading-snug">{k.hint}</span>
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <ToolBtn onClick={() => rf.fitView({ padding: 0.12, duration: 250 })} title="Fit (F)" testId="button-fit"><Maximize className="w-3.5 h-3.5" /></ToolBtn>
          <ToolBtn onClick={() => rf.zoomIn({ duration: 150 })} title="Zoom in" testId="button-zoom-in"><ZoomIn className="w-3.5 h-3.5" /></ToolBtn>
          <ToolBtn onClick={() => rf.zoomOut({ duration: 150 })} title="Zoom out" testId="button-zoom-out"><ZoomOut className="w-3.5 h-3.5" /></ToolBtn>
          <ToolBtn onClick={() => setMapChoice(!showMap)} title={showMap ? "Hide the overview map" : bigCanvas ? "Show the overview map (hidden by default on large diagrams)" : "Show the overview map"} testId="button-toggle-minimap">
            <MapIcon className={`w-3.5 h-3.5 ${showMap ? "text-primary" : ""}`} />
          </ToolBtn>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button title="Which relationship lines show" data-testid="button-rel-mode" className="h-6 px-1.5 rounded-[2px] flex items-center gap-1 text-[11.5px] text-foreground/80 hover:bg-secondary hover:text-foreground">
                <Spline className={`w-3.5 h-3.5 ${relMode !== "all" ? "text-primary" : ""}`} />
                Lines: <span data-testid="text-rel-mode">{relMode === "all" ? "all" : relMode === "visible" ? "visible tables" : relMode === "selected" ? "selected" : "hidden"}</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[260px]">
              <DropdownMenuRadioGroup value={relMode} onValueChange={(v) => setRelMode(v as RelMode)}>
                {REL_MODES.map((m) => (
                  <DropdownMenuRadioItem key={m.mode} value={m.mode} className="text-[12px] flex-col items-start" data-testid={`menu-rel-mode-${m.mode}`}>
                    <span>{m.label}</span>
                    <span className="text-[10.5px] text-muted-foreground">{m.hint}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="w-px h-4 bg-border mx-1" />
          <ToolBtn onClick={doUndo} title="Undo (Ctrl Z)" testId="button-undo" disabled={undo.isPending}><Undo2 className="w-3.5 h-3.5" />Undo</ToolBtn>
          <ToolBtn onClick={() => setVersionsOpen(true)} title="Save a version of this diagram, or go back to one" testId="button-versions"><HistoryIcon className="w-3.5 h-3.5" />Versions</ToolBtn>
          {isPhysical && d.diagram.sourceDiagramId && (
            <ToolBtn onClick={() => nav(`/models/${modelId}/compare/${diagramId}`)} title="Compare with the logical model and push or pull changes" testId="button-compare" disabled={status !== "ready"}>
              <ArrowLeftRight className="w-3.5 h-3.5 text-primary" />Compare
              {!!d.diagram.outOfSyncCount && <span className="ml-0.5 font-mono text-[10px] text-[hsl(var(--amber))]">{d.diagram.outOfSyncCount}</span>}
            </ToolBtn>
          )}
          <span className="w-px h-4 bg-border mx-1" />
          <ExportMenu
            diagramId={diagramId}
            kind={d.diagram.kind}
            targetId={d.diagram.targetId}
            designStyle={d.diagram.designStyle}
            disabled={!entities.length || status === "converting"}
            scope={activeView ? { label: `View ${activeView.name} (${scopedEntities.length} ${isPhysical ? "tables" : "entities"})`, viewId: activeView.id } : activeSubmodel ? { label: `${activeSubmodel.layer ? "Layer" : "Submodel"} ${activeSubmodel.name} (${scopedEntities.length} ${isPhysical ? "tables" : "entities"})`, submodelId: activeSubmodel.id } : { label: `Whole diagram (${entities.length} ${isPhysical ? "tables" : "entities"})` }}
          />
          {!isPhysical && <ToolBtn onClick={() => setGenOpen(true)} title="Generate physical model" testId="button-toolbar-generate"><Wand2 className="w-3.5 h-3.5 text-primary" />Generate physical</ToolBtn>}
          <div className="ml-auto flex items-center gap-3 font-mono text-[10.5px] text-muted-foreground">
            {ops.pending && <span className="pulse-dot">saving</span>}
            <span>{isPhysical ? `${d.diagram.targetName ?? "physical"}` : "logical"}</span>
            {!isPhysical && <StyleBadge style={d.diagram.designStyle} />}
            <span>{scope || focused ? `${visibleEntities.length}/${entities.length}` : entities.length} {isPhysical ? "tables" : "entities"}</span>
            <span>{relationships.length} rels</span>
            <span className={openFindings ? "text-primary" : ""}>{openFindings} findings</span>
          </div>
        </div>

        <PaneWorkspace panes={panes}
          titles={{
            processes: focused ? `Processes (${selectedProcesses.length})` : 'Processes',
            properties: selection?.type === 'entity' ? 'Entity' : selection?.type === 'attribute' ? 'Attribute' : selection?.type === 'relationship' ? 'Relationship' : 'Properties',
            chat: `AI chat · ${d.diagram.targetName?.split(' (')[0] ?? 'Modeling'} architect`,
          }}
          add={<button onClick={addEntity} className="p-1 hover:text-primary" title="New entity (N)" data-testid="button-explorer-add-entity"><Plus size={14} /></button>}
          content={{
            processes: (
              <ProcessPanel key={`${diagramId}:${scopeKey}`}
                loading={design.isLoading} error={design.isError} retry={() => design.refetch()}
                empty={!design.data?.busMatrix.rows.length ? 'No bus matrix is available for this model.' : scope ? 'No matching facts in this scope. Open the whole diagram or another scope.' : 'No facts match the logical bus matrix.'}
                processes={processes} selected={selectedProcesses} focused={focused} change={setProcessKeys} count={visibleEntities.length}
                busy={layoutBusy || savingFocus} save={saveFocus} />
            ),
            explorer: <ExplorerM entities={entities} relationships={relationships} onNewSubmodel={newSubmodel} />,
            properties: <PropertiesM entities={entities} relationships={relationships} />,
            chat: <ArchitectPanelM visible={panes.open('chat')} reveal={() => panes.show('chat')} entities={entities} reviewing={review.reviewing} onApplied={invalidate} />,
            decisions: <Decisions visible={panes.open('decisions')} />,
          }}>
              <ResizablePanelGroup direction="vertical" autoSaveId="da-wb-v">
                <ResizablePanel defaultSize={70} minSize={25}>
                  <div className="relative h-full" style={{ background: "hsl(42 30% 96%)" }}>
                    {status === "updating" && (
                      <div className="absolute top-2 left-1/2 -translate-x-1/2 z-20 w-[440px]" data-testid="status-updating">
                        {runningJob?.kind === "update" ? (
                          <div className="bg-card border rounded-sm px-3 py-2 shadow-sm">
                            <div className="text-[12px] mb-1">The architect is bringing in changes from the logical model</div>
                            <JobRunning job={runningJob} onStop={() => jobAct.stop(runningJob.id)} busy={jobAct.busy} />
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 bg-card border rounded-sm px-3 py-1.5 text-[12px] shadow-sm">
                            <span className="w-1.5 h-1.5 rounded-full bg-[hsl(var(--amber))] pulse-dot" />
                            {d.diagram.statusMessage ?? "The architect is bringing in changes from the logical model"}
                          </div>
                        )}
                      </div>
                    )}
                    {status !== "converting" && status !== "updating" && lastJob && lastJob.status !== "running" && (lastJob.kind === "conversion" || lastJob.kind === "update") && (lastJob.status !== "done" || (lastJob.coverage?.left.length ?? 0) > 0) && (
                      <div className="absolute top-2 right-2 z-20 w-[380px] shadow-sm">
                        <JobPanel where={{ diagramId }} kinds={["conversion", "update"]} />
                      </div>
                    )}
                    {status === "converting" ? (
                      <div className="absolute inset-0 grid place-items-center" data-testid="status-converting">
                        <div className="w-[420px]">
                          <div className="eyebrow mb-2">{d.diagram.targetName} architect</div>
                          <div className="font-cond text-[22px] font-semibold leading-tight">Designing the physical model</div>
                          <p className="text-muted-foreground text-[12.5px] mt-1">
                            {d.diagram.architecture === "medallion" ? "Designing bronze, silver and gold layers with their transformations." : "Mapping types, choosing keys, applying platform practices."} Large models are worked through in steps; each finished step is saved, so you can close this page and come back.
                          </p>
                          <div className="relative h-[2px] bg-border overflow-hidden mt-4"><div className="scanbar absolute inset-y-0 w-1/3 bg-primary" /></div>
                          {runningJob?.kind === "conversion" ? (
                            <div className="mt-3"><JobRunning job={runningJob} /></div>
                          ) : (
                            <ConversionProgress startedAt={d.diagram.createdAt} message={d.diagram.statusMessage} />
                          )}
                          <button
                            className="mt-4 h-7 px-3 rounded-sm border text-[12px] hover:border-destructive hover:text-destructive disabled:opacity-50"
                            onClick={() => setConfirmCancel(true)}
                            disabled={cancelConv.isPending}
                            data-testid="button-cancel-conversion"
                          >
                            Stop
                          </button>
                        </div>
                        <AlertDialog open={confirmCancel} onOpenChange={setConfirmCancel}>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>Stop the architect?</AlertDialogTitle>
                            </AlertDialogHeader>
                            <p className="text-[13px] text-muted-foreground">Steps that already finished are kept and put into the physical model; the rest is listed as not converted yet. You can continue later from where it stopped.</p>
                            <AlertDialogFooter>
                              <AlertDialogCancel data-testid="button-cancel-keep">Keep designing</AlertDialogCancel>
                              <AlertDialogAction onClick={(e) => { e.preventDefault(); doCancel(); }} className="bg-destructive text-destructive-foreground hover:bg-destructive/90" data-testid="button-cancel-confirm">
                                Stop and keep what is done
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </div>
                    ) : (status === "failed" || status === "cancelled") && entities.length === 0 ? (
                      <div className="absolute inset-0 grid place-items-center" data-testid={`status-${status}`}>
                        <div className="w-[400px]">
                          {status === "failed" && <AlertOctagon className="w-5 h-5 text-destructive mb-2" />}
                          <div className="font-cond text-[20px] font-semibold">{status === "cancelled" ? "Conversion cancelled" : "Conversion failed"}</div>
                          <p className="text-[12.5px] text-muted-foreground mt-1 whitespace-pre-wrap">{d.diagram.statusMessage ?? "The architect could not complete the design."}</p>
                          <div className="flex gap-2 mt-3">
                            <button className="h-7 px-3 rounded-sm bg-primary text-primary-foreground text-[12px]" onClick={() => setGenOpen(true)} data-testid="button-retry-convert">Try again</button>
                            <Link href="/settings" className="h-7 px-3 rounded-sm border text-[12px] flex items-center">Check AI settings</Link>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <>
                        {medallion && layerSubs.length > 0 && !activeView && (
                          <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10 flex items-stretch h-6 border border-foreground/80 rounded-sm overflow-hidden bg-card text-[11.5px] shadow-sm" data-testid="layer-switcher">
                            <button onClick={() => setActiveSubmodel(null)} className={`px-2.5 ${!activeSubmodel ? "bg-foreground text-background font-semibold" : "hover:bg-secondary"}`} data-testid="button-layer-all">All layers</button>
                            {layerSubs.map((x) => (
                              <button key={x.id} onClick={() => setActiveSubmodel(x.id)} className={`px-2.5 border-l border-foreground/30 flex items-center gap-1.5 ${activeSubmodel?.id === x.id ? "bg-foreground text-background font-semibold" : "hover:bg-secondary"}`} data-testid={`button-layer-${x.layer}`}>
                                <span className={`w-2 h-2 rounded-full ${x.layer === "bronze" ? "bg-[hsl(24_60%_45%)]" : x.layer === "silver" ? "bg-[hsl(220_8%_62%)]" : "bg-[hsl(42_85%_50%)]"}`} />
                                {x.name}<span className="font-mono text-[10px] opacity-60">{x.members.length}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        {activeSubmodel && !activeSubmodel.layer && (
                          <div className="absolute top-2 left-2 z-10 flex items-center gap-1.5 bg-foreground text-background text-[11.5px] pl-2 pr-1 h-6 rounded-sm" data-testid="banner-submodel">
                            <Layers className="w-3 h-3" />
                            <span>Submodel <b className="font-semibold">{activeSubmodel.name}</b></span>
                            <span className="font-mono text-[10px] opacity-70">{visibleEntities.length} of {entities.length}</span>
                            <button onClick={() => setActiveSubmodel(null)} title="Back to the main diagram" className="ml-1 opacity-70 hover:opacity-100" data-testid="button-exit-submodel"><X className="w-3 h-3" /></button>
                          </div>
                        )}
                        {activeView && (
                          <div className="absolute top-2 left-2 z-10 flex items-center gap-1.5 bg-[hsl(var(--teal))] text-white text-[11.5px] pl-2 pr-1 h-6 rounded-sm max-w-[calc(100%-16px)]" data-testid="banner-view">
                            <Eye className="w-3 h-3 shrink-0" />
                            <span className="truncate max-w-[340px]" title={`View ${activeView.name} in ${modelLabel}`}>View <b className="font-semibold">{activeView.name}</b> <span className="opacity-80">in {modelLabel}</span></span>
                            <span className="font-mono text-[10px] opacity-80 shrink-0">{visibleEntities.length} of {entities.length}</span>
                            <span className="w-px h-3.5 bg-white/40 mx-0.5" />
                            <button onClick={() => expandViewTables(activeView.id, "related", selectedIds.length ? selectedIds : selection?.type === "entity" ? [selection.id] : undefined)} title={`Add the ${noun} linked by a relationship to the selected ${noun} (or to every ${isPhysical ? "table" : "entity"} in the view)`} className="flex items-center gap-1 px-1 rounded-[2px] hover:bg-white/20 shrink-0" data-testid="button-view-add-related"><Link2 className="w-3 h-3" />Add related</button>
                            {medallion && <button onClick={() => expandViewTables(activeView.id, "feeders", selectedIds.length ? selectedIds : selection?.type === "entity" ? [selection.id] : undefined)} title="Add the bronze and silver tables that load the selected tables (or every table in the view) through transformations" className="flex items-center gap-1 px-1 rounded-[2px] hover:bg-white/20 shrink-0" data-testid="button-view-add-feeders"><ArrowLeftToLine className="w-3 h-3" />Add feeders</button>}
                            <button onClick={() => setActiveView(null)} title="Back to the main diagram" className="ml-1 opacity-80 hover:opacity-100 shrink-0" data-testid="button-exit-view"><X className="w-3 h-3" /></button>
                          </div>
                        )}
                        {status === "failed" && <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10 bg-destructive text-destructive-foreground text-[11.5px] px-3 py-1 rounded-sm">{d.diagram.statusMessage ?? "Conversion failed"}</div>}
                        <DiagramFlow
                          visibleEntities={visibleEntities}
                          edges={edges}
                          placedAt={placedAt}
                          fitted={fitted}
                          nodesApi={nodesApi}
                          onSelectedKey={setSelectedKey}
                          showMap={showMap}
                          onNodeDragStart={onNodeDragStart}
                          onNodeDrag={onNodeDrag}
                          onNodeDragStop={onNodeDragStop}
                          onNodeClick={onNodeClick}
                          onEdgeClick={onEdgeClick}
                          onPaneClick={onPaneClick}
                          onMoveEnd={computeInView}
                          onConnectEnd={onConnectEnd}
                        />
                        {!focused && activeSubmodel && visibleEntities.length === 0 && entities.length > 0 && (
                          <div className="absolute inset-0 grid place-items-center pointer-events-none">
                            <div className="text-center max-w-[300px]">
                              <div className="font-cond text-[18px] font-semibold">Empty submodel</div>
                              <p className="text-muted-foreground text-[12px]">Drag tables onto this submodel in the explorer (from the main diagram or a parent), or press <kbd className="font-mono border px-1 rounded-sm bg-card">N</kbd> to create one here.</p>
                            </div>
                          </div>
                        )}
                        {!focused && activeView && visibleEntities.length === 0 && entities.length > 0 && (
                          <div className="absolute inset-0 grid place-items-center pointer-events-none">
                            <div className="text-center max-w-[320px]">
                              <div className="font-cond text-[18px] font-semibold">Empty view</div>
                              <p className="text-muted-foreground text-[12px]">Drag {noun} of {isPhysical ? "this physical model" : "the logical model"} onto this view in the explorer, use "Add to view" on selected {noun}, or press <kbd className="font-mono border px-1 rounded-sm bg-card">N</kbd> to create one here. A {isPhysical ? "table" : "entity"} can be in any number of views.</p>
                            </div>
                          </div>
                        )}
                        {entities.length === 0 && (
                          <div className="absolute inset-0 grid place-items-center pointer-events-none">
                            <div className="text-center pointer-events-auto">
                              <div className="font-cond text-[18px] font-semibold">Empty diagram</div>
                              <p className="text-muted-foreground text-[12px] mb-3">Press <kbd className="font-mono border px-1 rounded-sm bg-card">N</kbd> to place the first {isPhysical ? "table" : "entity"}.</p>
                              <button onClick={addEntity} className="h-7 px-3 rounded-sm bg-primary text-primary-foreground text-[12px]" data-testid="button-empty-add-entity">Add {isPhysical ? "table" : "entity"}</button>
                            </div>
                          </div>
                        )}
                        {selectedCount > 1 && <SelectionBar ids={selectedIds} />}
                        {!focused && relMode === "selected" && (gatheredCount > 0 || !selectedTables.length) && (
                          <div className="absolute top-2 right-2 z-10 flex items-center gap-2 bg-card border border-foreground/30 rounded-sm pl-2.5 pr-1 h-7 text-[11.5px] shadow-sm" data-testid="bar-gathered">
                            {!selectedTables.length ? (
                              <span className="text-muted-foreground pr-1.5">Select tables to see their relationships</span>
                            ) : (
                              <>
                                <span>{gatheredCount} related {gatheredCount === 1 ? (isPhysical ? "table" : "entity") : isPhysical ? "tables" : "entities"} moved next to the selection <span className="text-muted-foreground">· not saved</span></span>
                                <button onClick={keepArrangement} className="h-5 px-2 rounded-[2px] bg-primary text-primary-foreground flex items-center gap-1" data-testid="button-keep-arrangement"><Check className="w-3 h-3" />Keep this arrangement</button>
                              </>
                            )}
                          </div>
                        )}
                        {layoutBusy && (
                          <div className="absolute top-10 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 bg-card border rounded-sm px-3 py-1.5 text-[12px] shadow-sm" data-testid="status-layout-busy">
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />Laying out {visibleEntities.length} {isPhysical ? "tables" : "entities"}…
                          </div>
                        )}
                        <div className="absolute left-2 bottom-2 font-mono text-[9.5px] text-muted-foreground bg-card/80 border px-1.5 py-0.5 rounded-sm flex gap-2 pointer-events-none">
                          <span>solid identifying</span><span>dashed non-identifying</span><span>N nullable · NN not null</span>
                        </div>
                      </>
                    )}
                  </div>
                </ResizablePanel>
                <ResizableHandle />
                <ResizablePanel defaultSize={30} minSize={8} className="border-t">
                  <BottomPanelM ready={status === "ready"} onUndo={doUndo} undoing={undo.isPending} medallion={medallion} entities={entities} />
                </ResizablePanel>
              </ResizablePanelGroup>
        </PaneWorkspace>
      </div>

      {relDialog && <RelationshipDialog open={relDialog} onOpenChange={setRelDialog} entities={entities} />}
      <GenerateDialog modelId={modelId} open={genOpen} onOpenChange={setGenOpen} />
      <VersionsDialog open={versionsOpen} onOpenChange={setVersionsOpen} diagramId={diagramId} tableWord={isPhysical ? "tables" : "entities"} ready={status === "ready"} beforeSave={flushLayoutNow} onRestored={afterRestore} />
      <DomainDialog domainId={domainEdit} onClose={() => setDomainEdit(null)} />
      {copyIds && <CopyDialog ids={copyIds} onClose={() => setCopyIds(null)} />}
      <AlertDialog open={!!confirmState} onOpenChange={(o) => !o && setConfirmState(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle className="text-[15px]">{confirmState?.message}</AlertDialogTitle></AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            {confirmState?.alt && <AlertDialogAction className="bg-secondary text-foreground hover:bg-secondary/80" data-testid="button-confirm-alt" onClick={() => { confirmState.alt?.action(); setConfirmState(null); }}>{confirmState.alt.label}</AlertDialogAction>}
            <AlertDialogAction className="bg-destructive text-destructive-foreground" data-testid="button-confirm" onClick={() => { confirmState?.action(); setConfirmState(null); }}>{confirmState?.label ?? "Delete"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={delDiagram} onOpenChange={setDelDiagram}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle className="text-[15px]">Delete physical diagram {d.diagram.name}?</AlertDialogTitle></AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground" data-testid="button-confirm-delete-diagram" onClick={() => deleteDiagram.mutate({ diagramId }, { onSuccess: () => { qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) }); nav(`/models/${modelId}`); } })}>Delete diagram</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
     </CanvasActionsContext.Provider>
     </CanvasStoreContext.Provider>
    </WorkbenchContext.Provider>
  );
}

  function RelationshipDialog({ open, onOpenChange, entities }: { open: boolean; onOpenChange: (o: boolean) => void; entities: Entity[] }) {
    const { selection, select: setSelection, ops } = useWb();
    const sorted = [...entities].sort((a, b) => a.name.localeCompare(b.name));
    const initialParent = selection?.type === "entity" ? selection.id : sorted[0]?.id ?? 0;
    const [parent, setParent] = useState(initialParent);
    const [child, setChild] = useState(sorted.find((e) => e.id !== initialParent)?.id ?? initialParent);
    const [identifying, setIdentifying] = useState(false);
    const [card, setCard] = useState<Cardinality>("zero-or-more");
    const [parentOptional, setParentOptional] = useState(false);
    const [name, setName] = useState("");
    const sel = "w-full h-7 bg-card border rounded-[2px] px-1 text-[12px]";
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle className="font-cond">New relationship</DialogTitle></DialogHeader>
          <div className="grid grid-cols-2 gap-2 text-[12px]">
            <label><span className="eyebrow">Parent</span><select className={sel} value={parent} onChange={(e) => setParent(Number(e.target.value))} data-testid="select-rel-parent">{sorted.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label>
            <label><span className="eyebrow">Child</span><select className={sel} value={child} onChange={(e) => setChild(Number(e.target.value))} data-testid="select-rel-child">{sorted.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label>
            <label><span className="eyebrow">Type</span><select className={sel} value={identifying ? "1" : "0"} onChange={(e) => setIdentifying(e.target.value === "1")} data-testid="select-rel-type"><option value="0">Non-identifying</option><option value="1">Identifying</option></select></label>
            <label><span className="eyebrow">Child cardinality</span><select className={sel} value={card} onChange={(e) => setCard(e.target.value as Cardinality)} data-testid="select-rel-card">{["zero-or-more", "one-or-more", "zero-or-one", "exactly-one"].map((c) => <option key={c} value={c}>{c}</option>)}</select></label>
            <label className="col-span-2"><span className="eyebrow">Verb phrase / name</span><input className={`${sel} font-mono`} value={name} onChange={(e) => setName(e.target.value)} placeholder="optional" data-testid="input-rel-name" /></label>
            <label className="col-span-2 flex items-center gap-2"><input type="checkbox" checked={parentOptional} onChange={(e) => setParentOptional(e.target.checked)} data-testid="checkbox-rel-parent-optional" /> Parent optional (nullable foreign key)</label>
            <p className="col-span-2 text-[11px] text-muted-foreground">The parent's primary key migrates to the child as foreign key columns.</p>
          </div>
          <DialogFooter>
            <button className="h-7 px-3 border rounded-sm text-[12px]" onClick={() => onOpenChange(false)}>Cancel</button>
            <button className="h-7 px-3 rounded-sm bg-primary text-primary-foreground text-[12px] disabled:opacity-40" disabled={!parent || !child || ops.pending} data-testid="button-create-relationship"
              onClick={() => ops.createRelationship({ parentEntityId: parent, childEntityId: child, identifying, cardinality: card, parentOptional, name: name || undefined }, (id) => { setSelection({ type: "relationship", id }); onOpenChange(false); })}>Create</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

export default function WorkbenchPage() {
  return (
    <ReactFlowProvider>
      <Workbench />
    </ReactFlowProvider>
  );
}

/** Elapsed time and the server's latest progress line while a conversion runs. */
function ConversionProgress({ startedAt, message }: { startedAt?: string; message?: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const secs = startedAt ? Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000)) : null;
  const clock = secs == null ? "" : `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  const line = message && !/is designing the physical model/.test(message) ? message : "Planning the design";
  return (
    <div className="mt-2 flex justify-between font-mono text-[10.5px] text-muted-foreground" data-testid="text-conversion-progress">
      <span>{line}</span>
      {clock && <span>{clock} elapsed</span>}
    </div>
  );
}
