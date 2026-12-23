import { sampleStatus, sampleTooltip, clearSamplesQuestion } from "./sample-policy";
import { useRef } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { FileUp, ArrowRight, Loader2, AlertTriangle, X } from "lucide-react";
import { useListSources, getListSourcesQueryKey, useUpdateModel, getGetModelQueryKey } from "@workspace/api-client-react";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Btn } from "@/components/shell";
import { useAddSources, useDropFiles } from "./hooks";
import { ACCEPT, bytes, KIND_LABEL } from "./upload";
import { StructurePill } from "./bits";
import { FromDemandPill } from "@/components/demand/bits";
import { ManualChangesCard } from "./manual";

/** Sources on the model page: what has been added, a drop zone to add more, and the sample-values switch. */
export function SourcesSection({ modelId }: { modelId: number }) {
  const qc = useQueryClient();
  const q = useListSources(modelId, { query: { queryKey: getListSourcesQueryKey(modelId) } });
  const update = useUpdateModel();
  const { add, pending, busy, clearErrors } = useAddSources(modelId);
  const drop = useDropFiles(add);
  const input = useRef<HTMLInputElement>(null);
  const v = q.data;
  const setKeep = (keep: boolean) => {
    if (!keep && !window.confirm(clearSamplesQuestion)) return;
    update.mutate({ modelId, data: { keepSampleValues: keep } }, { onSuccess: () => { qc.invalidateQueries({ queryKey: getListSourcesQueryKey(modelId) }); qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) }); } });
  };

  return (
    <section>
      <div className="flex items-baseline justify-between mb-2">
        <h2 className="eyebrow">Sources</h2>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-[11.5px] text-muted-foreground" title={sampleTooltip}>
            Keep sample values · never sent to AI
            <Switch aria-describedby="sample-policy" checked={v?.keepSampleValues ?? true} onCheckedChange={setKeep} disabled={!v || update.isPending} data-testid="switch-keep-samples" />
          </label>
          {!!v?.files.length && (
            <Link href={`/models/${modelId}/sources`} className="text-[12px] text-primary inline-flex items-center gap-1 hover:underline" data-testid="link-open-sources">
              Open sources <ArrowRight className="w-3 h-3" />
            </Link>
          )}
        </div>
      </div>
      <p id="sample-policy" className="text-[12px] text-muted-foreground mb-2">{v ? sampleStatus(v.keepSampleValues) : sampleTooltip}</p>
      {update.isError && <p role="alert" className="text-destructive text-xs mb-2">Could not save the sample setting. Refresh to check it before adding files.</p>}
      <div {...drop.props} className={`border bg-card rounded-sm ${drop.over ? "outline outline-2 outline-dashed outline-primary" : ""}`} data-testid="dropzone-sources">
        {q.isLoading && <Skeleton className="h-16 m-3" />}
        {!!v?.files.length && (
          <>
            <div className="grid grid-cols-[1fr_90px_80px_60px_120px_70px] gap-2 px-3 py-1.5 border-b eyebrow"><span>File</span><span>Kind</span><span>Structure</span><span className="text-right">Tables</span><span className="text-right">Read</span><span className="text-right">Problems</span></div>
            {v.files.map((f) => (
              <Link key={f.id} href={`/models/${modelId}/sources?file=${f.id}`} className="grid grid-cols-[1fr_90px_80px_60px_120px_70px] gap-2 items-center px-3 py-2 border-b hover:bg-secondary/60" data-testid={`row-source-${f.id}`}>
                <span className="font-medium truncate">{f.fileName}{f.version > 1 && <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">v{f.version}</span>}{f.origin === "demand" && <span className="ml-1.5"><FromDemandPill title={`Inferred from ${f.demandFileName ?? "demand files"}`} /></span>}</span>
                <span className="font-mono text-[10.5px] text-muted-foreground truncate" title={f.format ?? ""}>{KIND_LABEL[f.kind]}{f.format && f.kind === "ddl" ? ` · ${f.format}` : ""}</span>
                <span>{f.origin === "demand" ? null : <StructurePill s={f.structure} />}</span>
                <span className="font-mono text-right tabular-nums">{f.tableCount}</span>
                <span className="font-mono text-right tabular-nums text-[11px]" title={`${f.bytesRead} of ${f.bytesTotal} bytes`}>{f.bytesRead >= f.bytesTotal ? bytes(f.bytesTotal) : `${bytes(f.bytesRead)} of ${bytes(f.bytesTotal)}`}</span>
                <span className={`font-mono text-right tabular-nums ${f.problemCount ? "text-[hsl(var(--amber))]" : "text-muted-foreground"}`}>{f.problemCount}</span>
              </Link>
            ))}
          </>
        )}
        {pending.map((p) => (
          <div key={p.name} className={`flex items-center gap-2 px-3 py-2 border-b text-[12px] ${p.error ? "text-destructive" : "text-muted-foreground"}`} data-testid="row-source-pending">
            {p.error ? <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> : <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
            <span className="truncate">{p.error ?? `Reading ${p.name} (${bytes(p.size)})…`}</span>
            {p.error && <button onClick={clearErrors} className="ml-auto" title="Dismiss"><X className="w-3.5 h-3.5" /></button>}
          </div>
        ))}
        <div className="flex items-center justify-between gap-3 px-3 py-3 text-[12px] text-muted-foreground">
          <span>Drop files here, or browse. CSV and other delimited text, Excel (.xlsx), DDL scripts, JSON and XML.</span>
          <Btn variant="outline" className="h-7 shrink-0" disabled={busy} onClick={() => input.current?.click()} data-testid="button-add-sources">
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileUp className="w-3.5 h-3.5" />} Add files
          </Btn>
          <input ref={input} type="file" multiple accept={ACCEPT} className="hidden" data-testid="input-source-files" onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
        </div>
      </div>
      <div className="mt-2"><ManualChangesCard modelId={modelId} compact /></div>
    </section>
  );
}
