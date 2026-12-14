import { useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Eye, Plus, Trash2, Pencil, ArrowRight } from "lucide-react";
import {
  useListModelViews,
  getListModelViewsQueryKey,
  getGetDiagramQueryKey,
  useCreateView,
  useUpdateView,
  useDeleteView,
} from "@workspace/api-client-react";
import type { DiagramSummary, ViewSummary } from "@workspace/api-client-react";
import { submodelTree, viewDescendants } from "@/components/wb/selection";
import { apiError } from "@/components/wb/ctx";

/** Which model a diagram is, in words; views belong to exactly one of these. */
export function modelLabelOf(d: DiagramSummary) {
  return d.kind === "logical" ? "Logical model" : `Physical model · ${d.targetName ?? d.name}${d.architecture === "medallion" ? " (medallion)" : ""}`;
}

/**
 * Views of every model (logical and each physical) on the model page. Each group is one model: a view only holds
 * tables of its own model, so views are created, nested and listed per model.
 */
export function ViewsSection({ modelId, diagrams }: { modelId: number; diagrams: DiagramSummary[] }) {
  const qc = useQueryClient();
  const q = useListModelViews(modelId, { query: { queryKey: getListModelViewsQueryKey(modelId) } });
  const create = useCreateView();
  const update = useUpdateView();
  const del = useDeleteView();
  const [renaming, setRenaming] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const views = q.data ?? [];
  const ordered = [...diagrams].filter((d) => d.status !== "converting").sort((a, b) => Number(a.kind !== "logical") - Number(b.kind !== "logical") || a.id - b.id);

  const refresh = (diagramId: number) => {
    qc.invalidateQueries({ queryKey: getListModelViewsQueryKey(modelId) });
    qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
  };
  const onError = (e: unknown) => setError(apiError(e));
  const newView = (d: DiagramSummary, parentId: number | null) => {
    const mine = views.filter((v) => v.diagramId === d.id);
    let i = mine.length + 1;
    while (mine.some((v) => v.name === `View ${i}`)) i++;
    setError(null);
    create.mutate({ diagramId: d.id, data: { name: `View ${i}`, parentId } }, { onSuccess: (v) => { refresh(d.id); setRenaming(v.id); }, onError });
  };
  const patch = (v: ViewSummary, data: { name?: string; parentId?: number | null }) => {
    setError(null);
    update.mutate({ viewId: v.id, data }, { onSuccess: () => refresh(v.diagramId), onError });
  };

  return (
    <div className="border bg-card rounded-sm" data-testid="section-views">
      <div className="flex items-center gap-2 px-3 py-1.5 border-b">
        <Eye className="w-3.5 h-3.5 text-[hsl(var(--teal))]" />
        <span className="eyebrow">Views</span>
        <span className="text-[11.5px] text-muted-foreground">Any tables of one model, e.g. a business process. A table can be in many views; a view never mixes models.</span>
      </div>
      {ordered.map((d) => {
        const mine = views.filter((v) => v.diagramId === d.id);
        return (
          <div key={d.id} className="border-b last:border-0" data-testid={`views-group-${d.id}`}>
            <div className="flex items-center gap-2 px-3 py-1.5 bg-secondary/40">
              <span className={`font-mono text-[10px] uppercase tracking-wider ${d.kind === "logical" ? "" : "text-primary"}`}>{modelLabelOf(d)}</span>
              <span className="font-mono text-[10px] text-muted-foreground">{mine.length} view{mine.length === 1 ? "" : "s"}</span>
              <button className="ml-auto flex items-center gap-1 text-[11.5px] text-muted-foreground hover:text-primary disabled:opacity-40" disabled={create.isPending || d.status !== "ready"} onClick={() => newView(d, null)} data-testid={`button-new-view-${d.id}`}>
                <Plus className="w-3 h-3" />New view
              </button>
            </div>
            {submodelTree(mine).map(({ sub: v, depth }) => {
              const banned = new Set([v.id, ...viewDescendants(mine, v.id)]);
              return (
                <div key={v.id} className="group grid grid-cols-[1fr_60px_170px_auto] gap-2 items-center pr-3 h-8 border-t hover:bg-secondary/40" style={{ paddingLeft: 12 + depth * 16 }} data-testid={`row-view-${v.id}`}>
                  {renaming === v.id ? (
                    <input
                      autoFocus
                      defaultValue={v.name}
                      onFocus={(e) => e.target.select()}
                      onBlur={(e) => { const n = e.target.value.trim(); setRenaming(null); if (n && n !== v.name) patch(v, { name: n }); }}
                      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setRenaming(null); }}
                      className="h-6 px-1 border border-primary rounded-[2px] text-[12.5px] outline-none bg-card"
                      data-testid={`input-rename-view-${v.id}`}
                    />
                  ) : (
                    <Link href={`/models/${modelId}/diagrams/${d.id}?view=${v.id}`} className="flex items-center gap-1.5 min-w-0 hover:text-primary" data-testid={`link-view-${v.id}`}>
                      <Eye className="w-3 h-3 opacity-60 shrink-0" /><span className="truncate font-medium">{v.name}</span><ArrowRight className="w-3 h-3 opacity-0 group-hover:opacity-60" />
                    </Link>
                  )}
                  <span className="font-mono text-[11px] text-right tabular-nums text-muted-foreground" title="Tables in this view">{v.tableCount} tbl</span>
                  <select
                    className="h-6 bg-card border rounded-[2px] px-1 text-[11.5px]"
                    value={v.parentId ?? ""}
                    onChange={(e) => patch(v, { parentId: e.target.value ? Number(e.target.value) : null })}
                    title="Nest this view under another view of the same model (organizing only)"
                    data-testid={`select-view-parent-${v.id}`}
                  >
                    <option value="">Top level</option>
                    {mine.filter((x) => !banned.has(x.id)).map((x) => <option key={x.id} value={x.id}>Inside {x.name}</option>)}
                  </select>
                  <span className="flex items-center gap-1.5">
                    <button className="text-muted-foreground hover:text-primary" title="Rename" onClick={() => setRenaming(v.id)} data-testid={`button-rename-view-${v.id}`}><Pencil className="w-3 h-3" /></button>
                    <button className="text-muted-foreground hover:text-primary" title={`New view inside ${v.name}`} onClick={() => newView(d, v.id)} data-testid={`button-add-child-view-${v.id}`}><Plus className="w-3 h-3" /></button>
                    <button
                      className="text-muted-foreground hover:text-destructive"
                      title="Delete view (tables stay in the model; nested views move up)"
                      onClick={() => { if (window.confirm(`Delete view ${v.name}? Its tables stay in the model.`)) del.mutate({ viewId: v.id }, { onSuccess: () => refresh(d.id), onError }); }}
                      data-testid={`button-delete-view-${v.id}`}
                    ><Trash2 className="w-3 h-3" /></button>
                  </span>
                </div>
              );
            })}
            {!mine.length && <div className="px-3 py-1.5 text-[11.5px] text-muted-foreground border-t">No views yet. Create one here, or select tables in the diagram and use "Add to view".</div>}
          </div>
        );
      })}
      {!ordered.length && <div className="p-4 text-[12px] text-muted-foreground">Views appear once the model has a diagram.</div>}
      {error && <div className="px-3 py-1.5 text-[12px] text-destructive border-t" data-testid="text-views-error">{error}</div>}
    </div>
  );
}
