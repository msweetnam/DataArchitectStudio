import { Loader2, AlertTriangle, X } from "lucide-react";
import type { DemandBinding } from "@workspace/api-client-react";
import { Btn } from "@/components/shell";
import { bytes } from "@/components/sources/upload";
import type { DemandPending } from "./hooks";

export const KIND_LABEL: Record<string, string> = { measure: "Measure", attribute: "Attribute", filter: "Filter", grain: "Grain", join: "Join", kpi: "KPI" };
export const FILE_KIND: Record<string, string> = { sql: "SQL", report: "Report", bi: "BI report", document: "Document" };

export function KindPill({ kind }: { kind: string }) {
  const c: Record<string, string> = {
    measure: "text-primary border-primary/40",
    kpi: "text-primary border-primary/40",
    attribute: "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40",
    grain: "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40",
    filter: "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/50",
    join: "text-muted-foreground",
  };
  return <span className={`inline-flex font-mono text-[9.5px] uppercase tracking-wider border px-1.5 rounded-[2px] ${c[kind] ?? ""}`}>{KIND_LABEL[kind] ?? kind}</span>;
}

export function FromDemandPill({ title }: { title?: string }) {
  return (
    <span className="inline-flex font-mono text-[9.5px] uppercase tracking-wider border border-dashed border-primary/60 text-primary px-1.5 rounded-[2px]" title={title ?? "Inferred from how demand files use it, not read from a real source file"}>
      Built from demand
    </span>
  );
}

const MATCH: Record<string, { label: string; c: string; title: string }> = {
  exact: { label: "Same name", c: "text-[hsl(var(--teal))]", title: "The demand names this field exactly" },
  close: { label: "Close name", c: "text-[hsl(var(--amber))]", title: "Names differ a little; listed as an assumption" },
  assumed: { label: "Assumed", c: "text-[hsl(var(--amber))]", title: "Several fields fit, or the table was a guess; listed as an assumption" },
  demand: { label: "From demand", c: "text-primary", title: "No source has it; built from how demand uses it" },
  user: { label: "Set by you", c: "text-[hsl(var(--teal))]", title: "You chose or confirmed this field" },
};

export function BindingLine({ b }: { b: DemandBinding }) {
  const m = MATCH[b.match] ?? MATCH["exact"]!;
  return (
    <span className="inline-flex items-center gap-1.5 min-w-0" title={b.note}>
      <span className={`font-mono text-[11px] truncate ${b.problem ? "text-destructive line-through" : ""}`}>{b.tableName}.{b.fieldName}</span>
      <span className={`font-mono text-[9.5px] uppercase ${m.c}`} title={m.title}>{b.movedFromDemand ? "Real file took over" : m.label}</span>
    </span>
  );
}

export function PendingList({ pending, onCancel, onClear }: { pending: DemandPending[]; onCancel: () => void; onClear: () => void }) {
  if (!pending.length) return null;
  const busy = pending.some((p) => !p.error);
  return (
    <div className="space-y-1 text-[12px]">
      {pending.map((p) => (
        <div key={p.name} className={`flex items-center gap-2 ${p.error ? "text-destructive" : "text-muted-foreground"}`} data-testid="row-demand-pending">
          {p.error ? <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> : <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
          <span className="truncate">{p.error ?? `Reading ${p.name} (${bytes(p.size)})${p.ai ? " with the AI — this can take a minute" : ""}…`}</span>
          {p.error && <button onClick={onClear} className="ml-auto" title="Dismiss"><X className="w-3.5 h-3.5" /></button>}
        </div>
      ))}
      {busy && (
        <Btn variant="outline" className="h-6 text-[11.5px]" onClick={onCancel} data-testid="button-cancel-demand">
          <X className="w-3 h-3" /> Cancel
        </Btn>
      )}
    </div>
  );
}
