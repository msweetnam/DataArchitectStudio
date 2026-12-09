import { Link } from "wouter";
import { ArrowRight, Plus, Sparkles } from "lucide-react";
import { useGetDashboardSummary, useListModels, useListRecentActivity } from "@workspace/api-client-react";
import { PageHeader } from "@/components/shell";
import { Skeleton } from "@/components/ui/skeleton";
import { ago } from "@/lib/text";

export function ActorTag({ actor }: { actor: string }) {
  const c =
    actor === "architect"
      ? "bg-primary text-primary-foreground"
      : actor === "user"
        ? "bg-foreground text-background"
        : "bg-secondary text-muted-foreground";
  return <span className={`font-mono text-[9.5px] uppercase tracking-wider px-1 py-px rounded-[2px] ${c}`}>{actor}</span>;
}

export default function Home() {
  const summary = useGetDashboardSummary();
  const models = useListModels();
  const activity = useListRecentActivity({ limit: 25 });
  const s = summary.data;

  const kpis = s
    ? [
        ["Models", s.modelCount],
        ["Logical entities", s.logicalEntityCount],
        ["Physical diagrams", s.physicalDiagramCount],
        ["Open findings", s.openFindingCount],
        ["Target architects", s.targetCount],
      ]
    : [];

  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow="Workspace" title="Models on the drafting table">
        <Link href="/models/new" data-testid="link-new-model" className="inline-flex items-center gap-1.5 h-8 px-3 rounded-sm bg-primary text-primary-foreground text-[12px] font-medium hover:bg-primary/90">
          <Plus className="w-3.5 h-3.5" /> New model
        </Link>
      </PageHeader>

      {s && !s.aiConfigured && (
        <Link href="/settings" data-testid="link-configure-ai" className="mx-6 mt-4 flex items-center gap-3 border border-primary/40 bg-primary/5 px-4 py-2.5 rounded-sm hover:bg-primary/10">
          <Sparkles className="w-4 h-4 text-primary" />
          <span className="text-[12.5px]"><strong>No AI provider configured.</strong> Target architects cannot convert models or review edits until one is set up.</span>
          <span className="ml-auto text-primary text-[12px] font-medium inline-flex items-center gap-1">Configure <ArrowRight className="w-3 h-3" /></span>
        </Link>
      )}

      <section className="grid grid-cols-2 md:grid-cols-5 border-b mx-6 mt-4 border-t">
        {summary.isLoading
          ? Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-16 m-2" />)
          : kpis.map(([label, v], i) => (
              <div key={label as string} className={`px-4 py-3 ${i ? "md:border-l" : ""}`} data-testid={`kpi-${i}`}>
                <div className="eyebrow">{label}</div>
                <div className={`font-cond text-[30px] leading-tight font-semibold tabular-nums ${label === "Open findings" && (v as number) > 0 ? "text-primary" : ""}`}>{v}</div>
              </div>
            ))}
      </section>

      <div className="grid lg:grid-cols-[1fr_360px] gap-6 p-6">
        <section>
          <div className="flex items-baseline justify-between mb-2">
            <h2 className="eyebrow">Models</h2>
            {s && s.diagramsByTarget.length > 0 && (
              <div className="flex gap-3 font-mono text-[10.5px] text-muted-foreground">
                {s.diagramsByTarget.map((t) => (
                  <span key={t.targetId}>{t.targetName} <b className="text-foreground">{t.count}</b></span>
                ))}
              </div>
            )}
          </div>
          <div className="border bg-card rounded-sm">
            <div className="grid grid-cols-[1fr_70px_70px_1fr_90px] gap-2 px-3 py-1.5 border-b eyebrow">
              <span>Name</span><span className="text-right">Entities</span><span className="text-right">Physical</span><span>Targets</span><span className="text-right">Updated</span>
            </div>
            {models.isLoading && Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-9 m-2" />)}
            {models.isError && (
              <div className="p-4 text-[12px]">Could not load models. <button className="text-primary underline" onClick={() => models.refetch()}>Retry</button></div>
            )}
            {models.data?.length === 0 && (
              <div className="p-10 text-center">
                <div className="font-cond text-lg font-semibold">An empty table.</div>
                <p className="text-muted-foreground text-[12.5px] mt-1 mb-4">Paste DDL, upload a spreadsheet of entities, or start from a blank logical model.</p>
                <Link href="/models/new" className="inline-flex items-center gap-1.5 h-8 px-3 rounded-sm border text-[12px] hover:bg-secondary" data-testid="link-empty-new-model"><Plus className="w-3.5 h-3.5" /> Import first model</Link>
              </div>
            )}
            {models.data?.map((m) => (
              <Link key={m.id} href={`/models/${m.id}`} data-testid={`row-model-${m.id}`} className="grid grid-cols-[1fr_70px_70px_1fr_90px] gap-2 px-3 py-2 border-b last:border-b-0 hover:bg-secondary/60 items-center group">
                <span className="min-w-0">
                  <span className="font-medium group-hover:text-primary">{m.name}</span>
                  {m.sourceType && <span className="ml-2 font-mono text-[9.5px] uppercase text-muted-foreground border px-1 rounded-[2px]">{m.sourceType}</span>}
                  {m.description && <span className="block text-[11.5px] text-muted-foreground truncate">{m.description}</span>}
                </span>
                <span className="text-right font-mono tabular-nums">{m.entityCount}</span>
                <span className="text-right font-mono tabular-nums">{m.physicalDiagramCount}</span>
                <span className="flex flex-wrap gap-1">{m.targets.map((t) => <span key={t} className="text-[10.5px] px-1.5 bg-accent text-accent-foreground rounded-[2px]">{t}</span>)}</span>
                <span className="text-right text-[11px] text-muted-foreground">{ago(m.updatedAt)}</span>
              </Link>
            ))}
          </div>
        </section>

        <section>
          <h2 className="eyebrow mb-2">Recent activity</h2>
          <div className="border-l-2 border-border pl-3 space-y-2.5">
            {activity.isLoading && Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-8" />)}
            {activity.data?.length === 0 && <div className="text-muted-foreground text-[12px]">Nothing yet. Edits from you and the architects land here.</div>}
            {activity.data?.map((a) => (
              <div key={a.id} className="text-[12px]" data-testid={`activity-${a.id}`}>
                <div className="flex items-center gap-1.5">
                  <ActorTag actor={a.actor} />
                  <span className="text-muted-foreground text-[10.5px]">{ago(a.createdAt)}</span>
                </div>
                {a.modelId ? (
                  <Link href={`/models/${a.modelId}/diagrams/${a.diagramId}`} className="hover:text-primary">{a.summary}</Link>
                ) : (
                  <span>{a.summary}</span>
                )}
                {a.diagramName && <div className="text-[10.5px] text-muted-foreground font-mono">{a.diagramName}</div>}
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
