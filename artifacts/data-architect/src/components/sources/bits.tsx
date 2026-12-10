import type { SourceLink } from "@workspace/api-client-react";

export function StructurePill({ s }: { s: string }) {
  const c = s === "stated" ? "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40" : "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/50";
  return (
    <span className={`inline-flex font-mono text-[9.5px] uppercase tracking-wider border px-1.5 rounded-[2px] ${c}`} title={s === "stated" ? "The file states its structure" : "The app worked the structure out from the data"}>
      {s === "stated" ? "Stated" : "Worked out"}
    </span>
  );
}

export function LinkStatusPill({ l }: { l: SourceLink }) {
  if (l.status === "suggested")
    return <span className="inline-flex font-mono text-[9.5px] uppercase tracking-wider border border-dashed border-[hsl(var(--amber))]/70 text-[hsl(var(--amber))] px-1.5 rounded-[2px]">Unconfirmed</span>;
  if (l.status === "rejected") return <span className="inline-flex font-mono text-[9.5px] uppercase tracking-wider border px-1.5 rounded-[2px] text-muted-foreground line-through">Rejected</span>;
  const by = l.origin === "declared" ? "Declared" : l.origin === "nested" ? "Nested" : "Confirmed";
  return <span className="inline-flex font-mono text-[9.5px] uppercase tracking-wider border border-[hsl(var(--teal))]/40 text-[hsl(var(--teal))] px-1.5 rounded-[2px]">{by}</span>;
}

export function Confidence({ value, note }: { value: number; note: string }) {
  const pct = Math.round(value * 100);
  const c = value >= 0.85 ? "bg-[hsl(var(--teal))]" : value >= 0.45 ? "bg-[hsl(var(--amber))]" : "bg-destructive";
  return (
    <span className="inline-flex items-center gap-1.5" title={note}>
      <span className="w-10 h-1.5 bg-secondary rounded-full overflow-hidden"><span className={`block h-full ${c}`} style={{ width: `${pct}%` }} /></span>
      <span className="font-mono text-[10px] tabular-nums text-muted-foreground">{pct}%</span>
    </span>
  );
}
