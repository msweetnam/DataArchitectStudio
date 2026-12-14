import { useState } from "react";
import { styleShort } from "@/components/model/design-style";
import { Link, useLocation, useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil, Trash2, Wand2, ArrowRight, Loader2, RefreshCw } from "lucide-react";
import {
  useGetModel,
  getGetModelQueryKey,
  useCancelConversion,
  useUpdateModel,
  useDeleteModel,
  useGetDesign,
  getGetDesignQueryKey,
  getListModelsQueryKey,
  getGetDashboardSummaryQueryKey,
} from "@workspace/api-client-react";
import type { DiagramSummary } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { ago } from "@/lib/text";
import { SourcesSection } from "@/components/sources/section";
import { DemandSection } from "@/components/demand/section";
import { Step, LogicalStep, DESIGN_BUSY } from "@/components/model/steps";
import { GenerateDialog, updatePhysical } from "@/components/model/generate-physical";
import { apiError } from "@/components/wb/ctx";
import { ExportMenu } from "@/components/export-menu";
import { ViewsSection } from "@/components/model/views-section";

export { GenerateDialog };

export function StatusPill({ status }: { status: string }) {
  const c = status === "ready" ? "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40" : status === "converting" || status === "updating" ? "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/50" : status === "cancelled" ? "text-muted-foreground border-border" : "text-destructive border-destructive/40";
  return (
    <span className={`inline-flex items-center gap-1 font-mono text-[9.5px] uppercase tracking-wider border px-1.5 rounded-[2px] ${c}`}>
      {(status === "converting" || status === "updating") && <span className="w-1.5 h-1.5 rounded-full bg-current pulse-dot" />}
      {status}
    </span>
  );
}

function CancelConversionButton({ d, modelId }: { d: DiagramSummary; modelId: number }) {
  const qc = useQueryClient();
  const cancel = useCancelConversion();
  return (
    <button
      title="Stop the architect"
      className="font-mono text-[9.5px] uppercase tracking-wider border rounded-[2px] px-1.5 hover:border-destructive hover:text-destructive disabled:opacity-50"
      disabled={cancel.isPending}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!window.confirm(`Stop the architect designing "${d.name}"? Nothing it drafted so far is kept.`)) return;
        cancel.mutate({ diagramId: d.id }, { onSuccess: () => qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) }) });
      }}
      data-testid={`button-cancel-conversion-${d.id}`}
    >
      Cancel
    </button>
  );
}

function UpdatePhysicalButton({ d, modelId, onError }: { d: DiagramSummary; modelId: number; onError: (msg: string | null) => void }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const n = d.outOfSyncCount ?? 0;
  return (
    <button
      title={n ? `Bring ${n} logical change${n === 1 ? "" : "s"} into this physical model` : "Check for logical changes and bring them in"}
      className={`inline-flex items-center gap-1 font-mono text-[9.5px] uppercase tracking-wider border rounded-[2px] px-1.5 disabled:opacity-50 ${n ? "border-[hsl(var(--amber))]/60 text-[hsl(var(--amber))] hover:bg-[hsl(var(--amber))]/10" : "hover:border-foreground"}`}
      disabled={busy}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setBusy(true);
        onError(null);
        updatePhysical(d.id)
          .then((msg) => onError(msg), (err) => onError(apiError(err, "The update could not start.")))
          .finally(() => {
            setBusy(false);
            qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
          });
      }}
      data-testid={`button-update-physical-${d.id}`}
    >
      {busy ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <RefreshCw className="w-2.5 h-2.5" />} Update{n ? ` · ${n}` : ""}
    </button>
  );
}

function DiagramRow({ d, modelId, onMessage }: { d: DiagramSummary; modelId: number; onMessage?: (msg: string | null) => void }) {
  return (
    <Link href={`/models/${modelId}/diagrams/${d.id}`} data-testid={`row-diagram-${d.id}`} className="grid grid-cols-[150px_1fr_60px_60px_70px_70px_210px_20px] gap-2 items-center px-3 py-2.5 border-b last:border-0 hover:bg-secondary/60 group">
      <span className={`font-mono text-[10px] uppercase tracking-wider truncate ${d.kind === "logical" ? "text-foreground" : "text-primary"}`}>{d.kind === "logical" ? "Logical" : d.targetName ?? "Physical"}{d.architecture === "medallion" && <span className="text-muted-foreground"> · medallion</span>}{d.kind === "logical" && styleShort(d.designStyle) && <span className="text-muted-foreground"> · {styleShort(d.designStyle)}</span>}</span>
      <span className="font-medium truncate group-hover:text-primary">
        {d.name}
        {d.statusMessage && <span className={`block text-[11px] font-normal truncate ${d.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}>{d.statusMessage}</span>}
      </span>
      <span className="font-mono text-right tabular-nums">{d.entityCount}</span>
      <span className="font-mono text-right tabular-nums">{d.relationshipCount}</span>
      <span className={`font-mono text-right tabular-nums ${d.openFindingCount ? "text-primary" : "text-muted-foreground"}`}>{d.openFindingCount}</span>
      <span
        className={`font-mono text-right tabular-nums ${d.outOfSyncCount ? "text-[hsl(var(--amber))] font-semibold" : "text-muted-foreground"}`}
        title={d.outOfSyncCount ? `${d.outOfSyncCount} logical change${d.outOfSyncCount === 1 ? "" : "s"} not yet in this physical model` : undefined}
        data-testid={`text-out-of-sync-${d.id}`}
      >
        {d.kind === "physical" && d.outOfSyncCount != null ? d.outOfSyncCount : "—"}
      </span>
      <span className="text-right flex items-center justify-end gap-1.5">
        {d.status === "converting" && <CancelConversionButton d={d} modelId={modelId} />}
        {d.kind === "physical" && d.entityCount > 0 && d.status !== "converting" && <ExportMenu diagramId={d.id} kind={d.kind} targetId={d.targetId} variant="row" />}
        {d.kind === "physical" && d.status === "ready" && onMessage && <UpdatePhysicalButton d={d} modelId={modelId} onError={onMessage} />}
        <StatusPill status={d.status} />
      </span>
      <ArrowRight className="w-3.5 h-3.5 text-muted-foreground group-hover:text-primary" />
    </Link>
  );
}

export default function ModelDetail() {
  const { modelId } = useParams();
  const id = Number(modelId);
  const [, nav] = useLocation();
  const qc = useQueryClient();
  const model = useGetModel(id, {
    query: {
      enabled: !!id,
      queryKey: getGetModelQueryKey(id),
      refetchInterval: (q) => (q.state.data?.diagrams.some((d) => d.status === "converting" || d.status === "updating") ? 3000 : false),
    },
  });
  const design = useGetDesign(id, { query: { enabled: !!id, queryKey: getGetDesignQueryKey(id) } });
  const [physMsg, setPhysMsg] = useState<string | null>(null);
  const update = useUpdateModel();
  const del = useDeleteModel();
  const [gen, setGen] = useState(false);
  const [edit, setEdit] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const m = model.data;

  if (model.isLoading) return <div className="p-6 space-y-3"><Skeleton className="h-10 w-80" /><Skeleton className="h-40" /></div>;
  if (!m) return <div className="p-6">Model not found. <button className="text-primary underline" onClick={() => model.refetch()}>Retry</button></div>;

  const logical = m.diagrams.find((d) => d.kind === "logical");
  const physical = m.diagrams.filter((d) => d.kind === "physical");
  const logicalReady = !!logical?.entityCount;
  const designBusy = DESIGN_BUSY.includes(design.data?.status ?? "");
  const canPhysical = logicalReady && !designBusy;
  const sourceCount = design.data?.sourceTables.length ?? 0;

  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow="Model" title={m.name}>
        <Btn variant="outline" onClick={() => { setName(m.name); setDesc(m.description); setEdit(true); }} data-testid="button-edit-model"><Pencil className="w-3.5 h-3.5" /> Rename</Btn>
        <Btn variant="danger" onClick={() => setConfirmDel(true)} data-testid="button-delete-model"><Trash2 className="w-3.5 h-3.5" /></Btn>
      </PageHeader>
      <div className="p-6 max-w-5xl space-y-2">
        {m.description && <p className="text-muted-foreground max-w-2xl pb-3">{m.description}</p>}
        <Step n={1} testid="step-sources" title="Sources and demand" done={sourceCount > 0} hint="What data you have, and how it is used. Changes here flow into the logical model as updates you review.">
          <SourcesSection modelId={m.id} />
          <DemandSection modelId={m.id} />
        </Step>
        <LogicalStep modelId={m.id} logical={logical} />
        <Step
          n={3}
          testid="step-physical"
          title="Physical models"
          done={physical.some((d) => d.status === "ready")}
          hint={canPhysical ? "One per platform. Generating again for a platform that has one updates it with the logical changes." : designBusy ? "Wait for the logical model to finish." : "Generate the logical model first: physical models are built from it."}
          actions={
            <Btn variant="primary" className="h-8" disabled={!canPhysical} onClick={() => setGen(true)} data-testid="button-open-generate">
              <Wand2 className="w-3.5 h-3.5" /> Generate physical model
            </Btn>
          }
        >
          <div className="border bg-card rounded-sm">
            <div className="grid grid-cols-[150px_1fr_60px_60px_70px_70px_210px_20px] gap-2 px-3 py-1.5 border-b eyebrow"><span>Platform</span><span>Diagram</span><span className="text-right">Tables</span><span className="text-right">Rels</span><span className="text-right">Findings</span><span className="text-right">Out of sync</span><span className="text-right">Status</span><span /></div>
            {physical.map((d) => <DiagramRow key={d.id} d={d} modelId={m.id} onMessage={setPhysMsg} />)}
            {physical.length === 0 && (
              <div className="p-6 text-center text-[12.5px] text-muted-foreground">
                {canPhysical ? <>No physical models yet. <button className="text-primary underline" onClick={() => setGen(true)}>Ask a target architect</button> to implement the logical model.</> : "No physical models yet."}
              </div>
            )}
          </div>
          {physMsg && <div className="text-[12px] text-muted-foreground" data-testid="text-physical-message">{physMsg}</div>}
          <div className="font-mono text-[10px] text-muted-foreground">model updated {ago(m.updatedAt)}</div>
        </Step>
        <section className="pl-[40px] pt-2" data-testid="step-views">
          <h2 className="font-cond text-[17px] font-semibold leading-tight">Views</h2>
          <p className="text-[12px] text-muted-foreground mb-2">Your own collections of tables, each with its own layout. Open one to work on just those tables; edits there change the real tables.</p>
          <ViewsSection modelId={m.id} diagrams={m.diagrams} />
        </section>
      </div>
      <GenerateDialog modelId={m.id} open={gen} onOpenChange={setGen} />
      <Dialog open={edit} onOpenChange={setEdit}>
        <DialogContent>
          <DialogHeader><DialogTitle className="font-cond">Rename model</DialogTitle></DialogHeader>
          <Input value={name} onChange={(e) => setName(e.target.value)} className="h-8" data-testid="input-rename-model" />
          <Textarea value={desc} onChange={(e) => setDesc(e.target.value)} rows={3} placeholder="Description" />
          <DialogFooter>
            <Btn variant="primary" disabled={!name.trim() || update.isPending} data-testid="button-save-model" onClick={() => update.mutate({ modelId: m.id, data: { name, description: desc } }, { onSuccess: () => { qc.invalidateQueries({ queryKey: getGetModelQueryKey(m.id) }); qc.invalidateQueries({ queryKey: getListModelsQueryKey() }); setEdit(false); } })}>Save</Btn>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={confirmDel} onOpenChange={setConfirmDel}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Delete {m.name}?</AlertDialogTitle><AlertDialogDescription>All logical and physical diagrams, chat history and decisions are removed. This cannot be undone.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction data-testid="button-confirm-delete-model" className="bg-destructive text-destructive-foreground" onClick={() => del.mutate({ modelId: m.id }, { onSuccess: () => { qc.invalidateQueries({ queryKey: getListModelsQueryKey() }); qc.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() }); nav("/"); } })}>Delete model</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
