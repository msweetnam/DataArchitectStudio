import { useState } from "react";
import { ManualConflicts } from "@/components/sources/manual";
import { Link, useParams, useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2, Sparkles, X, Undo2, MessageSquareText, AlertTriangle, Check, Ban, ExternalLink } from "lucide-react";
import {
  useGetDesign,
  getGetDesignQueryKey,
  useGetModel,
  getGetModelQueryKey,
  startDesign,
  cancelDesign,
  reviseDesignAssumption,
  applyDesignProposal,
  dismissDesignProposal,
  acceptDesignUpdate,
  setSwapTypes,
  undoDesignUpdate,
  getListDiagramFindingsQueryKey,
  getGetDiagramQueryKey,
  getListModelJobsQueryKey,
} from "@workspace/api-client-react";
import type { DesignView, DesignAssumption, DesignTable } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { apiError } from "@/components/wb/ctx";
import { TableLineage, FieldChips } from "@/components/design/lineage";
import { Markdown } from "@/lib/text";
import { JobPanel } from "@/components/jobs/job-progress";
import { StyleBadge, StylePicker, type DesignStyleId } from "@/components/model/design-style";
import { NoSqlOverview, StyleOutput, isNoSql, structMark } from "@/components/design/nosql";

type Tab = "overview" | "tables" | "demand" | "assumptions" | "changes" | "output";
const BUSY = ["designing", "revising", "proposing"];
const ROLE_ORDER = ["fact", "dimension", "bridge", "reference", "entity", "associative", "staging"];

function BusMatrix({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  const { rows, dimensions } = v.busMatrix;
  if (!rows.length) return <div className="text-muted-foreground text-[12.5px]">No fact tables yet.</div>;
  return (
    <div className="overflow-x-auto border rounded-sm bg-card" data-testid="table-bus-matrix">
      <table className="text-[12px] border-collapse">
        <thead>
          <tr className="border-b bg-secondary/40">
            <th className="text-left px-3 py-2 font-medium min-w-[220px]">Business process · fact · grain</th>
            {dimensions.map((d) => (
              <th key={d.entityId} className="px-2 py-2 font-mono text-[11px] font-medium align-bottom">
                <button onClick={() => onTable(d.entityId)} className="hover:text-primary [writing-mode:vertical-rl] rotate-180 whitespace-nowrap">{d.name}</button>
                {d.conformed && <div className="text-[9.5px] uppercase tracking-wide text-[hsl(var(--teal))] mt-1" title="Shared by two or more facts">conformed</div>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.factEntityId} className="border-b last:border-0" data-testid={`bus-row-${r.factEntityId}`}>
              <td className="px-3 py-2">
                <div className="font-medium">{r.process}</div>
                <button onClick={() => onTable(r.factEntityId)} className="font-mono text-[11px] text-primary hover:underline">{r.fact}</button>
                <div className="text-[11px] text-muted-foreground">{r.grain || "grain not stated"}</div>
              </td>
              {dimensions.map((d) => (
                <td key={d.entityId} className="text-center px-2">{r.dimensionEntityIds.includes(d.entityId) ? <span className="inline-block w-2.5 h-2.5 rounded-full bg-primary" /> : null}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** OLTP overview: subject areas with their entities, and the normalization issues the style's checks found. */
function OltpOverview({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  const byId = new Map(v.tables.map((t) => [t.entityId, t]));
  const issues = [...v.styleChecks].sort((a, b) => ["critical", "warning", "info"].indexOf(a.severity) - ["critical", "warning", "info"].indexOf(b.severity));
  return (
    <>
      <section>
        <h2 className="eyebrow mb-2">Subject areas</h2>
        {!v.subjectAreas.length ? (
          <div className="text-muted-foreground text-[12.5px]">No entities yet.</div>
        ) : (
          <div className="grid gap-2 md:grid-cols-2" data-testid="list-subject-areas">
            {v.subjectAreas.map((a) => (
              <div key={a.name} className="border bg-card rounded-sm p-3 text-[12.5px]" data-testid={`subject-area-${a.name}`}>
                <div className="flex items-baseline justify-between gap-2">
                  <div className="font-medium">{a.name}</div>
                  <div className="font-mono text-[10.5px] text-muted-foreground">{a.entityIds.length} {a.entityIds.length === 1 ? "table" : "tables"}</div>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1 mt-1.5">
                  {a.entityIds.map((id) => {
                    const t = byId.get(id);
                    if (!t) return null;
                    return (
                      <button key={id} onClick={() => onTable(id)} className="font-mono text-[11.5px] text-primary hover:underline" title={t.role}>
                        {t.name}{t.role !== "entity" && <span className="text-muted-foreground text-[10px]"> · {t.role === "reference" ? "ref" : "assoc"}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      <section>
        <h2 className="eyebrow mb-2">Normalization issues</h2>
        {!issues.length ? (
          <div className="text-muted-foreground text-[12.5px] flex items-center gap-1.5" data-testid="text-no-normalization-issues"><Check className="w-3.5 h-3.5 text-[hsl(var(--teal))]" />No normalization issues found.</div>
        ) : (
          <div className="border bg-card rounded-sm divide-y" data-testid="list-normalization-issues">
            {issues.map((i, n) => (
              <div key={n} className="px-3 py-2 text-[12.5px] flex gap-2">
                <AlertTriangle className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${i.severity === "info" ? "text-muted-foreground" : i.severity === "critical" ? "text-destructive" : "text-[hsl(var(--amber))]"}`} />
                <div className="min-w-0">
                  <div>{i.entityId ? <button onClick={() => onTable(i.entityId!)} className="hover:text-primary text-left">{i.message}</button> : i.message}</div>
                  {i.suggestion && <div className="text-[11.5px] text-muted-foreground">{i.suggestion}</div>}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}

/** Lakehouse and Data lake: tables by zone (raw → curated, or raw → cleaned → serving) and the style's checks. */
function ZonesOverview({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  const byId = new Map(v.tables.map((t) => [t.entityId, t]));
  const issues = [...v.styleChecks].sort((a, b) => ["critical", "warning", "info"].indexOf(a.severity) - ["critical", "warning", "info"].indexOf(b.severity));
  const word = v.style === "lakehouse" ? "Layers" : "Zones";
  const cols = v.zones.length >= 3 ? "md:grid-cols-3" : "md:grid-cols-2";
  return (
    <>
      <section>
        <h2 className="eyebrow mb-2">{word}</h2>
        <div className={`grid gap-2 ${cols}`} data-testid="list-zones">
          {v.zones.map((z) => (
            <div key={z.id} className={`border bg-card rounded-sm p-3 text-[12.5px] ${z.id === "none" ? "border-[hsl(var(--amber))]/50" : ""}`} data-testid={`zone-${z.id}`}>
              <div className="flex items-baseline justify-between gap-2">
                <div className="font-medium">{z.label}</div>
                <div className="font-mono text-[10.5px] text-muted-foreground">{z.entityIds.length} {z.entityIds.length === 1 ? "table" : "tables"}</div>
              </div>
              <div className="text-[11.5px] text-muted-foreground mt-0.5">{z.definition}</div>
              <div className="mt-2 space-y-1.5">
                {z.entityIds.map((id) => {
                  const t = byId.get(id);
                  if (!t) return null;
                  const meta = [t.format, t.mergeKeys && `merge on ${t.mergeKeys}`, t.partitionBy && `partitioned by ${t.partitionBy}`, t.history && t.history !== "none" && `history ${t.history}`].filter(Boolean).join(" · ");
                  return (
                    <div key={id}>
                      <button onClick={() => onTable(id)} className="font-mono text-[11.5px] text-primary hover:underline text-left" title={t.definition}>{t.name}</button>
                      {meta && <div className="text-[10.5px] text-muted-foreground font-mono">{meta}</div>}
                      {t.consumers && <div className="text-[10.5px] text-muted-foreground">For {t.consumers}</div>}
                    </div>
                  );
                })}
                {!z.entityIds.length && <div className="text-[11.5px] text-muted-foreground">No tables.</div>}
              </div>
            </div>
          ))}
        </div>
      </section>
      <section>
        <h2 className="eyebrow mb-2">{v.style === "lakehouse" ? "Lakehouse checks" : "Data lake checks"}</h2>
        {!issues.length ? (
          <div className="text-muted-foreground text-[12.5px] flex items-center gap-1.5" data-testid="text-no-zone-issues"><Check className="w-3.5 h-3.5 text-[hsl(var(--teal))]" />No issues found.</div>
        ) : (
          <div className="border bg-card rounded-sm divide-y" data-testid="list-zone-issues">
            {issues.map((i, n) => (
              <div key={n} className="px-3 py-2 text-[12.5px] flex gap-2">
                <AlertTriangle className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${i.severity === "info" ? "text-muted-foreground" : i.severity === "critical" ? "text-destructive" : "text-[hsl(var(--amber))]"}`} />
                <div className="min-w-0">
                  <div>{i.entityId ? <button onClick={() => onTable(i.entityId!)} className="hover:text-primary text-left">{i.message}</button> : i.message}</div>
                  {i.suggestion && <div className="text-[11.5px] text-muted-foreground">{i.suggestion}</div>}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}

function Overview({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  if (isNoSql(v.style))
    return (
      <div className="p-6 space-y-6 max-w-[1100px]">
        {v.summary && <div className="border bg-card rounded-sm p-4 text-[13px] leading-relaxed" data-testid="text-design-summary"><Markdown text={v.summary} /></div>}
        <NoSqlOverview v={v} onTable={onTable} />
      </div>
    );
  if (v.style === "lakehouse" || v.style === "datalake")
    return (
      <div className="p-6 space-y-6 max-w-[1100px]">
        {v.summary && <div className="border bg-card rounded-sm p-4 text-[13px] leading-relaxed" data-testid="text-design-summary"><Markdown text={v.summary} /></div>}
        <ZonesOverview v={v} onTable={onTable} />
      </div>
    );
  if (v.style === "oltp")
    return (
      <div className="p-6 space-y-6 max-w-[1100px]">
        {v.summary && <div className="border bg-card rounded-sm p-4 text-[13px] leading-relaxed" data-testid="text-design-summary"><Markdown text={v.summary} /></div>}
        <OltpOverview v={v} onTable={onTable} />
      </div>
    );
  return (
    <div className="p-6 space-y-6 max-w-[1100px]">
      {v.summary && <div className="border bg-card rounded-sm p-4 text-[13px] leading-relaxed" data-testid="text-design-summary"><Markdown text={v.summary} /></div>}
      {v.styleChecks.length > 0 && (
        <div className="border bg-card rounded-sm divide-y" data-testid="list-star-checks">
          {v.styleChecks.map((i, n) => (
            <div key={n} className="px-3 py-2 text-[12.5px] flex gap-2"><AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[hsl(var(--amber))]" /><div>{i.entityId ? <button onClick={() => onTable(i.entityId!)} className="hover:text-primary text-left">{i.message}</button> : i.message}{i.suggestion && <div className="text-[11.5px] text-muted-foreground">{i.suggestion}</div>}</div></div>
          ))}
        </div>
      )}
      <section>
        <h2 className="eyebrow mb-2">Bus matrix</h2>
        <BusMatrix v={v} onTable={onTable} />
      </section>
      {v.processes.length > 0 && (
        <section>
          <h2 className="eyebrow mb-2">Business processes</h2>
          <div className="grid gap-2 md:grid-cols-2">
            {v.processes.map((p) => (
              <div key={p.name} className="border bg-card rounded-sm p-3 text-[12.5px]">
                <div className="font-medium">{p.name}</div>
                <div className="text-muted-foreground">Grain: {p.grain || "not stated"}</div>
                {p.factEntityId ? <button onClick={() => onTable(p.factEntityId!)} className="font-mono text-[11.5px] text-primary hover:underline">{p.factTable}</button> : <span className="font-mono text-[11.5px]">{p.factTable}</span>}
                {p.description && <div className="text-[11.5px] mt-1">{p.description}</div>}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function Tables({ v, open, setOpen }: { v: DesignView; open: number | null; setOpen: (id: number) => void }) {
  const tables = [...v.tables].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.name.localeCompare(b.name));
  return (
    <div className="p-6 space-y-2">
      {tables.map((t) => (
        <button key={t.entityId} onClick={() => setOpen(t.entityId)} className={`w-full text-left border bg-card rounded-sm px-3 py-2 hover:bg-secondary/50 ${open === t.entityId ? "outline outline-1 outline-primary" : ""}`} data-testid={`row-design-table-${t.entityId}`}>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[10px] uppercase border rounded-sm px-1 text-muted-foreground">{t.role}</span>
            <span className="font-medium font-mono text-[13px]">{t.name}</span>
            {t.grain && <span className="text-[11.5px] text-muted-foreground truncate">· {t.grain}</span>}
            {t.history && <span className="text-[11px] text-muted-foreground">· {t.history}</span>}
            {t.subjectArea && <span className="text-[11px] text-muted-foreground">· {t.subjectArea}</span>}
            {t.zone && <span className="font-mono text-[10px] uppercase border rounded-sm px-1 text-[hsl(var(--amber))] border-[hsl(var(--amber))]/40">{t.zone}</span>}
            {t.format && <span className="text-[11px] text-muted-foreground">· {t.format}</span>}
            {t.partitionBy && <span className="text-[11px] text-muted-foreground">· by {t.partitionBy}</span>}
            {isNoSql(v.style) && t.styleOptions.filter((o) => ["tsKind", "interval", "partitionKey", "sortKey"].includes(o.key)).map((o) => <span key={o.key} className="text-[11px] text-muted-foreground font-mono truncate">· {o.value}</span>)}
            {t.problems.length > 0 && <span className="ml-auto text-destructive text-[11.5px] flex items-center gap-1"><AlertTriangle className="w-3 h-3" />{t.problems.length}</span>}
          </div>
          <div className="text-[11.5px] text-muted-foreground mt-0.5">
            {t.sources.length ? `From ${t.sources.map((s) => s.name).join(", ")}` : "No sources recorded"} · {t.columns.length} columns{t.joins.length ? ` · ${t.joins.length} join${t.joins.length === 1 ? "" : "s"}` : ""}
          </div>
        </button>
      ))}
    </div>
  );
}

function TablePanel({ v, t, onClose }: { v: DesignView; t: DesignTable; onClose: () => void }) {
  const assumptions = v.assumptions.filter((a) => t.assumptionIds.includes(a.id));
  return (
    <aside className="w-[440px] shrink-0 border-l bg-card p-4 overflow-y-auto scroll-thin space-y-4 text-[12.5px]" data-testid="panel-design-table">
      <div className="flex items-center justify-between">
        <span className="font-mono text-[10px] uppercase border rounded-sm px-1 text-muted-foreground">{t.role}</span>
        <div className="flex items-center gap-2">
          {v.diagramId && <Link href={`/models/${v.modelId}/diagrams/${v.diagramId}`} className="text-[11.5px] text-primary hover:underline inline-flex items-center gap-1">Open diagram <ExternalLink className="w-3 h-3" /></Link>}
          <button onClick={onClose}><X className="w-3.5 h-3.5" /></button>
        </div>
      </div>
      <h3 className="font-semibold font-mono text-[15px]">{t.name}</h3>
      {t.definition && <p>{t.definition}</p>}
      {t.subjectArea && <div className="text-[12px]">Subject area: {t.subjectArea}</div>}
      {(t.grain || t.history) && <div className="text-[12px]">{t.grain && <div>Grain: {t.grain}</div>}{t.history && <div>History: {t.history}</div>}</div>}
      {(t.zone || t.format || t.partitionBy || t.mergeKeys || t.consumers) && (
        <div className="text-[12px]" data-testid="text-table-zone">
          {t.zone && <div>{v.style === "lakehouse" ? "Layer" : "Zone"}: {t.zone}</div>}
          {t.format && <div>Format: {t.format}</div>}
          {t.mergeKeys && <div>Merge keys: <span className="font-mono">{t.mergeKeys}</span></div>}
          {t.partitionBy && <div>Partitioned by: <span className="font-mono">{t.partitionBy}</span></div>}
          {t.consumers && <div>Consumers: {t.consumers}</div>}
        </div>
      )}
      {t.schemaOnRead && <div className="text-[12px]"><div className="eyebrow mb-0.5">Schema on read</div>{t.schemaOnRead}</div>}
      {isNoSql(v.style) && t.styleOptions.length > 0 && (
        <div className="text-[12px] space-y-0.5" data-testid="text-table-style-options">
          {t.styleOptions.map((o) => <div key={o.key}><span className="text-muted-foreground">{o.label}: </span><span className={["accessPatterns", "embedding", "retention", "downsampling", "keyFormat"].includes(o.key) ? "" : "font-mono"}>{o.value}</span></div>)}
        </div>
      )}
      {t.problems.length > 0 && (
        <div className="space-y-1">{t.problems.map((p, i) => <div key={i} className="flex gap-1.5 text-destructive"><AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />{p}</div>)}</div>
      )}
      <TableLineage v={v} t={t} />
      {assumptions.length > 0 && (
        <div>
          <div className="eyebrow mb-1">Assumptions behind it</div>
          {assumptions.map((a) => <div key={a.id} className="text-[12px]">· {a.title}</div>)}
        </div>
      )}
      <div>
        <div className="eyebrow mb-1">Columns</div>
        <div className="border rounded-sm divide-y">
          {t.columns.map((c) => (
            <div key={c.attributeId} className="px-2 py-1.5" data-testid={`design-col-${c.attributeId}`} style={v.style === "document" ? { paddingLeft: 8 + (c.name.split(".").length - 1) * 14 } : undefined}>
              <div className="flex items-center gap-2">
                <span className="font-mono text-[12px]" title={c.name}>{v.style === "document" ? c.name.split(".").at(-1) : c.name}</span>
                {v.style === "document" && structMark(c.dataType) && <span className="font-mono text-[10px] border rounded-[2px] px-0.5 text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40">{structMark(c.dataType)}</span>}
                {c.isPrimaryKey && <span className="text-[9.5px] font-mono text-primary">PK</span>}
                <span className="ml-auto font-mono text-[10.5px] text-muted-foreground">{c.dataType}</span>
              </div>
              <div className="mt-0.5"><FieldChips fields={c.sources} /></div>
              {c.expression && <div className="font-mono text-[10.5px] text-muted-foreground mt-0.5 break-words">= {c.expression}</div>}
              {c.serves.length > 0 && <div className="text-[10.5px] text-muted-foreground">serves {c.serves.map((s) => s.name).join(", ")}</div>}
              {c.problem && <div className="text-[11px] text-destructive">{c.problem}</div>}
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}

function Coverage({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  if (!v.coverage.length) return <div className="p-10 text-center text-muted-foreground">No demand in this model.</div>;
  const left = v.coverage.filter((c) => c.status !== "served").length;
  return (
    <div className="p-6 space-y-2">
      <div className="text-[12px] text-muted-foreground">{v.coverage.length - left} of {v.coverage.length} demand items are served by the target{left ? `; ${left} left out` : ""}.</div>
      {v.coverage.map((c) => (
        <div key={c.itemId} className="border bg-card rounded-sm px-3 py-2 text-[12.5px] flex items-start gap-3" data-testid={`coverage-${c.itemId}`}>
          <span className="font-mono text-[10px] uppercase border rounded-sm px-1 text-muted-foreground mt-0.5">{c.kind}</span>
          <div className="min-w-0 flex-1">
            <div className="font-medium">{c.name}</div>
            {c.status === "served" ? (
              <div className="flex flex-wrap gap-1 mt-0.5">
                {c.servedBy.map((s, i) => <button key={i} onClick={() => onTable(s.entityId)} className="font-mono text-[11px] text-primary hover:underline">{s.label}</button>)}
              </div>
            ) : (
              <div className="text-[11.5px] text-[hsl(var(--amber))]">{c.status === "left_out" ? `Left out: ${c.reason ?? ""}` : "Not served and not listed as left out"}</div>
            )}
          </div>
          <span className={`font-mono text-[10.5px] ${c.status === "served" ? "text-[hsl(var(--teal))]" : "text-[hsl(var(--amber))]"}`}>{c.status === "served" ? "served" : "left out"}</span>
        </div>
      ))}
    </div>
  );
}

function AssumptionRow({ a, v, busy, run, onTable }: { a: DesignAssumption; v: DesignView; busy: boolean; run: (fn: () => Promise<unknown>) => void; onTable: (id: number) => void }) {
  const [instead, setInstead] = useState<string | null>(null);
  const replaced = v.assumptions.find((x) => x.replacesId === a.id);
  return (
    <div className={`border bg-card rounded-sm px-3 py-2 text-[12.5px] ${a.status !== "active" ? "opacity-60" : ""}`} data-testid={`design-assumption-${a.id}`}>
      <div className="flex items-start gap-3">
        <span className="font-mono text-[10px] uppercase border rounded-sm px-1 text-muted-foreground mt-0.5">{a.kind.replace("_", " ")}</span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{a.title}</div>
          {a.reason && <div className="text-[11.5px] text-muted-foreground">{a.reason}</div>}
          <div className="flex flex-wrap gap-x-3 text-[11px] text-muted-foreground mt-0.5">
            {a.tables.length > 0 && <span>Tables: {a.tables.map((t, i) => <button key={t.entityId} onClick={() => onTable(t.entityId)} className="text-primary hover:underline font-mono">{i ? ", " : ""}{t.name}</button>)}</span>}
            {a.sources.length > 0 && <span>Sources: {a.sources.map((s) => s.name).join(", ")}</span>}
            {a.items.length > 0 && <span>Demand: {a.items.map((s) => s.name).join(", ")}</span>}
          </div>
          {a.status !== "active" && (
            <div className="text-[11.5px] mt-0.5">{a.status === "reversed" ? "You reversed this." : `You said instead: ${a.instead}`}{replaced ? "" : ""}</div>
          )}
          {a.replacesId && <div className="text-[11px] text-muted-foreground">Made when you changed an earlier assumption.</div>}
        </div>
        {a.status === "active" && instead === null && (
          <div className="flex items-center gap-1.5 shrink-0">
            <Btn variant="outline" className="h-6 text-[11.5px]" disabled={busy} onClick={() => run(() => reviseDesignAssumption(a.id, { instead: null }))} data-testid={`button-reverse-assumption-${a.id}`}><Undo2 className="w-3 h-3" /> {a.kind === "left_out" ? "Put it in" : "Reverse"}</Btn>
            <Btn variant="outline" className="h-6 text-[11.5px]" disabled={busy} onClick={() => setInstead("")} data-testid={`button-instead-assumption-${a.id}`}><MessageSquareText className="w-3 h-3" /> Assume instead…</Btn>
          </div>
        )}
      </div>
      {instead !== null && (
        <form className="mt-2 flex gap-1.5" onSubmit={(e) => { e.preventDefault(); if (instead.trim()) { run(() => reviseDesignAssumption(a.id, { instead })); setInstead(null); } }}>
          <input autoFocus value={instead} onChange={(e) => setInstead(e.target.value)} placeholder="What should the architect assume instead?" className="flex-1 h-7 border rounded-sm px-2 bg-card text-[12.5px]" data-testid={`input-instead-${a.id}`} />
          <Btn variant="primary" type="submit" className="h-7" disabled={!instead.trim()} data-testid={`button-send-instead-${a.id}`}>Send</Btn>
          <Btn variant="ghost" type="button" className="h-7" onClick={() => setInstead(null)}><X className="w-3.5 h-3.5" /></Btn>
        </form>
      )}
    </div>
  );
}

function Assumptions({ v, busy, run, onTable }: { v: DesignView; busy: boolean; run: (fn: () => Promise<unknown>) => void; onTable: (id: number) => void }) {
  if (!v.assumptions.length) return <div className="p-10 text-center text-muted-foreground">No assumptions.</div>;
  const order = (a: DesignAssumption) => (a.status === "active" ? 0 : 1);
  return (
    <div className="p-6 space-y-2">
      <div className="text-[12px] text-muted-foreground">Calls the architect made without asking. Reverse one or say what to assume instead, and the architect changes the target to match.</div>
      {[...v.assumptions].sort((a, b) => order(a) - order(b) || a.id - b.id).map((a) => <AssumptionRow key={a.id} a={a} v={v} busy={busy} run={run} onTable={onTable} />)}
    </div>
  );
}

type Swap = NonNullable<DesignView["proposals"][number]["swap"]>;

/** What moved when a real file took over a table built from demand (or when it went back). */
function SwapReview({ s, id, standing, busy, run }: { s: Swap; id: number; standing: boolean; busy: boolean; run: (fn: () => Promise<unknown>) => void }) {
  const [open, setOpen] = useState(false);
  const toReal = s.direction === "to_real";
  const canChoose = toReal && standing && !s.reversal && s.retyped.length > 0;
  const choice = s.typeChoice || "real";
  const anyWidened = s.retyped.some((r) => r.widened);
  const choices = [
    { value: "real", label: "Use the file's types" },
    { value: "guessed", label: "Keep the guessed types" },
    ...(anyWidened ? [{ value: "widen", label: "Widen sample-sized types" }] : []),
  ] as { value: "real" | "guessed" | "widen"; label: string }[];
  const renamed = (f: Swap["fields"][number]) => f.demandName !== f.realName;
  const typeDiff = (f: Swap["fields"][number]) => f.guessedType.replace(/\s+/g, "").toLowerCase() !== f.realType.replace(/\s+/g, "").toLowerCase();
  return (
    <div className="mt-1.5 border-l-2 border-[hsl(var(--amber))]/50 pl-2 text-[11.5px]" data-testid={`swap-review-${id}`}>
      <div>
        {toReal ? (
          <>
            <span className="font-mono">{s.demandTableName}</span> was worked out from demand; <span className="font-mono">{s.realTableName}</span> in <span className="font-medium">{s.fileName}</span> replaces it.
          </>
        ) : (
          <>
            <span className="font-mono">{s.demandTableName}</span> is built from demand again instead of <span className="font-mono">{s.realTableName}</span> in <span className="font-medium">{s.fileName}</span>.
          </>
        )}{" "}
        {s.fields.length} field{s.fields.length === 1 ? "" : "s"} carried over
        {s.retyped.length
          ? toReal
            ? `, ${s.retyped.length} column type${s.retyped.length === 1 ? "" : "s"} differ${s.retyped.length === 1 ? "s" : ""} from the guess (${choice === "guessed" ? "guesses kept" : choice === "widen" ? "widened" : "file's types used"})`
            : `, ${s.retyped.length} column type${s.retyped.length === 1 ? "" : "s"} put back`
          : ""}
        {toReal && s.stillFromDemand.length ? `, ${s.stillFromDemand.length} still from demand` : ""}
        {toReal && s.notUsed.length ? `, ${s.notUsed.length} new in the real file` : ""}.{" "}
        <button className="underline hover:text-foreground text-muted-foreground" onClick={() => setOpen(!open)} data-testid={`button-swap-details-${id}`}>
          {open ? "Hide details" : "Review what changed"}
        </button>
      </div>
      {open && (
        <div className="mt-1 space-y-1.5" data-testid={`swap-details-${id}`}>
          <div>
            <div className="text-muted-foreground">Fields carried over ({toReal ? "guessed → real" : "real → from demand"})</div>
            <ul className="font-mono text-[10.5px] space-y-0.5 mt-0.5">
              {s.fields.map((f) => (
                <li key={f.demandName}>
                  {toReal ? f.demandName : f.realName}
                  {renamed(f) && <> → {toReal ? f.realName : f.demandName}</>}
                  <span className="text-muted-foreground">
                    {" "}
                    {typeDiff(f) ? (toReal ? `guessed ${f.guessedType}, file says ${f.realType}` : `${f.realType} → ${f.guessedType}`) : f.realType}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          {s.targets.length > 0 && (
            <div>
              <div className="text-muted-foreground">Now traced to {toReal ? s.fileName : "demand"}</div>
              <div className="flex flex-wrap gap-1 mt-0.5">{s.targets.map((t) => <span key={t} className="font-mono text-[10.5px] border px-1 rounded-[2px]">{t}</span>)}</div>
            </div>
          )}
          {s.retyped.length > 0 && !toReal && (
            <div>
              <div className="text-muted-foreground">Column types put back</div>
              <ul className="font-mono text-[10.5px] mt-0.5">{s.retyped.map((r) => <li key={r.column}>{r.column}: {r.from} → {r.to}</li>)}</ul>
            </div>
          )}
          {s.retyped.length > 0 && toReal && (
            <div data-testid={`swap-types-${id}`}>
              <div className="text-muted-foreground">Column types: guessed, in the file{anyWidened ? ", widened" : ""}</div>
              <ul className="font-mono text-[10.5px] mt-0.5 space-y-0.5">
                {s.retyped.map((r) => (
                  <li key={r.column} data-testid={`swap-type-${id}-${r.column}`}>
                    {r.column}: <span className={r.to === r.from ? "font-semibold" : ""}>{r.from}</span>
                    {" / "}
                    <span className={r.to === r.real ? "font-semibold" : ""}>{r.real}</span>
                    {r.rows !== null && <span className="text-muted-foreground font-sans"> (from {r.rows} value{r.rows === 1 ? "" : "s"})</span>}
                    {r.widened && <>{" / "}<span className={r.to === r.widened ? "font-semibold" : ""}>{r.widened}</span></>}
                    <span className="text-muted-foreground font-sans"> · now {r.to}</span>
                  </li>
                ))}
              </ul>
              {canChoose && (
                <div className="flex flex-wrap items-center gap-1 mt-1" role="radiogroup" aria-label="Column types">
                  {choices.map((c) => (
                    <button
                      key={c.value}
                      role="radio"
                      aria-checked={choice === c.value}
                      disabled={busy || choice === c.value}
                      onClick={() => run(() => setSwapTypes(id, { choice: c.value }))}
                      className={`text-[11px] border rounded-[2px] px-1.5 py-0.5 ${choice === c.value ? "bg-secondary font-medium" : "hover:bg-secondary/60"}`}
                      data-testid={`button-swap-types-${c.value}-${id}`}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              )}
              {canChoose && anyWidened && (
                <div className="text-[10.5px] text-muted-foreground mt-0.5">Widening gives types the file worked out from fewer than 1,000 values a standard size, never smaller than the guess.</div>
              )}
            </div>
          )}
          {toReal && s.stillFromDemand.length > 0 && (
            <div>
              <span className="text-muted-foreground">Not in the real file, still from demand: </span>
              <span className="font-mono text-[10.5px]">{s.stillFromDemand.join(", ")}</span>
            </div>
          )}
          {toReal && s.notUsed.length > 0 && (
            <div>
              <span className="text-muted-foreground">In the real file but not used yet (the architect decides whether the model needs them): </span>
              <span className="font-mono text-[10.5px]">{s.notUsed.join(", ")}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Changes({ v, busy, run, onTable }: { v: DesignView; busy: boolean; run: (fn: () => Promise<unknown>) => void; onTable: (id: number) => void }) {
  const review = v.proposals.filter((p) => p.status === "auto");
  const pending = v.proposals.filter((p) => p.status === "pending");
  const done = v.proposals.filter((p) => p.status !== "pending" && p.status !== "auto");
  return (
    <div className="p-6 space-y-6 max-w-[1000px]">
      <section>
        <h2 className="eyebrow mb-2">Problems from sources</h2>
        {v.problems.length === 0 ? (
          <div className="text-muted-foreground text-[12.5px]">None: every source table, join and field the target uses is still there.</div>
        ) : (
          <div className="space-y-1">
            {v.problems.map((p, i) => (
              <button key={i} onClick={() => onTable(p.entityId)} className="w-full text-left border bg-card rounded-sm px-3 py-2 text-[12.5px] flex gap-2 hover:bg-secondary/50" data-testid={`design-problem-${i}`}>
                <AlertTriangle className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${p.severity === "critical" ? "text-destructive" : "text-[hsl(var(--amber))]"}`} />
                <span>{p.message}</span>
              </button>
            ))}
          </div>
        )}
      </section>
      <ManualConflicts modelId={v.modelId} onTable={onTable} />
      <section>
        <h2 className="eyebrow mb-2">Automatic updates</h2>
        <div className="text-[12px] text-muted-foreground mb-2">When sources or demand change after the design was made, the architect updates the model at once and flags the tables it changed. Accept an update to clear its flags, or undo it to put the model back.</div>
        {review.length === 0 && pending.length === 0 && <div className="text-muted-foreground text-[12.5px]">Nothing waiting for review.</div>}
        <div className="space-y-2">
          {review.map((p) => (
            <div key={p.id} className="border border-[hsl(var(--amber))]/60 bg-card rounded-sm px-3 py-2 text-[12.5px] flex items-start gap-3" data-testid={`update-${p.id}`}>
              <div className="min-w-0 flex-1">
                <div className="font-medium">{p.title}</div>
                <div className="text-[11.5px] text-muted-foreground">{p.reason} ({p.changeCount} {p.changeCount === 1 ? "change" : "changes"})</div>
                {p.tables.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {p.tables.map((t) => {
                      const e = v.tables.find((x) => x.name === t);
                      return <button key={t} onClick={() => e && onTable(e.entityId)} className="font-mono text-[10.5px] border px-1 rounded-[2px] hover:bg-secondary">{t}</button>;
                    })}
                  </div>
                )}
                {p.swap && <SwapReview s={p.swap} id={p.id} standing busy={busy} run={run} />}
                {p.result && p.result.includes("could not") && <div className="text-[11px] text-[hsl(var(--amber))] mt-0.5">{p.result}</div>}
              </div>
              <Btn variant="primary" className="h-6 text-[11.5px]" disabled={busy} onClick={() => run(() => acceptDesignUpdate(p.id))} data-testid={`button-accept-update-${p.id}`}><Check className="w-3 h-3" /> Accept</Btn>
              <Btn variant="outline" className="h-6 text-[11.5px]" disabled={busy} onClick={() => run(() => undoDesignUpdate(p.id))} data-testid={`button-undo-update-${p.id}`}><Undo2 className="w-3 h-3" /> Undo</Btn>
            </div>
          ))}
          {pending.map((p) => (
            <div key={p.id} className="border bg-card rounded-sm px-3 py-2 text-[12.5px] flex items-start gap-3" data-testid={`proposal-${p.id}`}>
              <div className="min-w-0 flex-1">
                <div className="font-medium">{p.title}</div>
                <div className="text-[11.5px] text-muted-foreground">Proposed before updates were automatic. {p.reason}</div>
              </div>
              <Btn variant="primary" className="h-6 text-[11.5px]" disabled={busy} onClick={() => run(() => applyDesignProposal(p.id))} data-testid={`button-apply-proposal-${p.id}`}><Check className="w-3 h-3" /> Apply</Btn>
              <Btn variant="outline" className="h-6 text-[11.5px]" disabled={busy} onClick={() => run(() => dismissDesignProposal(p.id))} data-testid={`button-dismiss-proposal-${p.id}`}><Ban className="w-3 h-3" /> Dismiss</Btn>
            </div>
          ))}
          {done.slice(0, 20).map((p) => (
            <div key={p.id} className="border rounded-sm px-3 py-1.5 text-[12px] text-muted-foreground flex items-start gap-2">
              <div className="flex-1 min-w-0">
                <div>{DONE_LABEL[p.status] ?? p.status}: {p.title}{p.result ? ` · ${p.result}` : ""}{p.swap?.reversal ? ` · ${p.swap.reversal === "undone" ? "undone when the takeover ended" : "swapped back when the takeover ended"}` : ""}</div>
                {p.swap && <SwapReview s={p.swap} id={p.id} standing={p.status === "accepted"} busy={busy} run={run} />}
              </div>
              {p.status === "accepted" && <button className="text-[11px] underline hover:text-foreground" disabled={busy} onClick={() => run(() => undoDesignUpdate(p.id))} data-testid={`button-undo-accepted-${p.id}`}>Undo</button>}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

const DONE_LABEL: Record<string, string> = { accepted: "Accepted", undone: "Undone", failed: "Could not apply", applied: "Applied", dismissed: "Dismissed" };

export default function DesignPage() {
  const { modelId } = useParams();
  const id = Number(modelId);
  const qc = useQueryClient();
  const focus = Number(new URLSearchParams(useSearch()).get("table")) || null;
  const model = useGetModel(id, { query: { enabled: !!id, queryKey: getGetModelQueryKey(id) } });
  const q = useGetDesign(id, {
    query: { enabled: !!id, queryKey: getGetDesignQueryKey(id), refetchInterval: (query) => (BUSY.includes(query.state.data?.status ?? "") ? 2000 : false) },
  });
  const [tab, setTab] = useState<Tab>(focus ? "tables" : "overview");
  const [open, setOpen] = useState<number | null>(focus);
  const [error, setError] = useState<string | null>(null);
  const [instructions, setInstructions] = useState("");
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [style, setStyle] = useState<DesignStyleId | null>(null);
  const v = q.data;
  const busy = BUSY.includes(v?.status ?? "");

  const refresh = () => {
    qc.invalidateQueries({ queryKey: getGetDesignQueryKey(id) });
    qc.invalidateQueries({ queryKey: getListModelJobsQueryKey(id) });
    if (v?.diagramId) {
      qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(v.diagramId) });
      qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(v.diagramId) });
    }
  };
  const run = (fn: () => Promise<unknown>) => {
    setError(null);
    fn().then(refresh, (e) => { setError(apiError(e)); refresh(); });
  };
  const start = (replace: boolean) => {
    setConfirmReplace(false);
    run(() => startDesign(id, { instructions: instructions.trim() || undefined, replace, style: style ?? v?.style }));
  };
  const showTable = (eid: number) => { setOpen(eid); if (tab !== "tables") setTab("tables"); };

  if (q.isLoading) return <div className="p-6 space-y-3"><Skeleton className="h-10 w-80" /><Skeleton className="h-60" /></div>;
  if (!v) return <div className="p-6">The design could not be loaded. <button className="text-primary underline" onClick={() => q.refetch()}>Retry</button></div>;
  const openTable = v.tables.find((t) => t.entityId === open);
  const designed = !!v.designedAt;
  const hasTables = v.tables.length > 0;
  const openProposals = v.proposals.filter((p) => p.status === "pending" || p.status === "auto").length;
  const activeAssumptions = v.assumptions.filter((a) => a.status === "active").length;

  return (
    <div className="h-full flex flex-col">
      <PageHeader eyebrow={`Design · ${model.data?.name ?? ""}`} title={<span className="flex items-center gap-3"><Link href={`/models/${id}`} className="text-muted-foreground hover:text-foreground"><ArrowLeft className="w-5 h-5" /></Link>Target design{designed && <StyleBadge style={v.style} className="text-[10.5px] px-1.5 py-0.5" />}</span>}>
        {designed && (
          <Tabs value={tab} onValueChange={(t) => setTab(t as Tab)}>
            <TabsList className="h-8">
              <TabsTrigger value="overview" data-testid="tab-design-overview">Overview</TabsTrigger>
              <TabsTrigger value="tables" data-testid="tab-design-tables">Tables ({v.tables.length})</TabsTrigger>
              <TabsTrigger value="demand" data-testid="tab-design-demand">Demand</TabsTrigger>
              <TabsTrigger value="assumptions" data-testid="tab-design-assumptions">Assumptions{activeAssumptions ? ` (${activeAssumptions})` : ""}</TabsTrigger>
              <TabsTrigger value="changes" data-testid="tab-design-changes">Changes{v.problems.length + openProposals ? ` (${v.problems.length + openProposals})` : ""}</TabsTrigger>
              {isNoSql(v.style) && hasTables && <TabsTrigger value="output" data-testid="tab-design-output">Output</TabsTrigger>}
            </TabsList>
          </Tabs>
        )}
        {v.diagramId && hasTables && <Link href={`/models/${id}/diagrams/${v.diagramId}`}><Btn variant="outline" className="h-8">Open diagram</Btn></Link>}
      </PageHeader>

      {(busy || v.statusMessage || error) && (
        <div className="border-b bg-card px-6 py-2 text-[12.5px] flex items-center gap-3" data-testid="status-design">
          {busy && <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />}
          <span className={v.status === "failed" || error ? "text-destructive" : ""}>
            {error ?? (busy ? `${v.status === "designing" ? "The architect is designing the target" : v.status === "revising" ? "The architect is changing the target" : "The architect is looking at what changed"}: ${v.statusMessage ?? "working"}` : v.statusMessage)}
          </span>
          {busy && <Btn variant="outline" className="h-6 ml-auto" onClick={() => run(() => cancelDesign(id))} data-testid="button-cancel-design"><X className="w-3 h-3" /> Stop and keep what is done</Btn>}
        </div>
      )}
      <div className="px-6 empty:hidden [&>*]:mt-2">
        <JobPanel where={{ modelId: id, busy }} kinds={["design", "revision", "proposal"]} hideDone onEnded={() => qc.invalidateQueries({ queryKey: getGetDesignQueryKey(id) })} />
      </div>

      {!designed ? (
        <div className="flex-1 overflow-y-auto p-6">
          <div className="max-w-[720px] border bg-card rounded-sm p-5 space-y-3">
            <h2 className="font-semibold text-[16px] flex items-center gap-2"><Sparkles className="w-4 h-4 text-primary" /> Generate the logical model</h2>
            <p className="text-[12.5px] text-muted-foreground">
              The architect reads every source and every demand file together and designs the target in the style you choose: a star schema (business processes, facts with their grain, shared conformed dimensions and a bus matrix) a normalized OLTP model (subject areas, entities with natural and surrogate keys, reference tables and associations), a layered lakehouse (raw, cleaned and serving tables with merge keys, partitioning and history), a data lake (raw datasets landed as-is and curated datasets, with formats and partitioning), a time series model (measurements keyed by series and time, with retention and rollups), a document model (collections embedding or referencing sub-documents by access pattern) or a key-value model (item types with partition and sort key formats and secondary indexes). Each table and column records where it comes from; each demand item is served or listed as left out. Where sources overlap or demand can be read more than one way, it makes the call and lists it as an assumption you can reverse.
            </p>
            <StylePicker styles={v.styles} value={style ?? v.style} onChange={setStyle} />
            <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={3} placeholder="Anything the architect should know (optional)" className="w-full border rounded-sm px-2 py-1.5 text-[12.5px] bg-card" data-testid="input-design-instructions" />
            {confirmReplace ? (
              <div className="flex items-center gap-2 text-[12.5px]">
                <span>The logical model already has {v.tables.length} tables. The design replaces them (you can undo in the diagram).</span>
                <Btn variant="danger" onClick={() => start(true)} data-testid="button-confirm-replace">Replace</Btn>
                <Btn variant="ghost" onClick={() => setConfirmReplace(false)}>Keep</Btn>
              </div>
            ) : (
              <Btn variant="primary" className="h-8" disabled={busy} onClick={() => (hasTables ? setConfirmReplace(true) : start(false))} data-testid="button-start-design">
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />} Generate logical model
              </Btn>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex">
          <div className="flex-1 min-w-0 overflow-y-auto scroll-thin">
            {tab === "overview" ? (
              <Overview v={v} onTable={showTable} />
            ) : tab === "tables" ? (
              <Tables v={v} open={open} setOpen={setOpen} />
            ) : tab === "demand" ? (
              <Coverage v={v} onTable={showTable} />
            ) : tab === "assumptions" ? (
              <Assumptions v={v} busy={busy} run={run} onTable={showTable} />
            ) : tab === "output" && isNoSql(v.style) ? (
              <StyleOutput v={v} />
            ) : (
              <Changes v={v} busy={busy} run={run} onTable={showTable} />
            )}
            {tab === "overview" && (
              <div className="px-6 pb-6">
                <details className="max-w-[720px]">
                  <summary className="text-[12px] text-muted-foreground cursor-pointer">Design again from scratch</summary>
                  <div className="mt-2 space-y-2">
                    <StylePicker styles={v.styles} value={style ?? v.style} onChange={setStyle} />
            <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={2} placeholder="Anything the architect should know (optional)" className="w-full border rounded-sm px-2 py-1.5 text-[12.5px] bg-card" />
                    <Btn variant="danger" disabled={busy} onClick={() => start(true)} data-testid="button-redesign">Replace the design</Btn>
                  </div>
                </details>
              </div>
            )}
          </div>
          {openTable && tab === "tables" && <TablePanel key={openTable.entityId} v={v} t={openTable} onClose={() => setOpen(null)} />}
        </div>
      )}
    </div>
  );
}
