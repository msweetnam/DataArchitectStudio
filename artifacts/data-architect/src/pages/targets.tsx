import { Link } from "wouter";
import { ArrowRight } from "lucide-react";
import { useListTargets, type Target } from "@workspace/api-client-react";
import { PageHeader } from "@/components/shell";
import { Skeleton } from "@/components/ui/skeleton";

function Row({ t }: { t: Target }) {
  const logical = t.family === "logical";
  return (
    <Link href={`/targets/${t.id}`} data-testid={`row-target-${t.id}`} className="grid md:grid-cols-[260px_1fr_180px_20px] gap-4 items-center py-4 border-b group">
      <div>
        <div className="font-mono text-[10px] uppercase tracking-wider text-primary">{logical ? "logical model" : t.family}</div>
        <div className="font-cond text-[20px] font-semibold group-hover:text-primary">{t.name}</div>
      </div>
      <div className="text-[12.5px] text-muted-foreground">{t.description}<div className="flex gap-1 mt-1.5">{t.outputFormats.map((f) => <span key={f.id} className="font-mono text-[10px] border px-1 rounded-[2px] text-foreground/70">{f.label}</span>)}</div></div>
      <div className="font-mono text-[11px] text-muted-foreground space-y-0.5">
        <div><b className="text-foreground">{t.enabledPracticeCount}</b>/{t.practiceCount} practices on</div>
        {!logical && <div><b className="text-foreground">{t.diagramCount}</b> diagrams designed</div>}
      </div>
      <ArrowRight className="w-4 h-4 text-muted-foreground group-hover:text-primary" />
    </Link>
  );
}

export default function Targets() {
  const targets = useListTargets();
  const logical = targets.data?.filter((t) => t.family === "logical") ?? [];
  const physical = targets.data?.filter((t) => t.family !== "logical") ?? [];
  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow="Architects" title="One expert per job" />
      <div className="p-6 max-w-5xl space-y-8">
        <p className="text-muted-foreground max-w-2xl">Each architect carries a knowledge pack: a persona, naming conventions and a list of best practices (platform architects also have a type mapping table). Edit them to make the architect argue the way your team does.</p>
        {targets.isLoading && <Skeleton className="h-32" />}
        {targets.isError && <button className="text-primary underline" onClick={() => targets.refetch()}>Could not load. Retry</button>}
        {logical.length > 0 && (
          <section>
            <h2 className="eyebrow mb-1">Logical model architects</h2>
            <p className="text-[12px] text-muted-foreground mb-2">Design each model's logical model from its sources and demand, one architect per design style: the Kimball architect for star schemas, the OLTP architect for normalized models, the Lakehouse architect for layered lakehouses, the Data lake architect for raw and curated zones, and the Time series, Document and Key-value architects for those NoSQL-shaped models.</p>
            <div className="border-t">{logical.map((t) => <Row key={t.id} t={t} />)}</div>
          </section>
        )}
        {physical.length > 0 && (
          <section>
            <h2 className="eyebrow mb-1">Platform architects</h2>
            <p className="text-[12px] text-muted-foreground mb-2">Implement the logical model on a target platform.</p>
            <div className="border-t">{physical.map((t) => <Row key={t.id} t={t} />)}</div>
          </section>
        )}
      </div>
    </div>
  );
}
