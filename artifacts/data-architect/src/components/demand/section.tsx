import { useRef } from "react";
import { Link } from "wouter";
import { FileSearch, ArrowRight, Loader2 } from "lucide-react";
import { useListDemand, getListDemandQueryKey } from "@workspace/api-client-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Btn } from "@/components/shell";
import { useDropFiles } from "@/components/sources/hooks";
import { useAddDemandFiles, DEMAND_ACCEPT } from "./hooks";
import { FILE_KIND, PendingList } from "./bits";

/** Demand on the model page: the files that show how the data is used, and a drop zone to add more. */
export function DemandSection({ modelId }: { modelId: number }) {
  const q = useListDemand(modelId, { query: { queryKey: getListDemandQueryKey(modelId) } });
  const { add, cancel, pending, busy, clearErrors } = useAddDemandFiles(modelId);
  const drop = useDropFiles(add);
  const input = useRef<HTMLInputElement>(null);
  const v = q.data;
  const live = v?.items.filter((i) => !i.removed) ?? [];
  const count = (k: string) => live.filter((i) => i.kind === k).length;

  return (
    <section>
      <div className="flex items-baseline justify-between mb-2">
        <h2 className="eyebrow">Demand</h2>
        {!!v?.files.length && (
          <Link href={`/models/${modelId}/demand`} className="text-[12px] text-primary inline-flex items-center gap-1 hover:underline" data-testid="link-open-demand">
            Open demand <ArrowRight className="w-3 h-3" />
          </Link>
        )}
      </div>
      <div {...drop.props} className={`border bg-card rounded-sm ${drop.over ? "outline outline-2 outline-dashed outline-primary" : ""}`} data-testid="dropzone-demand">
        {q.isLoading && <Skeleton className="h-16 m-3" />}
        {!!v?.files.length && (
          <>
            <div className="flex gap-5 px-3 py-2 border-b text-[12px]" data-testid="text-demand-summary">
              <span><b className="font-mono">{count("measure") + count("kpi")}</b> measures</span>
              <span><b className="font-mono">{count("attribute")}</b> attributes</span>
              <span><b className="font-mono">{count("filter")}</b> filters</span>
              <span className={v.assumptions.length ? "text-[hsl(var(--amber))]" : ""}><b className="font-mono">{v.assumptions.length}</b> assumptions</span>
              <span className={v.gaps.length ? "text-destructive" : "text-muted-foreground"}><b className="font-mono">{v.gaps.length}</b> gaps</span>
            </div>
            <div className="grid grid-cols-[1fr_90px_110px_60px] gap-2 px-3 py-1.5 border-b eyebrow"><span>File</span><span>Kind</span><span>Read by</span><span className="text-right">Items</span></div>
            {v.files.map((f) => (
              <Link key={f.id} href={`/models/${modelId}/demand?file=${f.id}`} className="grid grid-cols-[1fr_90px_110px_60px] gap-2 items-center px-3 py-2 border-b hover:bg-secondary/60" data-testid={`row-demand-${f.id}`}>
                <span className="font-medium truncate">{f.fileName}</span>
                <span className="font-mono text-[10.5px] text-muted-foreground truncate" title={f.format ?? ""}>{FILE_KIND[f.kind] ?? f.kind}</span>
                <span className="font-mono text-[10.5px] text-muted-foreground">{f.readBy === "ai" ? "AI" : "The app"}</span>
                <span className="font-mono text-right tabular-nums">{f.itemCount}</span>
              </Link>
            ))}
          </>
        )}
        {pending.length > 0 && <div className="px-3 py-2 border-b"><PendingList pending={pending} onCancel={cancel} onClear={clearErrors} /></div>}
        <div className="flex items-center justify-between gap-3 px-3 py-3 text-[12px] text-muted-foreground">
          <span>Drop files that show how the data is used: analyst SQL, report exports (PDF, screenshots, Excel), Tableau or Power BI reports, requirements and notes.</span>
          <Btn variant="outline" className="h-7 shrink-0" disabled={busy} onClick={() => input.current?.click()} data-testid="button-add-demand">
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileSearch className="w-3.5 h-3.5" />} Add files
          </Btn>
          <input ref={input} type="file" multiple accept={DEMAND_ACCEPT} className="hidden" data-testid="input-demand-files" onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
        </div>
      </div>
    </section>
  );
}
