import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Loader2, Sparkles, RefreshCw, X } from "lucide-react";
import {
  useGetDesign,
  getGetDesignQueryKey,
  getGetModelQueryKey,
  getListModelsQueryKey,
  startDesign,
  cancelDesign,
} from "@workspace/api-client-react";
import type { DiagramSummary } from "@workspace/api-client-react";
import { Btn } from "@/components/shell";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { apiError } from "@/components/wb/ctx";
import { StyleBadge, StylePicker, styleArchitect, styleGuidanceExample, type DesignStyleId } from "./design-style";

export const DESIGN_BUSY = ["designing", "revising", "proposing"];

/** One numbered step of the model flow: sources → logical model → physical models. */
export function Step({ n, title, hint, done, actions, children, testid }: { n: number; title: React.ReactNode; hint: string; done: boolean; actions?: React.ReactNode; children: React.ReactNode; testid: string }) {
  return (
    <section className="grid grid-cols-[28px_1fr] gap-x-3" data-testid={testid}>
      <div className="flex flex-col items-center">
        <span className={`w-6 h-6 rounded-full grid place-items-center font-mono text-[11px] border ${done ? "bg-foreground text-background border-foreground" : "bg-card text-muted-foreground"}`}>{n}</span>
        <span className="flex-1 w-px bg-border mt-1" />
      </div>
      <div className="min-w-0 pb-2">
        <div className="flex items-start justify-between gap-3 mb-2">
          <div>
            <h2 className="font-cond text-[17px] font-semibold leading-tight">{title}</h2>
            <p className="text-[12px] text-muted-foreground">{hint}</p>
          </div>
          {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
        </div>
        <div className="space-y-4">{children}</div>
      </div>
    </section>
  );
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Step 2: generate the logical model from every source and demand file, update it for what is new, or redesign it. */
export function LogicalStep({ modelId, logical }: { modelId: number; logical: DiagramSummary | undefined }) {
  const qc = useQueryClient();
  const q = useGetDesign(modelId, { query: { queryKey: getGetDesignQueryKey(modelId), refetchInterval: (query) => (DESIGN_BUSY.includes(query.state.data?.status ?? "") ? 3000 : false) } });
  const v = q.data;
  const [dialog, setDialog] = useState<null | "generate" | "redesign">(null);
  const [instructions, setInstructions] = useState("");
  const [style, setStyle] = useState<DesignStyleId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const busy = DESIGN_BUSY.includes(v?.status ?? "");

  // when the architect finishes, the logical diagram's counts and the physical steps change
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
      qc.invalidateQueries({ queryKey: getListModelsQueryKey() });
    }
    wasBusy.current = busy;
  }, [busy, qc, modelId]);

  if (!v) return null;
  const designed = !!v.designedAt;
  const hasTables = v.tables.length > 0;
  const hasSources = v.sourceTables.length > 0;
  const facts = v.tables.filter((t) => t.role === "fact").length;
  const dims = v.tables.filter((t) => t.role === "dimension").length;
  const served = v.coverage.filter((c) => c.status === "served").length;
  const active = v.assumptions.filter((a) => a.status === "active").length;
  const toReview = v.proposals.filter((p) => p.status === "pending" || p.status === "auto").length;
  const newStuff = v.pending.fields + v.pending.items;
  const oltp = v.style === "oltp";
  const chosen = style ?? v.style;
  const chosenDef = v.styles.find((s) => s.id === chosen);
  const entities = v.tables.filter((t) => t.role === "entity").length;
  const refs = v.tables.filter((t) => t.role === "reference").length;
  const assocs = v.tables.filter((t) => t.role === "associative").length;

  const run = (opts: { replace?: boolean; update?: boolean; instructions?: string; style?: DesignStyleId }) => {
    setError(null);
    setStarting(true);
    startDesign(modelId, opts)
      .then(() => { setDialog(null); setStyle(null); }, (e) => setError(apiError(e, "The architect could not start.")))
      .finally(() => {
        setStarting(false);
        qc.invalidateQueries({ queryKey: getGetDesignQueryKey(modelId) });
      });
  };
  const primary = () => (designed && hasTables ? run({ update: true }) : setDialog("generate"));
  const architect = styleArchitect;
  const lake = v.style === "lakehouse" || v.style === "datalake";
  const designedAs: Record<string, string> = {
    star: "Star schema design by the Kimball architect.",
    oltp: "Normalized (OLTP) design by the OLTP architect.",
    lakehouse: "Layered lakehouse design (raw, cleaned, serving) by the Lakehouse architect.",
    datalake: "Data lake design (raw and curated zones) by the Data lake architect.",
    timeseries: "Time series design (measurements, rollups and series) by the Time series architect.",
    document: "Document design (collections with embedded and referenced sub-documents) by the Document architect.",
    keyvalue: "Key-value design (item types, key formats and secondary indexes) by the Key-value architect.",
  };
  const lakeIssues = v.styleChecks.filter((c) => c.severity !== "info").length;
  const nosql = v.style === "timeseries" || v.style === "document" || v.style === "keyvalue";
  const tsKind = (k: string) => v.tables.filter((t) => t.styleOptions.some((o) => o.key === "tsKind" && o.value.toLowerCase() === k)).length;
  const nosqlCounts: [number, string, string][] =
    v.style === "timeseries"
      ? [[tsKind("measurement"), "measurement", "measurements"], [tsKind("rollup"), "rollup", "rollups"], [tsKind("series"), "series table", "series tables"]]
      : v.style === "document"
        ? [[v.tables.length, "collection", "collections"], [v.tables.reduce((n, t) => n + t.columns.filter((c) => /^(object|array)/i.test(c.dataType)).length, 0), "embedded structure", "embedded structures"]]
        : [[new Set(v.tables.map((t) => t.styleOptions.find((o) => o.key === "kvTable")?.value ?? "")).size, "key-value table", "key-value tables"], [v.tables.length, "item type", "item types"]];

  return (
    <Step
      n={2}
      testid="step-logical"
      title={(<span className="flex items-center gap-2">Logical model {designed && <StyleBadge style={v.style} />}</span>)}
      done={designed && hasTables}
      hint={designed ? `${designedAs[v.style] ?? designedAs.star} Update works in what is new in the sources and demand; each change is flagged for you to accept or undo.` : "Choose a design style: a star schema (facts, conformed dimensions and a bus matrix), a normalized OLTP model, a layered lakehouse, a data lake of raw and curated zones, a time series, document or key-value model, designed from every source and demand file."}
      actions={
        <>
          {designed && hasTables && (
            <Btn variant="outline" className="h-8" disabled={busy || starting} onClick={() => setDialog("redesign")} data-testid="button-redesign-logical">Redesign from scratch</Btn>
          )}
          <Btn variant="primary" className="h-8" disabled={busy || starting || !hasSources} title={!hasSources ? "Add at least one source or demand file first" : undefined} onClick={primary} data-testid="button-generate-logical">
            {busy || starting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : designed ? <RefreshCw className="w-3.5 h-3.5" /> : <Sparkles className="w-3.5 h-3.5" />}
            {designed && hasTables ? "Update logical model" : "Generate logical model"}
          </Btn>
        </>
      }
    >
      <div className="border bg-card rounded-sm text-[12px]" data-testid="text-design-section">
        <div className="px-3 py-2.5">
          {busy ? (
            <span className="flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
              {v.statusMessage ?? "The architect is working"}
              {v.status !== "proposing" && (
                <Btn variant="outline" className="h-6 ml-auto" onClick={() => cancelDesign(modelId).finally(() => qc.invalidateQueries({ queryKey: getGetDesignQueryKey(modelId) }))} data-testid="button-cancel-design"><X className="w-3 h-3" /> Cancel</Btn>
              )}
            </span>
          ) : designed ? (
            <div className="flex flex-wrap items-baseline gap-5">
              {nosql ? (
                <>
                  {nosqlCounts.map(([n, one, many]) => <span key={one} data-testid={`count-${one.replace(/ /g, "-")}`}><b className="font-mono">{n}</b> {n === 1 ? one : many}</span>)}
                  <span className={lakeIssues ? "text-[hsl(var(--amber))]" : "text-muted-foreground"}><b className="font-mono">{lakeIssues}</b> {v.styleLabel.toLowerCase()} issues</span>
                </>
              ) : lake ? (
                <>
                  {v.zones.filter((z) => z.id !== "none").map((z) => (
                    <span key={z.id} data-testid={`count-zone-${z.id}`}><b className="font-mono">{z.entityIds.length}</b> {z.label.replace(/ zone$/, "").toLowerCase()}</span>
                  ))}
                  <span className={lakeIssues ? "text-[hsl(var(--amber))]" : "text-muted-foreground"}><b className="font-mono">{lakeIssues}</b> {v.style === "lakehouse" ? "layer" : "zone"} issues</span>
                </>
              ) : oltp ? (
                <>
                  <span><b className="font-mono">{v.subjectAreas.length}</b> {v.subjectAreas.length === 1 ? "subject area" : "subject areas"}</span>
                  <span><b className="font-mono">{entities}</b> {entities === 1 ? "entity" : "entities"}</span>
                  <span><b className="font-mono">{refs}</b> reference</span>
                  {assocs > 0 && <span><b className="font-mono">{assocs}</b> associative</span>}
                  <span className={v.styleChecks.some((c) => c.severity !== "info") ? "text-[hsl(var(--amber))]" : "text-muted-foreground"}><b className="font-mono">{v.styleChecks.filter((c) => c.severity !== "info").length}</b> normalization issues</span>
                </>
              ) : (
                <>
                  <span><b className="font-mono">{facts}</b> {facts === 1 ? "fact" : "facts"}</span>
                  <span><b className="font-mono">{dims}</b> {dims === 1 ? "dimension" : "dimensions"}</span>
                  <span><b className="font-mono">{v.busMatrix.dimensions.filter((d) => d.conformed).length}</b> conformed</span>
                </>
              )}
              <span><b className="font-mono">{served}/{v.coverage.length}</b> demand served</span>
              <span className={active ? "text-[hsl(var(--amber))]" : ""}><b className="font-mono">{active}</b> assumptions</span>
              <span className={v.problems.length ? "text-destructive" : "text-muted-foreground"}><b className="font-mono">{v.problems.length}</b> problems</span>
              {toReview > 0 && <span className="text-primary"><b className="font-mono">{toReview}</b> {toReview === 1 ? "update" : "updates"} to review</span>}
              <span className="ml-auto flex items-center gap-4">
                <Link href={`/models/${modelId}/design`} className="text-primary inline-flex items-center gap-1 hover:underline" data-testid="link-open-design">Open design <ArrowRight className="w-3 h-3" /></Link>
                {logical && <Link href={`/models/${modelId}/diagrams/${logical.id}`} className="text-primary inline-flex items-center gap-1 hover:underline" data-testid="link-open-logical">Open diagram <ArrowRight className="w-3 h-3" /></Link>}
              </span>
            </div>
          ) : (
            <span className="flex items-center gap-2 text-muted-foreground">
              <Sparkles className="w-3.5 h-3.5 text-primary" />
              {hasSources ? "No logical model yet. Generate it when the sources (and any demand) are in." : "Add sources or demand files in step 1 first."}
              {hasTables && logical && <Link href={`/models/${modelId}/diagrams/${logical.id}`} className="ml-auto text-primary hover:underline">{plural(logical.entityCount, "table")} drawn by hand</Link>}
            </span>
          )}
        </div>
        {!busy && designed && newStuff > 0 && (
          <div className="px-3 py-1.5 border-t text-[11.5px] text-[hsl(var(--amber))]" data-testid="text-logical-pending">
            {[v.pending.fields && plural(v.pending.fields, "new source field"), v.pending.items && plural(v.pending.items, "new demand item")].filter(Boolean).join(" and ")} not worked into the logical model yet. Update to bring them in.
          </div>
        )}
        {!busy && v.statusMessage && (
          <div className={`px-3 py-1.5 border-t text-[11.5px] ${v.status === "failed" ? "text-destructive" : "text-muted-foreground"}`} data-testid="text-logical-status">{v.statusMessage}</div>
        )}
        {error && !dialog && <div className="px-3 py-1.5 border-t text-[11.5px] text-destructive" data-testid="text-logical-error">{error}</div>}
      </div>

      <Dialog open={!!dialog} onOpenChange={(o) => { if (!o) { setDialog(null); setError(null); setStyle(null); } }}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle className="font-cond">{dialog === "redesign" ? "Redesign the logical model" : "Generate logical model"}</DialogTitle></DialogHeader>
          <div className="space-y-3 text-[12.5px]">
            <StylePicker styles={v.styles} value={chosen} onChange={setStyle} />
            <p className="text-muted-foreground">The {architect(chosenDef?.id)} reads every source and demand file together and designs the logical model. Where sources overlap or demand can be read more than one way, it makes the call and lists it as an assumption you can reverse.</p>
            {(dialog === "redesign" || hasTables) && (
              <div className="border-l-2 border-destructive/60 pl-2">
                This replaces the {plural(v.tables.length, "table")} in the logical model (you can undo it in the diagram). Your locked manual changes are applied again afterwards. Physical models are not changed until you update them in step 3.
              </div>
            )}
            <label className="block"><span className="eyebrow">Guidance for the architect · optional</span><Textarea className="mt-1 text-[12.5px]" rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder={styleGuidanceExample(chosen)} data-testid="input-design-instructions" /></label>
            {error && <div className="text-destructive text-[12px]">{error}</div>}
          </div>
          <DialogFooter>
            <Btn variant="outline" onClick={() => setDialog(null)}>Cancel</Btn>
            <Btn
              variant={dialog === "redesign" || hasTables ? "danger" : "primary"}
              disabled={starting}
              onClick={() => run({ replace: dialog === "redesign" || hasTables, instructions: instructions.trim() || undefined, style: chosen })}
              data-testid="button-start-logical"
            >
              {starting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />} {dialog === "redesign" ? "Redesign" : "Generate"}
            </Btn>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Step>
  );
}
