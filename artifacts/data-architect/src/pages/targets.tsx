import { Link } from "wouter";
import { ArrowRight } from "lucide-react";
import { useListTargets } from "@workspace/api-client-react";
import { PageHeader } from "@/components/shell";
import { Skeleton } from "@/components/ui/skeleton";

export default function Targets() {
  const targets = useListTargets();
  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow="Target architects" title="One expert per platform" />
      <div className="p-6 max-w-5xl">
        <p className="text-muted-foreground max-w-2xl mb-5">Each architect carries a knowledge pack: a persona, naming conventions, a type mapping table and a list of best practices. Edit them to make the architect argue the way your team does.</p>
        {targets.isLoading && <Skeleton className="h-32" />}
        {targets.isError && <button className="text-primary underline" onClick={() => targets.refetch()}>Could not load. Retry</button>}
        <div className="border-t">
          {targets.data?.map((t) => (
            <Link key={t.id} href={`/targets/${t.id}`} data-testid={`row-target-${t.id}`} className="grid md:grid-cols-[260px_1fr_180px_20px] gap-4 items-center py-4 border-b group">
              <div>
                <div className="font-mono text-[10px] uppercase tracking-wider text-primary">{t.family}</div>
                <div className="font-cond text-[20px] font-semibold group-hover:text-primary">{t.name}</div>
              </div>
              <div className="text-[12.5px] text-muted-foreground">{t.description}<div className="flex gap-1 mt-1.5">{t.outputFormats.map((f) => <span key={f.id} className="font-mono text-[10px] border px-1 rounded-[2px] text-foreground/70">{f.label}</span>)}</div></div>
              <div className="font-mono text-[11px] text-muted-foreground space-y-0.5">
                <div><b className="text-foreground">{t.enabledPracticeCount}</b>/{t.practiceCount} practices on</div>
                <div><b className="text-foreground">{t.diagramCount}</b> diagrams designed</div>
              </div>
              <ArrowRight className="w-4 h-4 text-muted-foreground group-hover:text-primary" />
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}
