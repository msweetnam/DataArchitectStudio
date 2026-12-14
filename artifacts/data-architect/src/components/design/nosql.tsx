import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Check, Download, Loader2, RefreshCw } from "lucide-react";
import { generateDiagramOutput } from "@workspace/api-client-react";
import type { DesignView, DesignTable } from "@workspace/api-client-react";
import { Btn } from "@/components/shell";
import { apiError } from "@/components/wb/ctx";

/** Design styles whose output is a logical description (JSON), not DDL. */
export const NOSQL_STYLES = ["timeseries", "document", "keyvalue"];
export const isNoSql = (style: string | null | undefined) => NOSQL_STYLES.includes(style ?? "");

/** The export format of a NoSQL style (the server offers only this one for such a logical model). */
export const NOSQL_FORMAT: Record<string, { id: string; label: string; language: string }> = {
  timeseries: { id: "timeseries-json", label: "Time series description (JSON)", language: "json" },
  document: { id: "document-json-schema", label: "JSON Schema per collection", language: "json" },
  keyvalue: { id: "keyvalue-json", label: "Key-value access model (JSON)", language: "json" },
};

/** A table's style options by key. */
export function opt(t: DesignTable, key: string): string {
  return t.styleOptions.find((o) => o.key === key)?.value ?? "";
}
const split = (s: string) => s.split(/;|\n/).map((x) => x.trim()).filter(Boolean);
const csv = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

/** The marker of a nested structure type: {} for an embedded object, [] for an embedded array. */
export function structMark(dataType: string): "{}" | "[]" | null {
  if (/^array/i.test(dataType.trim())) return "[]";
  if (/^(object|struct|map)$/i.test(dataType.trim())) return "{}";
  return null;
}

function TableLink({ t, onTable }: { t: DesignTable; onTable: (id: number) => void }) {
  return <button onClick={() => onTable(t.entityId)} className="font-mono text-[12.5px] text-primary hover:underline text-left" title={t.definition}>{t.name}</button>;
}

function Meta({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  if (!value) return null;
  return <div className="text-[11.5px]"><span className="text-muted-foreground">{label}: </span><span className={mono ? "font-mono" : ""}>{value}</span></div>;
}

function Chips({ label, values, tone }: { label: string; values: string[]; tone?: string }) {
  if (!values.length) return null;
  return (
    <div className="text-[11.5px] flex flex-wrap items-center gap-1">
      <span className="text-muted-foreground">{label}:</span>
      {values.map((x) => <span key={x} className={`font-mono text-[10.5px] border rounded-[2px] px-1 ${tone ?? ""}`}>{x}</span>)}
    </div>
  );
}

function Checks({ v, title, onTable }: { v: DesignView; title: string; onTable: (id: number) => void }) {
  return (
    <section>
      <h2 className="eyebrow mb-2">{title}</h2>
      {!v.styleChecks.length ? (
        <div className="text-muted-foreground text-[12.5px] flex items-center gap-1.5" data-testid="text-no-style-issues"><Check className="w-3.5 h-3.5 text-[hsl(var(--teal))]" />No issues found.</div>
      ) : (
        <div className="border bg-card rounded-sm divide-y" data-testid="list-style-issues">
          {v.styleChecks.map((i, n) => (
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
  );
}

function Card({ children, testid }: { children: React.ReactNode; testid?: string }) {
  return <div className="border bg-card rounded-sm p-3 space-y-1" data-testid={testid}>{children}</div>;
}

function TimeSeriesOverview({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  const kind = (t: DesignTable) => opt(t, "tsKind").toLowerCase() || (opt(t, "rollupOf") ? "rollup" : "");
  const groups = [
    { id: "measurement", title: "Measurements", hint: "Points keyed by series (tags) and time." },
    { id: "rollup", title: "Rollups", hint: "Measurements aggregated at a coarser interval for the demand." },
    { id: "series", title: "Series", hint: "Descriptive data about each series, kept out of the tags." },
    { id: "", title: "Kind not stated", hint: "Tables that do not say whether they are a measurement, a rollup or a series table." },
  ];
  return (
    <>
      {groups.map((gr) => {
        const list = v.tables.filter((t) => kind(t) === gr.id || (gr.id === "" && !["measurement", "rollup", "series"].includes(kind(t))));
        if (!list.length && gr.id === "") return null;
        return (
          <section key={gr.id || "none"} data-testid={`section-ts-${gr.id || "none"}`}>
            <h2 className="eyebrow mb-0.5">{gr.title} <span className="font-mono">({list.length})</span></h2>
            <div className="text-[11.5px] text-muted-foreground mb-2">{gr.hint}</div>
            {!list.length ? <div className="text-[12px] text-muted-foreground">None.</div> : (
              <div className="grid gap-2 md:grid-cols-2">
                {list.map((t) => (
                  <Card key={t.entityId} testid={`card-ts-${t.entityId}`}>
                    <TableLink t={t} onTable={onTable} />
                    {gr.id !== "series" && <Meta label="Time" value={opt(t, "timeColumn")} mono />}
                    <Chips label="Series key" values={csv(opt(t, "seriesKey"))} tone="text-primary border-primary/40" />
                    <Chips label="Tags" values={csv(opt(t, "tags"))} tone="text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40" />
                    <Chips label="Fields" values={csv(opt(t, "fields"))} />
                    <Meta label={gr.id === "rollup" ? "Bucket" : "Interval"} value={opt(t, "interval")} />
                    <Meta label="Rollup of" value={opt(t, "rollupOf")} mono />
                    <Meta label="Retention" value={opt(t, "retention")} />
                    <Meta label="Downsampling" value={opt(t, "downsampling")} />
                    {gr.id === "measurement" && (
                      <Chips label="Rolled up into" values={v.tables.filter((r) => opt(r, "rollupOf").toLowerCase() === t.name.toLowerCase()).map((r) => r.name)} />
                    )}
                    {gr.id === "rollup" && t.serves.length > 0 && <div className="text-[11px] text-muted-foreground">Serves {t.serves.map((s) => s.name).join(", ")}</div>}
                  </Card>
                ))}
              </div>
            )}
          </section>
        );
      })}
      <Checks v={v} title="Time series checks" onTable={onTable} />
    </>
  );
}

/** The fields of a collection as a tree: embedded objects marked {} and arrays [] with their members indented. */
export function DocumentTree({ t }: { t: DesignTable }) {
  return (
    <div className="font-mono text-[11px] leading-[1.6]" data-testid={`tree-doc-${t.entityId}`}>
      {t.columns.map((c) => {
        const depth = c.name.split(".").length - 1;
        const mark = structMark(c.dataType);
        return (
          <div key={c.attributeId} className="flex items-center gap-1.5" style={{ paddingLeft: depth * 14 }}>
            {depth > 0 && <span className="text-muted-foreground">└</span>}
            <span className={mark ? "font-semibold" : ""}>{c.name.split(".").at(-1)}</span>
            {mark && <span className={`border rounded-[2px] px-0.5 text-[10px] ${mark === "[]" ? "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/40" : "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40"}`} title={mark === "[]" ? "Embedded array" : "Embedded object"}>{mark}</span>}
            {c.isPrimaryKey && <span className="text-primary text-[9.5px]">PK</span>}
            <span className="ml-auto text-muted-foreground text-[10px]">{c.dataType}</span>
          </div>
        );
      })}
    </div>
  );
}

function DocumentOverview({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  const names = new Set(v.tables.map((t) => t.name.toLowerCase()));
  return (
    <>
      <section>
        <h2 className="eyebrow mb-0.5">Collections <span className="font-mono">({v.tables.length})</span></h2>
        <div className="text-[11.5px] text-muted-foreground mb-2">Each collection with its embedded objects <span className="font-mono">{"{}"}</span> and arrays <span className="font-mono">[]</span>; references to other collections are <span className="font-mono">*_id</span> fields.</div>
        <div className="grid gap-2 md:grid-cols-2">
          {v.tables.map((t) => {
            const embedded = t.columns.filter((c) => structMark(c.dataType));
            const refs = t.columns.filter((c) => /_id$/i.test(c.name) && !c.isPrimaryKey && names.has(c.name.replace(/_id$/i, "").toLowerCase() + "s")).map((c) => c.name.replace(/_id$/i, "s"));
            return (
              <Card key={t.entityId} testid={`card-doc-${t.entityId}`}>
                <div className="flex items-center gap-2">
                  <TableLink t={t} onTable={onTable} />
                  <span className="ml-auto text-[10.5px] text-muted-foreground">{embedded.filter((c) => structMark(c.dataType) === "{}").length} objects · {embedded.filter((c) => structMark(c.dataType) === "[]").length} arrays</span>
                </div>
                <Chips label="References" values={[...new Set(refs)]} />
                {split(opt(t, "accessPatterns")).length > 0 && (
                  <div className="text-[11.5px]"><span className="text-muted-foreground">Access patterns:</span><ul className="list-disc pl-5">{split(opt(t, "accessPatterns")).map((p) => <li key={p}>{p}</li>)}</ul></div>
                )}
                <Meta label="Embedding" value={opt(t, "embedding")} />
                <div className="border-t pt-1 mt-1"><DocumentTree t={t} /></div>
              </Card>
            );
          })}
        </div>
      </section>
      <Checks v={v} title="Document checks" onTable={onTable} />
    </>
  );
}

function KeyValueOverview({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  const groups = new Map<string, DesignTable[]>();
  for (const t of v.tables) {
    const k = opt(t, "kvTable") || "No table stated";
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  const patterns = v.tables.flatMap((t) => split(opt(t, "accessPatterns")).map((p) => ({ p, t })));
  return (
    <>
      {[...groups.entries()].map(([name, items]) => (
        <section key={name} data-testid={`section-kv-${name}`}>
          <h2 className="eyebrow mb-2">Table <span className="font-mono normal-case">{name}</span> · {items.length} item {items.length === 1 ? "type" : "types"}</h2>
          <div className="border bg-card rounded-sm overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead className="text-left text-muted-foreground text-[11px]">
                <tr className="border-b"><th className="px-3 py-1.5 font-normal">Item type</th><th className="px-3 py-1.5 font-normal">Partition key</th><th className="px-3 py-1.5 font-normal">Sort key</th><th className="px-3 py-1.5 font-normal">Secondary indexes</th></tr>
              </thead>
              <tbody>
                {items.map((t) => (
                  <tr key={t.entityId} className="border-b last:border-0 align-top" data-testid={`row-kv-${t.entityId}`}>
                    <td className="px-3 py-1.5"><TableLink t={t} onTable={onTable} /><div className="text-[10.5px] text-muted-foreground">{t.columns.length} attributes</div></td>
                    <td className="px-3 py-1.5 font-mono text-[11px]">{opt(t, "partitionKey") || <span className="text-[hsl(var(--amber))]">not stated</span>}</td>
                    <td className="px-3 py-1.5 font-mono text-[11px]">{opt(t, "sortKey") || "—"}</td>
                    <td className="px-3 py-1.5 font-mono text-[11px]">{split(opt(t, "secondaryIndexes")).map((x) => <div key={x}>{x}</div>)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      <section>
        <h2 className="eyebrow mb-2">Access patterns <span className="font-mono">({patterns.length})</span></h2>
        {!patterns.length ? <div className="text-[12px] text-muted-foreground">No item type states its access patterns.</div> : (
          <div className="border bg-card rounded-sm divide-y" data-testid="list-kv-patterns">
            {patterns.map(({ p, t }, i) => (
              <div key={i} className="px-3 py-1.5 text-[12px] flex gap-3"><span className="flex-1">{p}</span><TableLink t={t} onTable={onTable} /></div>
            ))}
          </div>
        )}
      </section>
      <Checks v={v} title="Key-value checks" onTable={onTable} />
    </>
  );
}

/** Overview of a Time series, Document or Key-value design. */
export function NoSqlOverview({ v, onTable }: { v: DesignView; onTable: (id: number) => void }) {
  if (v.style === "timeseries") return <TimeSeriesOverview v={v} onTable={onTable} />;
  if (v.style === "document") return <DocumentOverview v={v} onTable={onTable} />;
  return <KeyValueOverview v={v} onTable={onTable} />;
}

function save(fileName: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The logical description a NoSQL design style exports (JSON Schema or JSON), with a download. */
export function StyleOutput({ v }: { v: DesignView }) {
  const fmt = NOSQL_FORMAT[v.style];
  const q = useQuery({
    queryKey: ["design-output", v.diagramId, fmt?.id, v.tables.length, v.designedAt],
    queryFn: () => generateDiagramOutput(v.diagramId!, fmt!.id),
    enabled: !!v.diagramId && !!fmt,
  });
  if (!fmt) return null;
  return (
    <div className="p-6 space-y-3 max-w-[1100px]">
      <div className="flex items-center gap-3">
        <div className="min-w-0">
          <h2 className="font-semibold text-[14px]">{fmt.label}</h2>
          <div className="text-[12px] text-muted-foreground">DDL does not apply to a {v.styleLabel.toLowerCase()} model, so it is exported as this logical description. It is built from the logical model as it is now.</div>
        </div>
        <Btn variant="outline" className="h-7 ml-auto" onClick={() => q.refetch()} disabled={q.isFetching} data-testid="button-refresh-output">{q.isFetching ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />} Refresh</Btn>
        <Btn variant="primary" className="h-7" disabled={!q.data} onClick={() => q.data && save(q.data.fileName, q.data.content)} data-testid="button-download-output"><Download className="w-3 h-3" /> Download</Btn>
      </div>
      {q.isError ? (
        <div className="text-destructive text-[12.5px]">{apiError(q.error, "The output could not be generated.")}</div>
      ) : !q.data ? (
        <div className="text-muted-foreground text-[12.5px] flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Generating…</div>
      ) : (
        <pre className="border bg-card rounded-sm p-3 text-[11.5px] font-mono overflow-auto max-h-[70vh] scroll-thin" data-testid="text-design-output">{q.data.content}</pre>
      )}
    </div>
  );
}
