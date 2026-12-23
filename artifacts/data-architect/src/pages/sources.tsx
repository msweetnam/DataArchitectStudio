import { AddLink } from "@/components/sources/add-link";
import { sampleStatus } from "@/components/sources/sample-policy";
import { useCallback, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearch } from "wouter";
import { ArrowLeft, FileCode, FileUp, Loader2, RefreshCw, Trash2, AlertTriangle, Pencil, ChevronDown, ChevronRight, X } from "lucide-react";
import { ReactFlowProvider } from "@xyflow/react";
import { useListSources, getListSourcesQueryKey, useGetModel, getGetModelQueryKey } from "@workspace/api-client-react";
import type { SourceFile, SourceTable, SourceLink, SourcesView } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAddSources, useDropFiles } from "@/components/sources/hooks";
import { ACCEPT, bytes, KIND_LABEL } from "@/components/sources/upload";
import { StructurePill, LinkStatusPill, Confidence } from "@/components/sources/bits";
import { FieldDialog, TableRenameDialog, LinkPanel, RereadDialog, RemoveDialog } from "@/components/sources/dialogs";
import { SourcesDiagram } from "@/components/sources/diagram";
import { FromDemandPill } from "@/components/demand/bits";
import { ScriptDialog } from "@/components/demand/script";
import { ManualChangesCard } from "@/components/sources/manual";

function FileHeader({ f, onReread, onRemove, onScript }: { f: SourceFile; onReread: () => void; onRemove: () => void; onScript: () => void }) {
  const [showProblems, setShowProblems] = useState(false);
  const partial = f.bytesRead < f.bytesTotal;
  return (
    <div className="px-3 py-2 border-b bg-secondary/40">
      <div className="flex items-center gap-2">
        <span className="font-semibold">{f.fileName}</span>
        {f.version > 1 && <span className="font-mono text-[10px] text-muted-foreground">v{f.version}</span>}
        <span className="font-mono text-[10.5px] text-muted-foreground">{KIND_LABEL[f.kind]}{f.format ? ` · ${f.format}` : ""}</span>
        {f.origin === "demand" ? <FromDemandPill /> : <StructurePill s={f.structure} />}
        <span className="ml-auto flex items-center gap-1">
          {f.origin === "demand" ? (
            <Btn variant="ghost" className="h-6 px-2 text-[11.5px]" onClick={onScript} data-testid={`button-script-${f.id}`}><FileCode className="w-3 h-3" /> View script</Btn>
          ) : (<>
          <Btn variant="ghost" className="h-6 px-2 text-[11.5px]" onClick={onReread} data-testid={`button-reread-${f.id}`}><RefreshCw className="w-3 h-3" /> Re-read</Btn>
          <Btn variant="ghost" className="h-6 px-2 text-[11.5px] hover:text-destructive" onClick={onRemove} data-testid={`button-remove-source-${f.id}`}><Trash2 className="w-3 h-3" /> Remove</Btn>
          </>)}
        </span>
      </div>
      <div className="text-[11.5px] text-muted-foreground mt-0.5" data-testid={`text-read-${f.id}`}>
        {f.origin === "demand" ? `Inferred from how demand files use the data, starting with ${f.demandFileName ?? "a demand file"}. Add the real file as a source and it takes over.` : partial
          ? `Read the first ${bytes(f.bytesRead)} of ${bytes(f.bytesTotal)} (${Math.max(1, Math.round((f.bytesRead / f.bytesTotal) * 100))}%)`
          : `Read all ${bytes(f.bytesTotal)}`}
        {f.origin !== "demand" && f.rowsRead > 0 && ` · ${f.rowsRead.toLocaleString()} rows profiled`}
        {f.problemCount > 0 && (
          <button className="ml-2 text-[hsl(var(--amber))] inline-flex items-center gap-1 hover:underline" onClick={() => setShowProblems((s) => !s)} data-testid={`button-problems-${f.id}`}>
            <AlertTriangle className="w-3 h-3" /> {f.problemCount} {f.problemCount === 1 ? "thing" : "things"} could not be read
          </button>
        )}
      </div>
      {showProblems && (
        <ul className="mt-1.5 text-[11.5px] font-mono space-y-0.5 max-h-40 overflow-y-auto scroll-thin">
          {f.problems.map((p, i) => <li key={i}><span className="text-[hsl(var(--amber))]">{p.place}</span> — <span className="font-sans">{p.message}</span></li>)}
          {f.problemCount > f.problems.length && <li className="font-sans text-muted-foreground">…and {f.problemCount - f.problems.length} more</li>}
        </ul>
      )}
    </div>
  );
}

function TableBlock({ t, view, onField, onRename, onLink }: { t: SourceTable; view: SourcesView; onField: (fid: number) => void; onRename: () => void; onLink: (id: number) => void }) {
  const [open, setOpen] = useState(true);
  const parent = t.parentTableId ? view.tables.find((x) => x.id === t.parentTableId) : null;
  const links = view.links.filter((l) => l.childTableId === t.id && l.status !== "rejected");
  const linkFor = (fid: number) => links.filter((l) => l.childFieldIds.includes(fid));
  return (
    <div className="border-b last:border-0" data-testid={`table-source-${t.id}`}>
      <div className="flex items-center gap-2 px-3 py-1.5 hover:bg-secondary/40">
        <button onClick={() => setOpen((o) => !o)} className="text-muted-foreground">{open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}</button>
        <span className="font-medium">{t.schemaName ? <span className="text-muted-foreground">{t.schemaName}.</span> : null}{t.name}</span>
        {t.corrected.includes("name") && <span className="font-mono text-[9px] uppercase text-primary">fixed</span>}
        <button onClick={onRename} className="text-muted-foreground hover:text-foreground" title="Rename"><Pencil className="w-3 h-3" /></button>
        {parent && <span className="text-[11px] text-muted-foreground">nested in {parent.name}</span>}
        {t.path && <span className="font-mono text-[10px] text-muted-foreground truncate">{t.path}</span>}
        {t.demandFiles.length > 0 && <span className="text-[11px] text-muted-foreground truncate" data-testid={`text-demand-files-${t.id}`}>used by {t.demandFiles.map((d) => d.fileName).join(", ")}</span>}
        {t.replacedByName && <span className="text-[11px] text-[hsl(var(--amber))]">partly taken over by {t.replacedByName}</span>}
        {t.keptApartFrom && <span className="text-[11px] text-[hsl(var(--amber))]">kept apart from {t.keptApartFrom}</span>}
        <span className="ml-auto font-mono text-[10.5px] text-muted-foreground">{t.fields.length} fields{t.rowCount !== null ? ` · ${t.rowCount.toLocaleString()} rows` : ""}</span>
      </div>
      {open && (
        <div className="pb-1.5">
          <div className="grid grid-cols-[minmax(120px,1.2fr)_minmax(90px,1fr)_minmax(90px,1fr)_50px_40px_80px_minmax(120px,1.5fr)_minmax(110px,1fr)] gap-2 px-3 pl-9 py-1 eyebrow text-[9px]">
            <span>Field</span><span>Source type</span><span>Logical type</span><span>Empty</span><span>Key</span><span>Sure</span><span title={sampleStatus(view.keepSampleValues)}>{view.keepSampleValues ? "Samples" : "Distinct count"}</span><span>Links to</span>
          </div>
          {t.fields.map((f) => {
            const matches = linkFor(f.id);
            const s = f.stats;
            return (
              <div key={f.id} onClick={() => onField(f.id)} className="grid grid-cols-[minmax(120px,1.2fr)_minmax(90px,1fr)_minmax(90px,1fr)_50px_40px_80px_minmax(120px,1.5fr)_minmax(110px,1fr)] gap-2 items-center px-3 pl-9 py-[3px] text-[12px] hover:bg-secondary/60 cursor-pointer" data-testid={`row-source-field-${f.id}`}>
                <span className="truncate font-medium" title={f.demandFiles.length ? `Used by ${f.demandFiles.map((d) => d.fileName).join(", ")}` : undefined}>{f.name}{f.corrected.length > 0 && <span className="ml-1 font-mono text-[9px] uppercase text-primary" title={`You corrected: ${f.corrected.join(", ")}`}>fixed</span>}</span>
                <span className="font-mono text-[11px] truncate text-muted-foreground" title={f.typeOrigin === "declared" ? "Declared by the source" : "Worked out from the data"}>{f.sourceType}</span>
                <span className="font-mono text-[11px] truncate">{f.logicalType}</span>
                <span className="font-mono text-[11px]" title={s ? `${s.empty} of ${s.values} empty` : undefined}>{f.nullable ? "yes" : "no"}</span>
                <span className="font-mono text-[10px] text-primary font-semibold">{f.isKey ? "PK" : ""}</span>
                <Confidence value={f.confidence} note={f.confidenceNote} />
                <span className="font-mono text-[10.5px] text-muted-foreground truncate" title={s ? `${s.values} values · ${s.empty} empty · ${s.distinct}${s.distinctCapped ? "+" : ""} distinct` : undefined}>
                  {f.samples.length ? f.samples.slice(0, 3).map((v) => (v === "" ? "∅" : v)).join(" · ") : s ? `${s.distinct}${s.distinctCapped ? "+" : ""} distinct` : ""}
                </span>
                <span className="flex flex-col items-start gap-1">
                  {matches.map(l => (
                    <button key={l.id} onClick={(e) => { e.stopPropagation(); onLink(l.id); }} className="flex flex-wrap items-center gap-1 text-left break-all hover:underline" data-testid={`button-field-link-${l.id}`}>
                      <span className="font-mono text-[11px]">{l.parentTableName}</span><LinkStatusPill l={l} />{l.origin === "user" && <span className="text-[11px]">Added by you</span>}
                    </button>
                  ))}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function SourcesPage() {
  const { modelId } = useParams();
  const id = Number(modelId);
  const search = useSearch();
  const focusFile = Number(new URLSearchParams(search).get("file")) || null;
  const model = useGetModel(id, { query: { enabled: !!id, queryKey: getGetModelQueryKey(id) } });
  const q = useListSources(id, { query: { enabled: !!id, queryKey: getListSourcesQueryKey(id) } });
  const [tab, setTab] = useState<"list" | "diagram">("list");
  const [fieldSel, setFieldSel] = useState<{ tableId: number; fieldId: number } | null>(null);
  const [renaming, setRenaming] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [linkSel, setLinkSel] = useState<number | null>(null);
  const [rereading, setRereading] = useState<number | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [script, setScript] = useState<number | null>(null);
  const { add, pending, busy, clearErrors } = useAddSources(id);
  const drop = useDropFiles(add);
  const input = useRef<HTMLInputElement>(null);
  const v = q.data;
  const onField = useCallback((tableId: number, fieldId: number) => setFieldSel({ tableId, fieldId }), []);

  const ordered = useMemo(() => {
    if (!v) return [];
    return focusFile ? [...v.files].sort((a, b) => (a.id === focusFile ? -1 : b.id === focusFile ? 1 : 0)) : v.files;
  }, [v, focusFile]);
  const suggested = v?.links.filter((l) => l.status === "suggested") ?? [];
  const selTable = fieldSel ? v?.tables.find((t) => t.id === fieldSel.tableId) : undefined;
  const selField = selTable?.fields.find((f) => f.id === fieldSel?.fieldId) ?? null;
  const selLink: SourceLink | undefined = v?.links.find((l) => l.id === linkSel);

  if (q.isLoading) return <div className="p-6 space-y-3"><Skeleton className="h-10 w-80" /><Skeleton className="h-60" /></div>;
  if (!v) return <div className="p-6">Sources could not be loaded. <button className="text-primary underline" onClick={() => q.refetch()}>Retry</button></div>;

  return (
    <div className="h-full flex flex-col" {...drop.props}>
      <PageHeader eyebrow={`Sources · ${model.data?.name ?? ""}`} title={<span className="flex items-center gap-3"><Link href={`/models/${id}`} className="text-muted-foreground hover:text-foreground"><ArrowLeft className="w-5 h-5" /></Link>Sources</span>}>
        <span className="font-mono text-[11px] text-muted-foreground mr-2">{v.files.length} files · {v.tables.length} tables · {v.links.filter((l) => l.status !== "rejected").length} links{suggested.length ? ` (${suggested.length} unconfirmed)` : ""}</span>
        <Tabs value={tab} onValueChange={(t) => setTab(t as "list" | "diagram")}>
          <TabsList className="h-8"><TabsTrigger value="list" data-testid="tab-sources-list">List</TabsTrigger><TabsTrigger value="diagram" data-testid="tab-sources-diagram">Diagram</TabsTrigger></TabsList>
        </Tabs>
        <Btn variant="outline" className="h-8" data-testid="add-link" disabled={busy || v.tables.filter(t => t.fields.length).length < 2} onClick={() => setAdding(true)}>Add link</Btn>
        <Btn variant="primary" className="h-8" disabled={busy} onClick={() => input.current?.click()} data-testid="button-add-sources-page">
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileUp className="w-3.5 h-3.5" />} Add files
        </Btn>
        <input ref={input} type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
      </PageHeader>
      <p className="border-b px-6 py-2 text-xs text-muted-foreground">{sampleStatus(v.keepSampleValues)}</p>
      {(pending.length > 0 || drop.over) && (
        <div className="border-b bg-card px-6 py-2 space-y-1 text-[12px]">
          {drop.over && <div className="text-primary">Drop to add as sources</div>}
          {pending.map((p) => (
            <div key={p.name} className={`flex items-center gap-2 ${p.error ? "text-destructive" : "text-muted-foreground"}`}>
              {p.error ? <AlertTriangle className="w-3.5 h-3.5" /> : <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {p.error ?? `Reading ${p.name} (${bytes(p.size)})…`}
              {p.error && <button onClick={clearErrors}><X className="w-3.5 h-3.5" /></button>}
            </div>
          ))}
        </div>
      )}
      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0">
          {v.files.length === 0 && (
            <div className="p-10 text-center text-muted-foreground">No sources yet. Drop files anywhere on this page, or use Add files.</div>
          )}
          {tab === "list" && v.files.length > 0 && (
            <div className="h-full overflow-y-auto scroll-thin p-6 space-y-4">
              <ManualChangesCard modelId={id} />
              {ordered.map((f) => (
                <section key={f.id} className={`border bg-card rounded-sm ${f.id === focusFile ? "ring-1 ring-primary/40" : ""}`} data-testid={`section-source-${f.id}`}>
                  <FileHeader f={f} onReread={() => setRereading(f.id)} onRemove={() => setRemoving(f.id)} onScript={() => setScript(f.id)} />
                  {v.tables.filter((t) => t.sourceFileId === f.id).map((t) => (
                    <TableBlock key={t.id} t={t} view={v} onField={(fid) => setFieldSel({ tableId: t.id, fieldId: fid })} onRename={() => setRenaming(t.id)} onLink={setLinkSel} />
                  ))}
                  {f.tableCount === 0 && <div className="px-3 py-3 text-[12px] text-muted-foreground">Nothing could be read from this file.</div>}
                </section>
              ))}
            </div>
          )}
          {tab === "diagram" && v.files.length > 0 && (
            <ReactFlowProvider>
              <div className="h-full" data-testid="canvas-sources"><SourcesDiagram view={v} selectedLink={linkSel} onLink={setLinkSel} onField={onField} /></div>
            </ReactFlowProvider>
          )}
        </div>
        {selLink && (
          <aside className="w-[340px] shrink-0 border-l bg-card p-4 overflow-y-auto scroll-thin">
            <div className="flex items-center justify-between mb-2"><h3 className="eyebrow">Link</h3><button onClick={() => setLinkSel(null)}><X className="w-3.5 h-3.5" /></button></div>
            <LinkPanel key={selLink.id} modelId={id} link={selLink} view={v} />
          </aside>
        )}
      </div>
      {adding && <AddLink view={v} close={linkId => { setAdding(false); if (linkId) setLinkSel(linkId); }} />}
      {selTable && <FieldDialog modelId={id} table={selTable} field={selField} onClose={() => setFieldSel(null)} />}
      <TableRenameDialog modelId={id} table={v.tables.find((t) => t.id === renaming) ?? null} onClose={() => setRenaming(null)} />
      <RereadDialog modelId={id} file={v.files.find((f) => f.id === rereading) ?? null} onClose={() => setRereading(null)} />
      <ScriptDialog sourceId={script} onClose={() => setScript(null)} />
      <RemoveDialog modelId={id} file={v.files.find((f) => f.id === removing) ?? null} onClose={() => setRemoving(null)} onRemoved={() => setLinkSel(null)} />
    </div>
  );
}
