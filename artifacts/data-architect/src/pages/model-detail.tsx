import { useState } from "react";
import { Link, useLocation, useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil, Trash2, Wand2, ArrowRight, Loader2 } from "lucide-react";
import {
  useGetModel,
  getGetModelQueryKey,
  useCancelConversion,
  useUpdateModel,
  useDeleteModel,
  useListTargets,
  useCreatePhysicalDiagram,
  getListModelsQueryKey,
  getGetDashboardSummaryQueryKey,
} from "@workspace/api-client-react";
import type { DiagramSummary } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { ago } from "@/lib/text";
import { SourcesSection } from "@/components/sources/section";
import { DemandSection } from "@/components/demand/section";
import { DesignSection } from "@/components/design/section";

export function StatusPill({ status }: { status: string }) {
  const c = status === "ready" ? "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40" : status === "converting" ? "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/50" : status === "cancelled" ? "text-muted-foreground border-border" : "text-destructive border-destructive/40";
  return (
    <span className={`inline-flex items-center gap-1 font-mono text-[9.5px] uppercase tracking-wider border px-1.5 rounded-[2px] ${c}`}>
      {status === "converting" && <span className="w-1.5 h-1.5 rounded-full bg-current pulse-dot" />}
      {status}
    </span>
  );
}

export function GenerateDialog({ modelId, open, onOpenChange }: { modelId: number; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [, nav] = useLocation();
  const qc = useQueryClient();
  const targets = useListTargets();
  const create = useCreatePhysicalDiagram();
  const [targetId, setTargetId] = useState("");
  const [name, setName] = useState("");
  const [kimball, setKimball] = useState(true);
  const [instructions, setInstructions] = useState("");
  const [architecture, setArchitecture] = useState<"single" | "medallion">("single");
  const tid = targetId || targets.data?.[0]?.id || "";
  const lake = !!targets.data?.find((t) => t.id === tid)?.supportsMedallion;
  const arch = lake ? architecture : "single";
  const go = () =>
    create.mutate(
      { modelId, data: { targetId: tid, name: name || undefined, applyKimball: kimball, architecture: arch, instructions: instructions || undefined } },
      {
        onSuccess: (d) => {
          qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
          qc.invalidateQueries({ queryKey: getListModelsQueryKey() });
          onOpenChange(false);
          nav(`/models/${modelId}/diagrams/${d.id}`);
        },
      },
    );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle className="font-cond">Generate physical model</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div>
            <div className="eyebrow mb-1">Target architect</div>
            <div className="grid gap-1.5">
              {targets.isLoading && <Skeleton className="h-12" />}
              {targets.data?.map((t) => (
                <button key={t.id} data-testid={`button-target-${t.id}`} onClick={() => setTargetId(t.id)} className={`text-left border rounded-sm px-3 py-2 ${tid === t.id ? "border-foreground shadow-[inset_3px_0_0_hsl(var(--vermilion))] bg-card" : "hover:bg-secondary"}`}>
                  <div className="flex items-center justify-between"><span className="font-medium">{t.name}</span><span className="font-mono text-[10px] text-muted-foreground">{t.family}</span></div>
                  <div className="text-[11.5px] text-muted-foreground line-clamp-1">{t.description}</div>
                </button>
              ))}
            </div>
          </div>
          {lake && (
            <div>
              <div className="eyebrow mb-1">Lake architecture</div>
              <div className="grid grid-cols-2 gap-1.5">
                {([
                  ["single", "Single model", "One consumption-ready (gold) schema, as today."],
                  ["medallion", "Medallion", "Bronze, silver and gold layers, each in its own submodel, with the transformations between them."],
                ] as const).map(([v, l, desc]) => (
                  <button key={v} onClick={() => setArchitecture(v)} data-testid={`button-arch-${v}`} className={`text-left border rounded-sm px-3 py-2 ${arch === v ? "border-foreground shadow-[inset_3px_0_0_hsl(var(--vermilion))] bg-card" : "hover:bg-secondary"}`}>
                    <div className="font-medium">{l}</div>
                    <div className="text-[11.5px] text-muted-foreground leading-snug">{desc}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
          <label className="block"><span className="eyebrow">Diagram name</span><Input className="mt-1 h-8" placeholder="Defaults to model + target" value={name} onChange={(e) => setName(e.target.value)} data-testid="input-physical-name" /></label>
          <label className="flex items-center justify-between border rounded-sm px-3 py-2">
            <span><span className="font-medium">{arch === "medallion" ? "Kimball star schemas in gold" : "Apply Kimball dimensional modeling"}</span><span className="block text-[11.5px] text-muted-foreground">Facts, conformed dimensions, surrogate keys where appropriate</span></span>
            <Switch checked={kimball} onCheckedChange={setKimball} data-testid="switch-kimball" />
          </label>
          <label className="block"><span className="eyebrow">Extra instructions</span><Textarea className="mt-1 text-[12.5px]" rows={3} placeholder="e.g. partition order facts by month; keep audit columns" value={instructions} onChange={(e) => setInstructions(e.target.value)} data-testid="input-instructions" /></label>
          {create.isError && <div className="text-destructive text-[12px]">Conversion could not start. Check the AI provider settings.</div>}
        </div>
        <DialogFooter>
          <Btn variant="outline" onClick={() => onOpenChange(false)}>Cancel</Btn>
          <Btn variant="primary" onClick={go} disabled={!tid || create.isPending} data-testid="button-generate-physical">
            {create.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />} Hand to architect
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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

function DiagramRow({ d, modelId }: { d: DiagramSummary; modelId: number }) {
  return (
    <Link href={`/models/${modelId}/diagrams/${d.id}`} data-testid={`row-diagram-${d.id}`} className="grid grid-cols-[110px_1fr_70px_70px_70px_90px_20px] gap-2 items-center px-3 py-2.5 border-b last:border-0 hover:bg-secondary/60 group">
      <span className={`font-mono text-[10px] uppercase tracking-wider ${d.kind === "logical" ? "text-foreground" : "text-primary"}`}>{d.kind === "logical" ? "Logical" : d.targetName ?? "Physical"}</span>
      <span className="font-medium truncate group-hover:text-primary">{d.name}{d.status === "failed" && d.statusMessage && <span className="block text-[11px] text-destructive font-normal truncate">{d.statusMessage}</span>}</span>
      <span className="font-mono text-right tabular-nums">{d.entityCount}</span>
      <span className="font-mono text-right tabular-nums">{d.relationshipCount}</span>
      <span className={`font-mono text-right tabular-nums ${d.openFindingCount ? "text-primary" : "text-muted-foreground"}`}>{d.openFindingCount}</span>
      <span className="text-right flex items-center justify-end gap-1.5">
        {d.status === "converting" && <CancelConversionButton d={d} modelId={modelId} />}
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
      refetchInterval: (q) => (q.state.data?.diagrams.some((d) => d.status === "converting") ? 3000 : false),
    },
  });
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

  const logical = m.diagrams.filter((d) => d.kind === "logical");
  const physical = m.diagrams.filter((d) => d.kind === "physical");

  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow={`Model ${m.sourceType ? "· imported from " + m.sourceType : ""}`} title={m.name}>
        <Btn variant="outline" onClick={() => { setName(m.name); setDesc(m.description); setEdit(true); }} data-testid="button-edit-model"><Pencil className="w-3.5 h-3.5" /> Rename</Btn>
        <Btn variant="danger" onClick={() => setConfirmDel(true)} data-testid="button-delete-model"><Trash2 className="w-3.5 h-3.5" /></Btn>
        <Btn variant="primary" className="h-8" onClick={() => setGen(true)} data-testid="button-open-generate"><Wand2 className="w-3.5 h-3.5" /> Generate physical model</Btn>
      </PageHeader>
      <div className="p-6 max-w-5xl space-y-6">
        {m.description && <p className="text-muted-foreground max-w-2xl">{m.description}</p>}
        <SourcesSection modelId={m.id} />
        <DemandSection modelId={m.id} />
        <DesignSection modelId={m.id} />
        {[["Logical", logical], ["Physical", physical]].map(([label, list]) => (
          <section key={label as string}>
            <div className="flex items-baseline justify-between mb-2"><h2 className="eyebrow">{label as string} diagrams</h2><span className="font-mono text-[10px] text-muted-foreground">updated {ago(m.updatedAt)}</span></div>
            <div className="border bg-card rounded-sm">
              <div className="grid grid-cols-[110px_1fr_70px_70px_70px_90px_20px] gap-2 px-3 py-1.5 border-b eyebrow"><span>Platform</span><span>Diagram</span><span className="text-right">Tables</span><span className="text-right">Rels</span><span className="text-right">Findings</span><span className="text-right">Status</span><span /></div>
              {(list as DiagramSummary[]).map((d) => <DiagramRow key={d.id} d={d} modelId={m.id} />)}
              {(list as DiagramSummary[]).length === 0 && (
                <div className="p-6 text-center text-[12.5px] text-muted-foreground">
                  No physical diagrams yet. <button className="text-primary underline" onClick={() => setGen(true)}>Ask a target architect</button> to design one.
                </div>
              )}
            </div>
          </section>
        ))}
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
