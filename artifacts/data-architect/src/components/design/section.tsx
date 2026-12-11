import { Link } from "wouter";
import { ArrowRight, Loader2, Sparkles } from "lucide-react";
import { useGetDesign, getGetDesignQueryKey } from "@workspace/api-client-react";

const BUSY = ["designing", "revising", "proposing"];

/** Target design on the model page: what the architect designed from the sources and demand, or a way to start. */
export function DesignSection({ modelId }: { modelId: number }) {
  const q = useGetDesign(modelId, { query: { queryKey: getGetDesignQueryKey(modelId), refetchInterval: (query) => (BUSY.includes(query.state.data?.status ?? "") ? 3000 : false) } });
  const v = q.data;
  if (!v) return null;
  const busy = BUSY.includes(v.status);
  const facts = v.tables.filter((t) => t.role === "fact").length;
  const dims = v.tables.filter((t) => t.role === "dimension").length;
  const served = v.coverage.filter((c) => c.status === "served").length;
  const active = v.assumptions.filter((a) => a.status === "active").length;
  const pending = v.proposals.filter((p) => p.status === "pending" || p.status === "auto").length;
  return (
    <section>
      <div className="flex items-baseline justify-between mb-2">
        <h2 className="eyebrow">Target design</h2>
        <Link href={`/models/${modelId}/design`} className="text-[12px] text-primary inline-flex items-center gap-1 hover:underline" data-testid="link-open-design">
          {v.designedAt ? "Open design" : "Design the target"} <ArrowRight className="w-3 h-3" />
        </Link>
      </div>
      <div className="border bg-card rounded-sm px-3 py-2.5 text-[12px]" data-testid="text-design-section">
        {busy ? (
          <span className="flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />{v.statusMessage ?? "The architect is working"}</span>
        ) : v.designedAt ? (
          <div className="flex flex-wrap gap-5">
            <span><b className="font-mono">{facts}</b> {facts === 1 ? "fact" : "facts"}</span>
            <span><b className="font-mono">{dims}</b> {dims === 1 ? "dimension" : "dimensions"}</span>
            <span><b className="font-mono">{v.busMatrix.dimensions.filter((d) => d.conformed).length}</b> conformed</span>
            <span><b className="font-mono">{served}/{v.coverage.length}</b> demand served</span>
            <span className={active ? "text-[hsl(var(--amber))]" : ""}><b className="font-mono">{active}</b> assumptions</span>
            <span className={v.problems.length ? "text-destructive" : "text-muted-foreground"}><b className="font-mono">{v.problems.length}</b> problems</span>
            {pending > 0 && <span className="text-primary"><b className="font-mono">{pending}</b> {pending === 1 ? "update" : "updates"} to review</span>}
          </div>
        ) : (
          <span className="flex items-center gap-2 text-muted-foreground"><Sparkles className="w-3.5 h-3.5 text-primary" />Have the architect design the logical target from every source and demand file: facts with their grain, conformed dimensions and a bus matrix, each column traced to its sources.</span>
        )}
      </div>
    </section>
  );
}
