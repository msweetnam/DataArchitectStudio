import { useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Pencil, Plus, Trash2, X, Check, ArrowRight } from "lucide-react";
import {
  useGetDesign,
  getGetDesignQueryKey,
  useTraceAttribute,
  getTraceAttributeQueryKey,
  setTableLineage,
  getListDiagramFindingsQueryKey,
  getListDiagramChangesQueryKey,
} from "@workspace/api-client-react";
import type { DesignTable, DesignView, FieldRef, TableLineageInput } from "@workspace/api-client-react";
import { apiError } from "@/components/wb/ctx";

type Join = TableLineageInput["joins"][number];

export function FieldChips({ fields }: { fields: FieldRef[] }) {
  if (!fields.length) return <span className="text-muted-foreground">no source field</span>;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {fields.map((f) => (
        <span key={f.fieldId} title={f.fileName} className={`font-mono text-[11px] border rounded-sm px-1 ${f.active ? "" : "line-through text-destructive border-destructive/40"}`}>{f.label}</span>
      ))}
    </span>
  );
}

function FieldSelect({ v, value, onChange, testId }: { v: DesignView; value: number | undefined; onChange: (id: number) => void; testId: string }) {
  return (
    <select value={value ?? ""} onChange={(e) => onChange(Number(e.target.value))} className="h-6 w-full min-w-0 border rounded-[2px] bg-card text-[11px] font-mono px-1" data-testid={testId}>
      <option value="">field…</option>
      {v.sourceTables.map((t) => (
        <optgroup key={t.tableId} label={`${t.name} (${t.fileName})`}>
          {t.fields.map((f) => <option key={f.fieldId} value={f.fieldId}>{t.name}.{f.name}</option>)}
        </optgroup>
      ))}
    </select>
  );
}

/** Lineage input from what the design shows, so an edit only changes what the user touched. */
function toInput(t: DesignTable): TableLineageInput {
  return {
    sourceTableIds: t.sources.filter((s) => s.active).map((s) => s.tableId),
    joins: t.joins.map((j) => ({ leftFieldIds: j.leftFieldIds, rightFieldIds: j.rightFieldIds, kind: j.kind, linkId: null, note: j.note })),
    filters: t.filters.map((f) => ({ expression: f.expression })),
    demandItemIds: t.serves.map((s) => s.itemId),
  };
}

/** How a target table is built: its source tables, joins and filters, with problems marked. Joins can be edited. */
export function TableLineage({ v, t, onSaved, compact }: { v: DesignView; t: DesignTable; onSaved?: () => void; compact?: boolean }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [draft, setDraft] = useState<Join>({ leftFieldIds: [], rightFieldIds: [], kind: "inner" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (joins: Join[]) => {
    setBusy(true);
    setError(null);
    try {
      await setTableLineage(t.entityId, { ...toInput(t), joins });
      setEditing(null);
      qc.invalidateQueries({ queryKey: getGetDesignQueryKey(v.modelId) });
      if (v.diagramId) {
        qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(v.diagramId) });
        qc.invalidateQueries({ queryKey: getListDiagramChangesQueryKey(v.diagramId) });
      }
      onSaved?.();
    } catch (e) {
      setError(apiError(e));
    } finally {
      setBusy(false);
    }
  };
  const current = toInput(t).joins;
  const start = (i: number | "new") => {
    setDraft(i === "new" ? { leftFieldIds: [], rightFieldIds: [], kind: "inner" } : { ...current[i]! });
    setEditing(i);
  };
  const ok = draft.leftFieldIds[0] && draft.rightFieldIds[0];
  const text = compact ? "text-[11.5px]" : "text-[12.5px]";
  return (
    <div className={`space-y-2 ${text}`} data-testid={`lineage-${t.entityId}`}>
      <div>
        <div className="eyebrow mb-1">Built from</div>
        {t.sources.length === 0 && <div className="text-muted-foreground">No source tables recorded</div>}
        <div className="flex flex-wrap gap-1">
          {t.sources.map((s) => (
            <span key={s.tableId} title={s.fileName} className={`font-mono text-[11px] border rounded-sm px-1 ${s.active ? "" : "line-through text-destructive border-destructive/40"}`}>{s.name}</span>
          ))}
        </div>
      </div>
      <div>
        <div className="flex items-center justify-between mb-1">
          <div className="eyebrow">Joins</div>
          {editing === null && <button onClick={() => start("new")} className="text-muted-foreground hover:text-primary" title="Add a join" data-testid="button-add-join"><Plus className="w-3 h-3" /></button>}
        </div>
        {t.joins.length === 0 && editing !== "new" && <div className="text-muted-foreground">No joins</div>}
        <ul className="space-y-1">
          {t.joins.map((j) => (
            <li key={j.index} data-testid={`join-${t.entityId}-${j.index}`}>
              {editing === j.index ? null : (
                <div className="flex items-start gap-1.5">
                  <span className="font-mono text-[10px] uppercase text-muted-foreground mt-0.5 w-9 shrink-0">{j.kind}</span>
                  <span className="font-mono text-[11px] flex-1 min-w-0 break-words">{j.text}</span>
                  <button onClick={() => start(j.index)} className="text-muted-foreground hover:text-primary" title="Change join" data-testid={`button-edit-join-${j.index}`}><Pencil className="w-3 h-3" /></button>
                  <button onClick={() => save(current.filter((_, i) => i !== j.index))} className="text-muted-foreground hover:text-destructive" title="Remove join" data-testid={`button-remove-join-${j.index}`}><Trash2 className="w-3 h-3" /></button>
                </div>
              )}
              {j.problem && editing !== j.index && <div className="flex gap-1 text-[11px] text-destructive ml-10" data-testid={`problem-join-${j.index}`}><AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" />{j.problem}</div>}
              {j.note && editing !== j.index && <div className="text-[11px] text-muted-foreground ml-10">{j.note}</div>}
            </li>
          ))}
        </ul>
        {editing !== null && (
          <div className="border rounded-sm p-1.5 space-y-1 bg-secondary/30 mt-1" data-testid="form-join">
            <FieldSelect v={v} value={draft.leftFieldIds[0]} onChange={(id) => setDraft({ ...draft, leftFieldIds: [id] })} testId="select-join-left" />
            <div className="text-center text-[10px] text-muted-foreground">equals</div>
            <FieldSelect v={v} value={draft.rightFieldIds[0]} onChange={(id) => setDraft({ ...draft, rightFieldIds: [id] })} testId="select-join-right" />
            <div className="flex gap-1 items-center">
              <select value={draft.kind ?? "inner"} onChange={(e) => setDraft({ ...draft, kind: e.target.value })} className="h-6 border rounded-[2px] bg-card text-[11px] px-1" data-testid="select-join-kind">
                {["inner", "left", "full"].map((k) => <option key={k}>{k}</option>)}
              </select>
              <span className="flex-1" />
              <button onClick={() => setEditing(null)} className="h-6 px-1.5 border rounded-[2px] bg-card"><X className="w-3 h-3" /></button>
              <button
                disabled={!ok || busy}
                onClick={() => save(editing === "new" ? [...current, draft] : current.map((x, i) => (i === editing ? draft : x)))}
                className="h-6 px-2 rounded-[2px] bg-primary text-primary-foreground disabled:opacity-40 flex items-center gap-1 text-[11px]"
                data-testid="button-save-join"
              ><Check className="w-3 h-3" /> Save</button>
            </div>
          </div>
        )}
      </div>
      {t.filters.length > 0 && (
        <div>
          <div className="eyebrow mb-1">Filters</div>
          {t.filters.map((f) => (
            <div key={f.index}>
              <div className="font-mono text-[11px]">{f.expression}</div>
              {f.problem && <div className="text-[11px] text-destructive">{f.problem}</div>}
            </div>
          ))}
        </div>
      )}
      {t.notes && <div><div className="eyebrow mb-1">How it is built</div><div className="whitespace-pre-wrap">{t.notes}</div></div>}
      {t.serves.length > 0 && (
        <div>
          <div className="eyebrow mb-1">Serves</div>
          <div className="flex flex-wrap gap-1">{t.serves.map((s) => <span key={s.itemId} className="text-[11px] border rounded-sm px-1">{s.kind} · {s.name}</span>)}</div>
        </div>
      )}
      {error && <div className="text-destructive text-[11px]">{error}</div>}
    </div>
  );
}

/** Workbench: the sources of the selected logical table (when it was designed from sources). */
export function EntitySourcesSection({ modelId, entityId }: { modelId: number; entityId: number }) {
  const q = useGetDesign(modelId, { query: { queryKey: getGetDesignQueryKey(modelId) } });
  const t = q.data?.tables.find((x) => x.entityId === entityId);
  if (!q.data || !t?.designed) return null;
  return (
    <div className="pt-2 border-t mt-2" data-testid="section-entity-sources">
      <div className="flex items-center justify-between mb-1">
        <div className="eyebrow">Sources</div>
        <Link href={`/models/${modelId}/design?table=${entityId}`} className="text-[10.5px] text-primary hover:underline inline-flex items-center gap-0.5">Design <ArrowRight className="w-2.5 h-2.5" /></Link>
      </div>
      <TableLineage v={q.data} t={t} compact />
    </div>
  );
}

/** Workbench: where a column comes from. A physical column is traced through the logical column it came from. */
export function AttributeSourcesSection({ modelId, attributeId, isPhysical }: { modelId: number; attributeId: number; isPhysical: boolean }) {
  const design = useGetDesign(modelId, { query: { enabled: !isPhysical, queryKey: getGetDesignQueryKey(modelId) } });
  const trace = useTraceAttribute(attributeId, { query: { enabled: isPhysical, queryKey: getTraceAttributeQueryKey(attributeId) } });
  if (isPhysical) {
    const tr = trace.data;
    if (!tr || (!tr.fields.length && !tr.logical)) return null;
    return (
      <div className="pt-2 border-t mt-2 text-[11.5px] space-y-1" data-testid="section-attr-trace">
        <div className="eyebrow">Comes from</div>
        {tr.logical && <div>Logical column <span className="font-mono">{tr.logical.name}</span></div>}
        {tr.fields.length > 0 ? <div>Source fields <FieldChips fields={tr.fields} /></div> : <div className="text-muted-foreground">{tr.note}</div>}
        {tr.expression && <div className="font-mono text-[11px] bg-secondary/50 p-1 rounded-sm">{tr.expression}</div>}
      </div>
    );
  }
  const c = design.data?.tables.flatMap((t) => t.columns).find((x) => x.attributeId === attributeId);
  const t = design.data?.tables.find((x) => x.columns.some((y) => y.attributeId === attributeId));
  if (!c || !t?.designed) return null;
  return (
    <div className="pt-2 border-t mt-2 text-[11.5px] space-y-1" data-testid="section-attr-sources">
      <div className="eyebrow">Comes from</div>
      <FieldChips fields={c.sources} />
      {c.expression && <div className="font-mono text-[11px] bg-secondary/50 p-1 rounded-sm">{c.expression}</div>}
      {c.serves.length > 0 && <div className="text-muted-foreground">Serves {c.serves.map((s) => s.name).join(", ")}</div>}
      {c.problem && <div className="text-destructive flex gap-1"><AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" />{c.problem}</div>}
    </div>
  );
}
