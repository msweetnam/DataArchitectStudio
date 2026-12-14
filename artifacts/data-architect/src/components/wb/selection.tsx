import { useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Copy, Eye, EyeOff, FolderInput, FolderMinus, Layers, Link2, ArrowLeftToLine, MessageSquare, Plus, Trash2 } from "lucide-react";
import { useListModels, useGetModel, getGetModelQueryKey, useCopyEntities, getGetDiagramQueryKey } from "@workspace/api-client-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { useWb, apiError } from "./ctx";

/** Submodels in tree order (parents before their children), with nesting depth. */
export function submodelTree<T extends { id: number; parentId?: number | null }>(subs: T[]): { sub: T; depth: number }[] {
  const ids = new Set(subs.map((s) => s.id));
  const out: { sub: T; depth: number }[] = [];
  const walk = (parent: number | null, depth: number) => {
    subs
      .filter((s) => (parent == null ? s.parentId == null || !ids.has(s.parentId) : s.parentId === parent))
      .forEach((s) => { if (out.some((o) => o.sub.id === s.id)) return; out.push({ sub: s, depth }); walk(s.id, depth + 1); });
  };
  walk(null, 0);
  return out;
}

export const LAYER_DOT: Record<string, string> = { bronze: "bg-[hsl(24_60%_45%)]", silver: "bg-[hsl(220_8%_62%)]", gold: "bg-[hsl(42_85%_50%)]" };

/** Submenu items for "Move to submodel": main diagram plus every submodel, indented by depth. */
export function MoveTargets({ ids, onPick }: { ids: number[]; onPick?: () => void }) {
  const { submodels, activeSubmodel, dropOnSubmodel } = useWb();
  return (
    <>
      {activeSubmodel && (
        <DropdownMenuItem onSelect={() => { dropOnSubmodel(null, ids); onPick?.(); }} className="text-[12px]" data-testid="move-target-main">
          <Layers className="w-3 h-3 mr-1.5 opacity-60" />Main diagram <span className="ml-auto text-[10px] text-muted-foreground pl-3">remove from {activeSubmodel.name}</span>
        </DropdownMenuItem>
      )}
      {submodelTree(submodels).map(({ sub, depth }) => (
        <DropdownMenuItem key={sub.id} disabled={sub.id === activeSubmodel?.id} onSelect={() => { dropOnSubmodel(sub.id, ids); onPick?.(); }} className="text-[12px]" style={{ paddingLeft: 8 + depth * 12 }} data-testid={`move-target-${sub.id}`}>
          {sub.layer ? <span className={`w-2 h-2 rounded-full mr-1.5 ${LAYER_DOT[sub.layer]}`} /> : <Layers className="w-3 h-3 mr-1.5 opacity-60" />}
          {sub.name}<span className="ml-auto font-mono text-[10px] text-muted-foreground pl-3">{sub.members.length}</span>
        </DropdownMenuItem>
      ))}
      {!submodels.length && <div className="px-2 py-1.5 text-[11.5px] text-muted-foreground">No submodels yet</div>}
    </>
  );
}

/** Ids of every view nested (at any depth) under a view. */
export function viewDescendants(views: { id: number; parentId?: number | null }[], id: number): number[] {
  const out: number[] = [];
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const v of views) if (v.parentId === cur && v.id !== id && !out.includes(v.id)) { out.push(v.id); queue.push(v.id); }
  }
  return out;
}

/** Submenu items for "Add to view": a new view, then every view of this model (a table can be in many views). */
export function ViewTargets({ ids, onPick }: { ids: number[]; onPick?: () => void }) {
  const { views, activeView, addToView, newView, modelLabel } = useWb();
  return (
    <>
      <div className="px-2 py-1 text-[10.5px] text-muted-foreground">Views of the {modelLabel}</div>
      <DropdownMenuItem onSelect={() => { newView(null, ids); onPick?.(); }} className="text-[12px]" data-testid="view-target-new">
        <Plus className="w-3 h-3 mr-1.5 opacity-60" />New view with these
      </DropdownMenuItem>
      {views.length > 0 && <DropdownMenuSeparator />}
      {submodelTree(views).map(({ sub, depth }) => {
        const all = ids.every((id) => sub.members.some((m) => m.entityId === id));
        return (
          <DropdownMenuItem key={sub.id} disabled={all || sub.id === activeView?.id} onSelect={() => { addToView(sub.id, ids); onPick?.(); }} className="text-[12px]" style={{ paddingLeft: 8 + depth * 12 }} data-testid={`view-target-${sub.id}`}>
            <Eye className="w-3 h-3 mr-1.5 opacity-60" />{sub.name}
            <span className="ml-auto font-mono text-[10px] text-muted-foreground pl-3">{all ? "already in" : sub.members.length}</span>
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

/** Floating bar over the canvas for a multi-selection (lasso / Shift-drag). */
export function SelectionBar({ ids }: { ids: number[] }) {
  const { activeSubmodel, dropOnSubmodel, copyToDiagram, deleteSelected, isPhysical, selectNodes, activeView, ops, expandView, medallion } = useWb();
  const btn = "h-6 px-2 flex items-center gap-1 rounded-[2px] hover:bg-background/15";
  return (
    <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex items-center gap-0.5 bg-foreground text-background text-[11.5px] pl-2.5 pr-1 h-8 rounded-sm shadow-md whitespace-nowrap max-w-[calc(100%-16px)] overflow-x-auto" data-testid="selection-bar">
      <span className="font-semibold mr-1">{ids.length} {isPhysical ? "tables" : "entities"}</span>
      <span className="flex items-center gap-1 opacity-70 mr-1.5 text-[10.5px]" title="The architect chat treats the selected tables as the subject of your next message"><MessageSquare className="w-3 h-3" />chat focus</span>
      <span className="w-px h-4 bg-background/25 mx-0.5" />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button className={btn} data-testid="button-selection-move"><FolderInput className="w-3.5 h-3.5" />Move to submodel</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="min-w-[220px] max-h-[320px] overflow-y-auto">
          <MoveTargets ids={ids} />
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button className={btn} data-testid="button-selection-add-view"><Eye className="w-3.5 h-3.5" />Add to view</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="min-w-[220px] max-h-[320px] overflow-y-auto">
          <ViewTargets ids={ids} />
        </DropdownMenuContent>
      </DropdownMenu>
      {activeView && (
        <>
          <button className={btn} onClick={() => expandView(activeView.id, "related", ids)} title="Add the tables linked to these by a relationship" data-testid="button-selection-view-related"><Link2 className="w-3.5 h-3.5" />Add related</button>
          {medallion && <button className={btn} onClick={() => expandView(activeView.id, "feeders", ids)} title="Add the bronze/silver tables that load these" data-testid="button-selection-view-feeders"><ArrowLeftToLine className="w-3.5 h-3.5" />Add feeders</button>}
          <button className={btn} onClick={() => ops.updateView(activeView.id, { removeEntityIds: ids })} title={`Take them out of view ${activeView.name} (they stay in the model)`} data-testid="button-selection-remove-view"><EyeOff className="w-3.5 h-3.5" />Remove from view</button>
        </>
      )}
      {activeSubmodel && (
        <button className={btn} onClick={() => dropOnSubmodel(activeSubmodel.parentId ?? null, ids)} title={`Take them out of ${activeSubmodel.name} (they stay in its parent)`} data-testid="button-selection-remove"><FolderMinus className="w-3.5 h-3.5" />Remove from <span className="max-w-[110px] truncate">{activeSubmodel.name}</span></button>
      )}
      <button className={btn} onClick={() => copyToDiagram(ids)} title="Copy to another diagram or model" data-testid="button-selection-copy"><Copy className="w-3.5 h-3.5" />Copy to…</button>
      <button className={`${btn} hover:text-[hsl(11_88%_70%)]`} onClick={deleteSelected} data-testid="button-selection-delete"><Trash2 className="w-3.5 h-3.5" />Delete</button>
      <span className="w-px h-4 bg-background/25 mx-0.5" />
      <button className={`${btn} opacity-70`} onClick={() => selectNodes([])} title="Clear selection (Esc)" data-testid="button-selection-clear">Clear</button>
    </div>
  );
}

/** Copy tables (with columns, keys and the relationships among them) into another diagram, in this model or another. */
export function CopyDialog({ ids, onClose }: { ids: number[]; onClose: () => void }) {
  const { modelId, diagramId, isPhysical } = useWb();
  const [, nav] = useLocation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const models = useListModels();
  const [mid, setMid] = useState(modelId);
  const model = useGetModel(mid, { query: { queryKey: getGetModelQueryKey(mid), enabled: !!mid } });
  const options = (model.data?.diagrams ?? []).filter((x) => x.id !== diagramId && x.status !== "converting");
  const [target, setTarget] = useState<number | null>(null);
  const tid = target && options.some((o) => o.id === target) ? target : options[0]?.id ?? null;
  const copy = useCopyEntities();
  const sel = "w-full h-7 bg-card border rounded-[2px] px-1 text-[12px]";
  const noun = isPhysical ? "tables" : "entities";
  const run = () => {
    if (!tid) return;
    copy.mutate({ diagramId, data: { entityIds: ids, targetDiagramId: tid } }, {
      onSuccess: (r) => {
        qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(tid) });
        qc.invalidateQueries({ queryKey: getGetModelQueryKey(mid) });
        const href = `/models/${mid}/diagrams/${tid}`;
        toast({
          title: `Copied ${r.entityIds.length} ${noun}`,
          description: r.renamed.length ? `Renamed to avoid clashes: ${r.renamed.join(", ")}` : "Columns, keys and the relationships among them came along.",
          action: <ToastAction altText="Open" onClick={() => nav(href)}>Open</ToastAction>,
        });
        onClose();
      },
      onError: (e) => toast({ title: "Copy failed", description: apiError(e), variant: "destructive" }),
    });
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle className="font-cond">Copy {ids.length} {noun} to another diagram</DialogTitle></DialogHeader>
        <div className="grid gap-2 text-[12px]">
          <label><span className="eyebrow">Model</span>
            <select className={sel} value={mid} onChange={(e) => { setMid(Number(e.target.value)); setTarget(null); }} data-testid="select-copy-model">
              {(models.data ?? []).map((m) => <option key={m.id} value={m.id}>{m.name}{m.id === modelId ? " (this model)" : ""}</option>)}
            </select>
          </label>
          <label><span className="eyebrow">Diagram</span>
            <select className={sel} value={tid ?? ""} onChange={(e) => setTarget(Number(e.target.value))} disabled={!options.length} data-testid="select-copy-diagram">
              {options.map((x) => <option key={x.id} value={x.id}>{x.kind === "logical" ? "Logical" : `Physical · ${x.targetName ?? ""}`} — {x.name}</option>)}
            </select>
          </label>
          {!options.length && !model.isLoading && <p className="text-[11.5px] text-muted-foreground">This model has no other diagram to copy into.</p>}
          <p className="text-[11px] text-muted-foreground">The copies are new, independent {noun}: columns, keys, checks and the relationships among the selected {noun} come along. Names that already exist get a suffix. Data types are copied as they are.</p>
        </div>
        <DialogFooter>
          <button className="h-7 px-3 border rounded-sm text-[12px]" onClick={onClose}>Cancel</button>
          <button className="h-7 px-3 rounded-sm bg-primary text-primary-foreground text-[12px] disabled:opacity-40" disabled={!tid || copy.isPending} onClick={run} data-testid="button-copy-confirm">{copy.isPending ? "Copying…" : "Copy"}</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
