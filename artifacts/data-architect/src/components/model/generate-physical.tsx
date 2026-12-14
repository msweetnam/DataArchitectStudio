import { useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Wand2, Loader2, RefreshCw } from "lucide-react";
import {
  useListTargets,
  useCreatePhysicalDiagram,
  useGetModel,
  getGetModelQueryKey,
  getGetDiagramQueryKey,
  getListModelsQueryKey,
  updatePhysicalFromLogical,
} from "@workspace/api-client-react";
import type { DiagramSummary } from "@workspace/api-client-react";
import { Btn } from "@/components/shell";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { apiError } from "@/components/wb/ctx";

/** The physical model already implementing this target and architecture, if any (failed or cancelled ones do not count). */
export function existingPhysical(diagrams: DiagramSummary[], targetId: string, architecture: string) {
  return diagrams.find((d) => d.kind === "physical" && d.targetId === targetId && (d.architecture ?? "single") === architecture && d.status !== "failed" && d.status !== "cancelled");
}

/** Start the update of a physical model from the logical model. Resolves to the server's message. */
export async function updatePhysical(diagramId: number) {
  const r = await updatePhysicalFromLogical(diagramId);
  return r.message;
}

/**
 * Step 3: pick a platform (and lake architecture). A platform that already has a physical model for this logical
 * model is updated with the logical changes instead of getting a second one.
 */
export function GenerateDialog({ modelId, open, onOpenChange }: { modelId: number; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [, nav] = useLocation();
  const qc = useQueryClient();
  const targets = useListTargets();
  const model = useGetModel(modelId, { query: { enabled: open && !!modelId, queryKey: getGetModelQueryKey(modelId) } });
  const create = useCreatePhysicalDiagram();
  const [targetId, setTargetId] = useState("");
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [architecture, setArchitecture] = useState<"single" | "medallion">("single");
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const physical = targets.data?.filter((t) => t.family !== "logical") ?? [];
  const tid = targetId || physical[0]?.id || "";
  const lake = !!physical.find((t) => t.id === tid)?.supportsMedallion;
  const arch = lake ? architecture : "single";
  const diagrams = model.data?.diagrams ?? [];
  const logical = diagrams.find((d) => d.kind === "logical");
  const noLogical = !!model.data && !logical?.entityCount;
  const existing = existingPhysical(diagrams, tid, arch);
  const refresh = (id?: number) => {
    qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
    qc.invalidateQueries({ queryKey: getListModelsQueryKey() });
    if (id) qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(id) });
  };
  const close = (o: boolean) => {
    setError(null);
    onOpenChange(o);
  };
  const go = () => {
    setError(null);
    if (existing) {
      setUpdating(true);
      updatePhysical(existing.id)
        .then(() => {
          refresh(existing.id);
          close(false);
          nav(`/models/${modelId}/diagrams/${existing.id}`);
        }, (e) => setError(apiError(e, "The update could not start.")))
        .finally(() => setUpdating(false));
      return;
    }
    create.mutate(
      { modelId, data: { targetId: tid, name: name || undefined, architecture: arch, instructions: instructions || undefined } },
      {
        onSuccess: (d) => {
          refresh();
          close(false);
          nav(`/models/${modelId}/diagrams/${d.id}`);
        },
        onError: (e) => setError(apiError(e, "Conversion could not start. Check the AI provider settings.")),
      },
    );
  };
  const pending = create.isPending || updating;
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle className="font-cond">Generate physical model</DialogTitle></DialogHeader>
        <div className="space-y-3">
          {noLogical && <div className="text-[12px] border-l-2 border-destructive/60 pl-2 text-destructive" data-testid="text-needs-logical">Generate the logical model first: the physical model is built from it.</div>}
          <div>
            <div className="eyebrow mb-1">Target architect</div>
            <div className="grid gap-1.5">
              {targets.isLoading && <Skeleton className="h-12" />}
              {physical.map((t) => (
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
                  ["single", "Single model", "One consumption-ready (gold) schema."],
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
          {existing ? (
            <div className="text-[12px] border-l-2 border-primary/50 pl-2" data-testid="text-update-existing">
              <b>{existing.name}</b> already implements this logical model here.{" "}
              {existing.outOfSyncCount ? `${existing.outOfSyncCount} logical change${existing.outOfSyncCount === 1 ? " is" : "s are"} not in it yet; the architect brings them in.` : "It looks up to date; the architect checks again and brings in anything missing."}
            </div>
          ) : (
            <>
              <label className="block"><span className="eyebrow">Diagram name</span><Input className="mt-1 h-8" placeholder="Defaults to model + target" value={name} onChange={(e) => setName(e.target.value)} data-testid="input-physical-name" /></label>
              <div className="text-[11.5px] text-muted-foreground border-l-2 border-primary/50 pl-2">{logical?.designStyle === "oltp" ? "The architect implements the normalized (OLTP) logical model as designed (entities, keys, unique constraints, reference tables and associations from the OLTP architect) the way this platform needs it." : logical?.designStyle === "lakehouse" ? "The architect implements the lakehouse logical model as designed (raw, cleaned and serving layers with their merge keys, partitioning and history from the Lakehouse architect) the way this platform needs it. In a medallion, raw becomes bronze, cleaned silver and serving gold." : logical?.designStyle === "datalake" ? "The architect implements the data lake logical model as designed (raw datasets as landed, curated datasets with their formats and partitioning from the Data lake architect) the way this platform needs it. In a medallion, raw becomes bronze and curated silver." : logical?.designStyle === "timeseries" ? "The architect implements the time series logical model as designed (measurements keyed by series and time, rollups, retention and downsampling from the Time series architect) the way this platform needs it." : logical?.designStyle === "document" ? "The architect implements the document logical model on this platform as tables: each collection a table, each embedded object or array flattened, kept as JSON or moved to a child table by its access patterns." : logical?.designStyle === "keyvalue" ? "The architect implements the key-value logical model on this platform as tables: each item type keyed by the attributes its partition and sort keys are built from, with its secondary indexes as indexes." : "The architect implements the logical model as designed (facts, dimensions, keys and history from the Kimball architect) the way this platform needs it."}</div>
              <label className="block"><span className="eyebrow">Extra instructions</span><Textarea className="mt-1 text-[12.5px]" rows={3} placeholder="e.g. partition order facts by month; keep audit columns" value={instructions} onChange={(e) => setInstructions(e.target.value)} data-testid="input-instructions" /></label>
            </>
          )}
          {error && <div className="text-destructive text-[12px]" data-testid="text-generate-error">{error}</div>}
        </div>
        <DialogFooter>
          <Btn variant="outline" onClick={() => close(false)}>Cancel</Btn>
          <Btn variant="primary" onClick={go} disabled={!tid || pending || noLogical || existing?.status === "updating" || existing?.status === "converting"} data-testid="button-generate-physical">
            {pending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : existing ? <RefreshCw className="w-3.5 h-3.5" /> : <Wand2 className="w-3.5 h-3.5" />} {existing ? `Update ${existing.name}` : "Hand to architect"}
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
