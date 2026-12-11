import { useMemo, useRef, useState } from "react";
import { Link, useParams, useSearch } from "wouter";
import { ArrowLeft, FileSearch, Loader2, Star, Trash2, Undo2, X, Check, Merge, Split, AlertTriangle, Pencil } from "lucide-react";
import {
  useListDemand,
  getListDemandQueryKey,
  useListSources,
  getListSourcesQueryKey,
  useGetModel,
  getGetModelQueryKey,
  updateDemandItem,
  mergeDemandItems,
  splitDemandItem,
  updateDemandBinding,
  setSourceTakeover,
  removeDemandFile,
} from "@workspace/api-client-react";
import type { DemandItem, DemandView, DemandAssumption, SourcesView } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { apiError } from "@/components/wb/ctx";
import { useDropFiles } from "@/components/sources/hooks";
import { useAddDemandFiles, useRefreshDemand, useDemandRemovedToast, DEMAND_ACCEPT } from "@/components/demand/hooks";
import { KindPill, BindingLine, PendingList, FILE_KIND, KIND_LABEL } from "@/components/demand/bits";

type Tab = "together" | "files" | "assumptions" | "unused";
type FieldOption = { id: number; label: string; source: string };

function fieldOptions(s: SourcesView | undefined): FieldOption[] {
  if (!s) return [];
  const file = new Map(s.files.map((f) => [f.id, f.fileName]));
  return s.tables.flatMap((t) => t.fields.map((f) => ({ id: f.id, label: `${t.name}.${f.name}`, source: file.get(t.sourceFileId) ?? "" })));
}

/** Pick another source field for a demand item: the app's alternatives first, then every field. */
function FieldPicker({ options, preferred, onPick }: { options: FieldOption[]; preferred: number[]; onPick: (id: number) => void }) {
  const sorted = [...options].sort((a, b) => Number(preferred.includes(b.id)) - Number(preferred.includes(a.id)) || a.label.localeCompare(b.label));
  return (
    <select
      className="h-6 text-[11.5px] border rounded-sm bg-card px-1 max-w-[220px]"
      value=""
      onChange={(e) => e.target.value && onPick(Number(e.target.value))}
      data-testid="select-demand-field"
    >
      <option value="">Use another field…</option>
      {sorted.map((o) => (
        <option key={o.id} value={o.id}>
          {preferred.includes(o.id) ? "★ " : ""}
          {o.label} ({o.source})
        </option>
      ))}
    </select>
  );
}

function ItemPanel({ item, options, onClose, run }: { item: DemandItem; options: FieldOption[]; onClose: () => void; run: (fn: () => Promise<unknown>) => void }) {
  const [name, setName] = useState(item.name);
  const [editing, setEditing] = useState(false);
  const [splitRefs, setSplitRefs] = useState<number[]>([]);
  return (
    <aside className="w-[380px] shrink-0 border-l bg-card p-4 overflow-y-auto scroll-thin space-y-4 text-[12.5px]" data-testid="panel-demand-item">
      <div className="flex items-center justify-between">
        <KindPill kind={item.kind} />
        <button onClick={onClose}><X className="w-3.5 h-3.5" /></button>
      </div>
      {editing ? (
        <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); run(() => updateDemandItem(item.id, { name })); setEditing(false); }}>
          <Input value={name} onChange={(e) => setName(e.target.value)} className="h-7" autoFocus data-testid="input-demand-name" />
          <Btn variant="primary" type="submit" disabled={!name.trim()}><Check className="w-3.5 h-3.5" /></Btn>
        </form>
      ) : (
        <div className="flex items-center gap-2">
          <h3 className="font-semibold text-[15px]">{item.name}</h3>
          <button onClick={() => { setName(item.name); setEditing(true); }} title="Rename" className="text-muted-foreground hover:text-foreground" data-testid="button-rename-demand"><Pencil className="w-3 h-3" /></button>
        </div>
      )}
      <div className="flex gap-1.5">
        <Btn variant="outline" onClick={() => run(() => updateDemandItem(item.id, { important: !item.important }))} data-testid="button-important-demand">
          <Star className={`w-3.5 h-3.5 ${item.important ? "fill-[hsl(var(--amber))] text-[hsl(var(--amber))]" : ""}`} /> {item.important ? "Important" : "Mark important"}
        </Btn>
        <Btn variant={item.removed ? "outline" : "danger"} onClick={() => run(() => updateDemandItem(item.id, { removed: !item.removed }))} data-testid="button-remove-demand-item">
          {item.removed ? <><Undo2 className="w-3.5 h-3.5" /> Put back</> : <><Trash2 className="w-3.5 h-3.5" /> Remove</>}
        </Btn>
      </div>
      {(item.calculation || item.aggregation || item.level) && (
        <div>
          <div className="eyebrow mb-1">How it is worked out</div>
          {item.aggregation && <div className="font-mono text-[11.5px]">{item.aggregation}</div>}
          {item.level && <div className="font-mono text-[11.5px]">by {item.level}</div>}
          {item.calculation && <pre className="font-mono text-[11px] whitespace-pre-wrap bg-secondary/50 p-2 rounded-sm mt-1">{item.calculation}</pre>}
        </div>
      )}
      <div>
        <div className="eyebrow mb-1">Source fields</div>
        {item.bindings.length === 0 && <div className="text-destructive">Not tied to any source field</div>}
        <ul className="space-y-2">
          {item.bindings.map((b) => (
            <li key={b.id} className="space-y-1" data-testid={`binding-${b.id}`}>
              <div className="text-[11px] text-muted-foreground">Named <span className="font-mono">{b.asNamed}</span></div>
              <BindingLine b={b} />
              <div className="text-[11px] text-muted-foreground">{b.sourceFileName} · {b.logicalType}{b.note ? ` · ${b.note}` : ""}</div>
              {b.problem && <div className="text-[11px] text-destructive">{b.problem}</div>}
              <div className="flex gap-1.5 items-center">
                {(b.match === "close" || b.match === "assumed") && (
                  <Btn variant="outline" className="h-6 text-[11.5px]" onClick={() => run(() => updateDemandBinding(b.id, { accept: true }))} data-testid={`button-accept-binding-${b.id}`}><Check className="w-3 h-3" /> Right</Btn>
                )}
                <FieldPicker options={options} preferred={b.alternatives.map((a) => a.fieldId)} onPick={(fid) => run(() => updateDemandBinding(b.id, { sourceFieldId: fid }))} />
              </div>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <div className="flex items-center justify-between mb-1">
          <div className="eyebrow">Asked for in {item.fileCount} {item.fileCount === 1 ? "file" : "files"} ({item.refs.length} {item.refs.length === 1 ? "place" : "places"})</div>
          {item.refs.length > 1 && (
            <Btn variant="outline" className="h-6 text-[11.5px]" disabled={!splitRefs.length || splitRefs.length === item.refs.length} onClick={() => { run(() => splitDemandItem(item.id, { refIds: splitRefs })); setSplitRefs([]); }} data-testid="button-split-demand" title="The ticked places become a separate item">
              <Split className="w-3 h-3" /> Split off
            </Btn>
          )}
        </div>
        <ul className="space-y-2">
          {item.refs.map((r) => (
            <li key={r.id} className="flex gap-2">
              {item.refs.length > 1 && (
                <input type="checkbox" className="mt-1" checked={splitRefs.includes(r.id)} onChange={(e) => setSplitRefs((s) => (e.target.checked ? [...s, r.id] : s.filter((x) => x !== r.id)))} data-testid={`check-ref-${r.id}`} />
              )}
              <div className="min-w-0">
                <div className="text-[11.5px]"><span className="font-medium">{r.fileName}</span> <span className="text-muted-foreground">{r.place}</span>{r.role && r.role !== "group" && <span className="ml-1 font-mono text-[9.5px] uppercase text-[hsl(var(--amber))]">{r.role}</span>}</div>
                <pre className="font-mono text-[11px] whitespace-pre-wrap text-muted-foreground">{r.detail || r.text}</pre>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}

function Together({ v, sel, setSel, open, setOpen, run }: { v: DemandView; sel: number[]; setSel: (s: number[]) => void; open: number | null; setOpen: (id: number) => void; run: (fn: () => Promise<unknown>) => void }) {
  const [kind, setKind] = useState<string>("all");
  const [showRemoved, setShowRemoved] = useState(false);
  const kinds = ["measure", "attribute", "filter", "grain", "kpi", "join"].filter((k) => v.items.some((i) => i.kind === k));
  const shown = v.items.filter((i) => (kind === "all" || i.kind === kind) && (showRemoved || !i.removed));
  const selItems = v.items.filter((i) => sel.includes(i.id));
  const canMerge = selItems.length >= 2 && selItems.every((i) => i.kind === selItems[0]!.kind);
  return (
    <div className="p-6 space-y-3">
      <div className="flex items-center gap-1.5 flex-wrap">
        {["all", ...kinds].map((k) => (
          <button key={k} onClick={() => setKind(k)} className={`h-6 px-2 rounded-sm text-[11.5px] border ${kind === k ? "bg-primary text-primary-foreground border-primary" : "bg-card hover:bg-secondary"}`} data-testid={`filter-kind-${k}`}>
            {k === "all" ? "All" : KIND_LABEL[k]} <span className="font-mono opacity-70">{k === "all" ? v.items.filter((i) => !i.removed).length : v.items.filter((i) => i.kind === k && !i.removed).length}</span>
          </button>
        ))}
        <label className="ml-3 text-[11.5px] text-muted-foreground flex items-center gap-1.5"><input type="checkbox" checked={showRemoved} onChange={(e) => setShowRemoved(e.target.checked)} /> Show removed</label>
        <span className="ml-auto flex items-center gap-2">
          {sel.length > 0 && <span className="text-[11.5px] text-muted-foreground">{sel.length} selected</span>}
          <Btn variant="outline" disabled={!canMerge} onClick={() => { run(() => mergeDemandItems(sel[0]!, { itemIds: sel })); setSel([]); }} title={selItems.length >= 2 && !canMerge ? "Only items of the same kind can be merged" : "Merge the selected items into the first one"} data-testid="button-merge-demand">
            <Merge className="w-3.5 h-3.5" /> Merge
          </Btn>
        </span>
      </div>
      <div className="border bg-card rounded-sm">
        <div className="grid grid-cols-[24px_22px_80px_minmax(160px,1.2fr)_70px_minmax(200px,1.5fr)_minmax(160px,1fr)] gap-2 px-3 py-1.5 border-b eyebrow">
          <span /><span /><span>Kind</span><span>Name</span><span className="text-right">Files</span><span>Source fields</span><span>Asked for in</span>
        </div>
        {shown.map((i) => (
          <div key={i.id} onClick={() => setOpen(i.id)} className={`grid grid-cols-[24px_22px_80px_minmax(160px,1.2fr)_70px_minmax(200px,1.5fr)_minmax(160px,1fr)] gap-2 items-center px-3 py-1.5 border-b last:border-0 cursor-pointer hover:bg-secondary/60 ${open === i.id ? "bg-secondary/70" : ""} ${i.removed ? "opacity-50" : ""}`} data-testid={`row-demand-item-${i.id}`}>
            <input type="checkbox" onClick={(e) => e.stopPropagation()} checked={sel.includes(i.id)} onChange={(e) => setSel(e.target.checked ? [...sel, i.id] : sel.filter((x) => x !== i.id))} data-testid={`check-demand-${i.id}`} />
            <button onClick={(e) => { e.stopPropagation(); run(() => updateDemandItem(i.id, { important: !i.important })); }} title={i.important ? "Important" : "Mark as important"}>
              <Star className={`w-3.5 h-3.5 ${i.important ? "fill-[hsl(var(--amber))] text-[hsl(var(--amber))]" : "text-muted-foreground"}`} />
            </button>
            <KindPill kind={i.kind} />
            <span className={`truncate font-medium ${i.removed ? "line-through" : ""}`}>
              {i.name}
              {i.aggregation && i.aggregation !== "calculated" && <span className="ml-1.5 font-mono text-[10.5px] text-muted-foreground">{i.aggregation}</span>}
              {i.level && <span className="ml-1.5 font-mono text-[10.5px] text-muted-foreground">{i.level}</span>}
            </span>
            <span className="font-mono text-right tabular-nums">
              <span className={`inline-block min-w-6 text-center rounded-sm px-1 ${i.fileCount > 1 ? "bg-primary/15 text-primary font-semibold" : ""}`}>{i.fileCount}</span>
            </span>
            <span className="flex flex-col gap-0.5 min-w-0">
              {i.bindings.map((b) => <BindingLine key={b.id} b={b} />)}
              {i.problem && <span className="text-[11px] text-destructive flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> {i.problem}</span>}
            </span>
            <span className="text-[11px] text-muted-foreground truncate" title={i.files.map((f) => f.fileName).join(", ")}>{i.files.map((f) => f.fileName).join(", ")}</span>
          </div>
        ))}
        {shown.length === 0 && <div className="px-3 py-6 text-center text-muted-foreground text-[12px]">Nothing here.</div>}
      </div>
    </div>
  );
}

function Files({ v, focus, onItem, onRemove }: { v: DemandView; focus: number | null; onItem: (id: number) => void; onRemove: (id: number, name: string) => void }) {
  const files = focus ? [...v.files].sort((a, b) => (a.id === focus ? -1 : b.id === focus ? 1 : 0)) : v.files;
  return (
    <div className="p-6 space-y-4">
      {files.map((f) => {
        const mine = v.items.filter((i) => !i.removed && i.refs.some((r) => r.demandFileId === f.id));
        return (
          <section key={f.id} className={`border bg-card rounded-sm ${f.id === focus ? "ring-1 ring-primary/40" : ""}`} data-testid={`section-demand-${f.id}`}>
            <div className="px-3 py-2 border-b bg-secondary/40">
              <div className="flex items-center gap-2">
                <span className="font-semibold">{f.fileName}</span>
                <span className="font-mono text-[10.5px] text-muted-foreground">{FILE_KIND[f.kind] ?? f.kind}{f.format ? ` · ${f.format}` : ""} · read by {f.readBy === "ai" ? "the AI" : "the app"}</span>
                <Btn variant="ghost" className="ml-auto h-6 px-2 text-[11.5px] hover:text-destructive" onClick={() => onRemove(f.id, f.fileName)} data-testid={`button-remove-demand-${f.id}`}><Trash2 className="w-3 h-3" /> Remove</Btn>
              </div>
              {f.summary && <div className="text-[12px] mt-0.5">{f.summary}</div>}
              <div className="text-[11.5px] text-muted-foreground mt-0.5">Uses tables: {f.tables.join(", ") || "none"}</div>
              {f.problemCount > 0 && (
                <ul className="mt-1 text-[11.5px] space-y-0.5">
                  {f.problems.map((p, i) => <li key={i} className="text-[hsl(var(--amber))]"><span className="font-mono">{p.place}</span> — {p.message}</li>)}
                </ul>
              )}
            </div>
            {["measure", "kpi", "attribute", "grain", "filter", "join"].map((k) => {
              const ks = mine.filter((i) => i.kind === k);
              if (!ks.length) return null;
              return (
                <div key={k} className="px-3 py-2 border-b last:border-0">
                  <div className="eyebrow mb-1">{KIND_LABEL[k]}s</div>
                  <ul className="space-y-1">
                    {ks.map((i) => {
                      const ref = i.refs.find((r) => r.demandFileId === f.id)!;
                      return (
                        <li key={i.id} className="grid grid-cols-[minmax(140px,1fr)_minmax(160px,1.5fr)_minmax(160px,1fr)] gap-3 items-start text-[12px] cursor-pointer hover:bg-secondary/60 px-1 rounded-sm" onClick={() => onItem(i.id)}>
                          <span className="font-medium truncate">{i.name}{ref.role && ref.role !== "group" && <span className="ml-1.5 font-mono text-[9.5px] uppercase text-[hsl(var(--amber))]">{ref.role}</span>}</span>
                          <span className="font-mono text-[11px] text-muted-foreground truncate" title={ref.text}>{k === "filter" ? ref.detail : i.calculation || ref.text}</span>
                          <span className="flex flex-col">{i.bindings.map((b) => <BindingLine key={b.id} b={b} />)}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
            {mine.length === 0 && <div className="px-3 py-3 text-[12px] text-muted-foreground">Nothing about data use was found in this file.</div>}
          </section>
        );
      })}
    </div>
  );
}

function Assumptions({ v, options, run }: { v: DemandView; options: FieldOption[]; run: (fn: () => Promise<unknown>) => void }) {
  const accept = (a: DemandAssumption) => run(() => Promise.all(a.bindingIds.map((id) => updateDemandBinding(id, { accept: true }))));
  const pick = (a: DemandAssumption, fid: number) => run(() => Promise.all(a.bindingIds.map((id) => updateDemandBinding(id, { sourceFieldId: fid }))));
  if (!v.assumptions.length) return <div className="p-10 text-center text-muted-foreground">No assumptions: every demand item matched a source field by name, was built from demand, or you confirmed it.</div>;
  return (
    <div className="p-6 space-y-2">
      {v.assumptions.map((a, i) => (
        <div key={i} className="border bg-card rounded-sm px-3 py-2 text-[12.5px]" data-testid={`assumption-${a.kind}-${a.tableId ?? a.bindingId}`}>
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="font-medium">{a.what}</div>
              <div className="text-[11.5px] text-muted-foreground">{a.why}</div>
              {a.affects.length > 0 && <div className="text-[11.5px] text-muted-foreground mt-0.5">Affects: {a.affects.join(", ")}</div>}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {a.kind === "match" ? (
                <>
                  <Btn variant="outline" className="h-6 text-[11.5px]" onClick={() => accept(a)} data-testid="button-accept-assumption"><Check className="w-3 h-3" /> Right</Btn>
                  <FieldPicker options={options} preferred={a.alternatives.map((x) => x.fieldId)} onPick={(fid) => pick(a, fid)} />
                </>
              ) : a.what.includes("kept apart") ? (
                <Btn variant="outline" className="h-6 text-[11.5px]" onClick={() => run(() => setSourceTakeover(a.tableId!, { useReal: true }))} data-testid="button-use-real">Use the real file</Btn>
              ) : (
                <Btn variant="outline" className="h-6 text-[11.5px]" onClick={() => run(() => setSourceTakeover(a.tableId!, { useReal: false }))} data-testid="button-keep-apart"><Undo2 className="w-3 h-3" /> Reverse: keep apart</Btn>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function Unused({ v, modelId }: { v: DemandView; modelId: number }) {
  if (!v.unused.length) return <div className="p-10 text-center text-muted-foreground">Every source field is used by some demand.</div>;
  const total = v.unused.reduce((n, t) => n + t.fields.length, 0);
  return (
    <div className="p-6 space-y-3">
      <div className="text-[12px] text-muted-foreground">{total} source fields in {v.unused.length} tables are not used by any demand file.</div>
      {v.unused.map((t) => (
        <div key={t.tableId} className="border bg-card rounded-sm" data-testid={`unused-${t.tableId}`}>
          <div className="px-3 py-1.5 border-b bg-secondary/40 flex items-center gap-2">
            <span className="font-medium">{t.tableName}</span>
            <Link href={`/models/${modelId}/sources?file=${t.sourceFileId}`} className="text-[11.5px] text-primary hover:underline">{t.sourceFileName}</Link>
            <span className="ml-auto font-mono text-[10.5px] text-muted-foreground">{t.fields.length} of {t.fieldCount} fields unused</span>
          </div>
          <div className="px-3 py-2 flex flex-wrap gap-1.5">
            {t.fields.map((f) => <span key={f.id} className="font-mono text-[11px] border rounded-sm px-1.5" title={f.logicalType}>{f.name}</span>)}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function DemandPage() {
  const { modelId } = useParams();
  const id = Number(modelId);
  const focusFile = Number(new URLSearchParams(useSearch()).get("file")) || null;
  const model = useGetModel(id, { query: { enabled: !!id, queryKey: getGetModelQueryKey(id) } });
  const q = useListDemand(id, { query: { enabled: !!id, queryKey: getListDemandQueryKey(id) } });
  const sources = useListSources(id, { query: { enabled: !!id, queryKey: getListSourcesQueryKey(id) } });
  const [tab, setTab] = useState<Tab>(focusFile ? "files" : "together");
  const [sel, setSel] = useState<number[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useRefreshDemand(id);
  const removedToast = useDemandRemovedToast(id);
  const { add, cancel, pending, busy, clearErrors } = useAddDemandFiles(id);
  const drop = useDropFiles(add);
  const input = useRef<HTMLInputElement>(null);
  const options = useMemo(() => fieldOptions(sources.data), [sources.data]);
  const v = q.data;

  const run = (fn: () => Promise<unknown>) => {
    setError(null);
    fn().then(refresh, (e) => setError(apiError(e)));
  };
  const openItem = v?.items.find((i) => i.id === open);

  if (q.isLoading) return <div className="p-6 space-y-3"><Skeleton className="h-10 w-80" /><Skeleton className="h-60" /></div>;
  if (!v) return <div className="p-6">Demand could not be loaded. <button className="text-primary underline" onClick={() => q.refetch()}>Retry</button></div>;

  return (
    <div className="h-full flex flex-col" {...drop.props}>
      <PageHeader eyebrow={`Demand · ${model.data?.name ?? ""}`} title={<span className="flex items-center gap-3"><Link href={`/models/${id}`} className="text-muted-foreground hover:text-foreground"><ArrowLeft className="w-5 h-5" /></Link>Demand</span>}>
        <span className="font-mono text-[11px] text-muted-foreground mr-2">
          {v.files.length} files · {v.items.filter((i) => !i.removed).length} items{v.gaps.length ? ` · ${v.gaps.length} gaps` : " · no gaps"}
        </span>
        <Tabs value={tab} onValueChange={(t) => setTab(t as Tab)}>
          <TabsList className="h-8">
            <TabsTrigger value="together" data-testid="tab-demand-together">Together</TabsTrigger>
            <TabsTrigger value="files" data-testid="tab-demand-files">By file</TabsTrigger>
            <TabsTrigger value="assumptions" data-testid="tab-demand-assumptions">Assumptions{v.assumptions.length ? ` (${v.assumptions.length})` : ""}</TabsTrigger>
            <TabsTrigger value="unused" data-testid="tab-demand-unused">Unused data</TabsTrigger>
          </TabsList>
        </Tabs>
        <Btn variant="primary" className="h-8" disabled={busy} onClick={() => input.current?.click()} data-testid="button-add-demand-page">
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileSearch className="w-3.5 h-3.5" />} Add files
        </Btn>
        <input ref={input} type="file" multiple accept={DEMAND_ACCEPT} className="hidden" onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
      </PageHeader>
      {(pending.length > 0 || drop.over || error) && (
        <div className="border-b bg-card px-6 py-2 space-y-1 text-[12px]">
          {drop.over && <div className="text-primary">Drop to add as demand</div>}
          <PendingList pending={pending} onCancel={cancel} onClear={clearErrors} />
          {error && <div className="text-destructive flex items-center gap-2">{error}<button onClick={() => setError(null)}><X className="w-3.5 h-3.5" /></button></div>}
        </div>
      )}
      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 overflow-y-auto scroll-thin">
          {v.files.length === 0 ? (
            <div className="p-10 text-center text-muted-foreground">No demand yet. Drop analyst SQL, report exports, BI reports or requirement documents anywhere on this page, or use Add files.</div>
          ) : tab === "together" ? (
            <Together v={v} sel={sel} setSel={setSel} open={open} setOpen={setOpen} run={run} />
          ) : tab === "files" ? (
            <Files v={v} focus={focusFile} onItem={setOpen} onRemove={(fid, name) => run(async () => { await removeDemandFile(fid); removedToast(fid, name); })} />
          ) : tab === "assumptions" ? (
            <Assumptions v={v} options={options} run={run} />
          ) : (
            <Unused v={v} modelId={id} />
          )}
        </div>
        {openItem && <ItemPanel key={openItem.id} item={openItem} options={options} onClose={() => setOpen(null)} run={run} />}
      </div>
    </div>
  );
}
