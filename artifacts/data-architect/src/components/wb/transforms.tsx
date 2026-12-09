import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, ChevronRight, Plus, Trash2, X } from "lucide-react";
import {
  useListTransformations,
  getListTransformationsQueryKey,
  getListDiagramFindingsQueryKey,
  getGetDiagramQueryKey,
  useCreateTransformation,
  useUpdateTransformation,
  useDeleteTransformation,
} from "@workspace/api-client-react";
import type { Transformation, TransformationUpdate, ColumnMapping, Entity } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { useWb, apiError } from "./ctx";

type Layer = "bronze" | "silver" | "gold";
type From = "source" | "bronze" | "silver";
type Pattern = Transformation["loadPattern"];

const HOPS: { from: From; to: Layer; label: string }[] = [
  { from: "source", to: "bronze", label: "Source → Bronze" },
  { from: "bronze", to: "silver", label: "Bronze → Silver" },
  { from: "silver", to: "gold", label: "Silver → Gold" },
];
const PATTERNS: Pattern[] = ["append", "overwrite", "merge", "scd2", "incremental"];
const PREV: Record<Layer, From> = { bronze: "source", silver: "bronze", gold: "silver" };

/** Layer colors, used for the hop headers and layer chips. */
export const LAYER_TONE: Record<string, string> = {
  source: "bg-secondary text-foreground",
  bronze: "bg-[hsl(28_55%_88%)] text-[hsl(24_60%_28%)]",
  silver: "bg-[hsl(220_10%_90%)] text-[hsl(220_12%_30%)]",
  gold: "bg-[hsl(45_80%_86%)] text-[hsl(38_70%_26%)]",
};

export function layerOfEntity(e: Pick<Entity, "options" | "schemaName">): Layer | null {
  const v = (e.options?.layer ?? e.schemaName ?? "").toLowerCase();
  return v === "bronze" || v === "silver" || v === "gold" ? v : null;
}

function qualified(e: Entity | undefined) {
  return e ? (e.schemaName ? `${e.schemaName}.${e.name}` : e.name) : "(missing table)";
}

export function Transformations({ entities }: { entities: Entity[] }) {
  const { diagramId, select, activeSubmodel } = useWb();
  const qc = useQueryClient();
  const { toast } = useToast();
  const list = useListTransformations(diagramId, { query: { queryKey: getListTransformationsQueryKey(diagramId) } });
  const create = useCreateTransformation();
  const [openId, setOpenId] = useState<number | null>(null);
  const activeLayer = (activeSubmodel?.layer ?? null) as Layer | null;
  const [scope, setScope] = useState<"layer" | "all">("layer");
  const byId = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const rows = list.data ?? [];
  const shown = scope === "layer" && activeLayer ? rows.filter((t) => t.toLayer === activeLayer) : rows;
  const refresh = () => {
    qc.invalidateQueries({ queryKey: getListTransformationsQueryKey(diagramId) });
    // transformation edits re-run the layer consistency checks
    qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(diagramId) });
    qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
  };
  const tablesWithout = entities.filter((e) => layerOfEntity(e) && !rows.some((t) => t.targetEntityId === e.id));

  const add = (to: Layer) =>
    create.mutate(
      { diagramId, data: { name: `New ${to} transformation`, fromLayer: PREV[to], toLayer: to, loadPattern: to === "bronze" ? "append" : "merge" } },
      { onSuccess: (t) => { refresh(); setOpenId(t.id); }, onError: (e) => toast({ title: "Could not add the transformation", description: apiError(e), variant: "destructive" }) },
    );

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center gap-2 px-2 py-1 border-b">
        {activeLayer && (["layer", "all"] as const).map((s) => (
          <button key={s} onClick={() => setScope(s)} data-testid={`button-transform-scope-${s}`} className={`font-mono text-[10px] uppercase px-1.5 rounded-[2px] ${scope === s ? "bg-foreground text-background" : "text-muted-foreground"}`}>{s === "layer" ? `into ${activeLayer}` : "all"}</button>
        ))}
        <span className="font-mono text-[10px] text-muted-foreground">{rows.length} transformations</span>
        {tablesWithout.length > 0 && <span className="font-mono text-[10px] text-[hsl(var(--amber))]" title={tablesWithout.map(qualified).join(", ")}>{tablesWithout.length} tables have no incoming transformation</span>}
        <span className="ml-auto text-[10.5px] text-muted-foreground">Design only for now; code generation (dbt) comes later</span>
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin">
        {list.isLoading && <div className="h-8 m-2 bg-secondary animate-pulse" />}
        {HOPS.filter((h) => !(scope === "layer" && activeLayer && h.to !== activeLayer)).map((h) => {
          const items = shown.filter((t) => t.toLayer === h.to);
          return (
            <div key={h.to}>
              <div className={`flex items-center gap-2 px-2 h-6 text-[11px] font-semibold border-b ${LAYER_TONE[h.to]}`}>
                <span>{h.label}</span>
                <span className="font-mono text-[10px] opacity-70">{items.length}</span>
                <button onClick={() => add(h.to)} disabled={create.isPending} className="ml-auto flex items-center gap-0.5 text-[10.5px] font-normal hover:underline" data-testid={`button-add-transform-${h.to}`}><Plus className="w-3 h-3" />Add</button>
              </div>
              {items.length === 0 && <div className="px-3 py-1.5 text-[11.5px] text-muted-foreground border-b">No transformations into {h.to} yet.</div>}
              {items.map((t) => (
                <TransformRow
                  key={t.id}
                  t={t}
                  open={openId === t.id}
                  onToggle={() => setOpenId(openId === t.id ? null : t.id)}
                  byId={byId}
                  entities={entities}
                  onSelectTable={(id) => select({ type: "entity", id })}
                  onChanged={refresh}
                />
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function TransformRow({ t, open, onToggle, byId, entities, onSelectTable, onChanged }: {
  t: Transformation;
  open: boolean;
  onToggle: () => void;
  byId: Map<number, Entity>;
  entities: Entity[];
  onSelectTable: (id: number) => void;
  onChanged: () => void;
}) {
  const target = t.targetEntityId ? byId.get(t.targetEntityId) : undefined;
  const sources = t.fromLayer === "source" ? [] : t.sourceEntityIds.map((id) => byId.get(id)).filter((e): e is Entity => !!e);
  return (
    <div className="border-b" data-testid={`transform-${t.id}`}>
      <div className="grid grid-cols-[14px_minmax(120px,1.2fr)_minmax(120px,1.5fr)_14px_minmax(100px,1fr)_70px] gap-2 items-center px-2 h-[26px] text-[11.5px] hover:bg-secondary/50 cursor-pointer" onClick={onToggle}>
        <ChevronRight className={`w-3 h-3 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`} />
        <span className="font-medium truncate">{t.name}</span>
        <span className="truncate font-mono text-[10.5px] text-muted-foreground">
          {t.fromLayer === "source" ? (t.sourceSystem || "source system") : sources.length ? sources.map(qualified).join(", ") : "(no sources)"}
        </span>
        <ArrowRight className="w-3 h-3 text-muted-foreground" />
        {target ? (
          <button className="truncate text-left font-mono text-[10.5px] text-primary hover:underline" onClick={(e) => { e.stopPropagation(); onSelectTable(target.id); }}>{qualified(target)}</button>
        ) : <span className="font-mono text-[10.5px] text-destructive">no target table</span>}
        <span className="font-mono text-[10px] uppercase text-muted-foreground text-right">{t.loadPattern}</span>
      </div>
      {open && <TransformEditor t={t} entities={entities} onChanged={onChanged} />}
    </div>
  );
}

function TransformEditor({ t, entities, onChanged }: { t: Transformation; entities: Entity[]; onChanged: () => void }) {
  const { toast } = useToast();
  const upd = useUpdateTransformation();
  const del = useDeleteTransformation();
  const [name, setName] = useState(t.name);
  const [logic, setLogic] = useState(t.logic);
  const [sourceSystem, setSourceSystem] = useState(t.sourceSystem ?? "");
  const [maps, setMaps] = useState<ColumnMapping[]>(t.columnMappings);
  useEffect(() => { setName(t.name); setLogic(t.logic); setSourceSystem(t.sourceSystem ?? ""); setMaps(t.columnMappings); }, [t]);

  const save = (data: TransformationUpdate) =>
    upd.mutate({ transformationId: t.id, data }, { onSuccess: onChanged, onError: (e) => toast({ title: "Could not save the transformation", description: apiError(e), variant: "destructive" }) });

  const targets = entities.filter((e) => layerOfEntity(e) === t.toLayer);
  const sourceOptions = entities.filter((e) => layerOfEntity(e) === t.fromLayer);
  const target = entities.find((e) => e.id === t.targetEntityId);
  const unmapped = (target?.attributes ?? []).filter((a) => !maps.some((m) => m.column.toLowerCase() === a.name.toLowerCase()));
  const saveMaps = (next: ColumnMapping[]) => { setMaps(next); save({ columnMappings: next.filter((m) => m.column.trim()) }); };

  const field = "h-6 border rounded-[2px] px-1.5 bg-background text-[11.5px]";
  return (
    <div className="px-3 pb-3 pt-1 bg-card/60 space-y-2 text-[11.5px]" data-testid={`transform-editor-${t.id}`}>
      <div className="grid grid-cols-[90px_1fr] gap-x-2 gap-y-1.5 items-center">
        <span className="eyebrow">Name</span>
        <input className={field} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== t.name && save({ name })} data-testid="input-transform-name" />
        <span className="eyebrow">Target</span>
        <select className={field} value={t.targetEntityId ?? ""} onChange={(e) => save({ targetEntityId: e.target.value ? Number(e.target.value) : null })} data-testid="select-transform-target">
          <option value="">(none)</option>
          {targets.map((e) => <option key={e.id} value={e.id}>{qualified(e)}</option>)}
        </select>
        <span className="eyebrow">{t.fromLayer === "source" ? "Source system" : "Sources"}</span>
        {t.fromLayer === "source" ? (
          <input className={field} value={sourceSystem} placeholder="e.g. CRM customers API" onChange={(e) => setSourceSystem(e.target.value)} onBlur={() => sourceSystem !== (t.sourceSystem ?? "") && save({ sourceSystem: sourceSystem || null })} data-testid="input-transform-source-system" />
        ) : (
          <div className="flex flex-wrap gap-1">
            {t.sourceEntityIds.map((id) => {
              const e = entities.find((x) => x.id === id);
              return (
                <span key={id} className="flex items-center gap-1 h-5 px-1.5 border rounded-[2px] font-mono text-[10.5px] bg-background">
                  {qualified(e)}
                  <button onClick={() => save({ sourceEntityIds: t.sourceEntityIds.filter((x) => x !== id) })} title="Remove source"><X className="w-2.5 h-2.5" /></button>
                </span>
              );
            })}
            <select className={`${field} h-5 text-[10.5px]`} value="" onChange={(e) => e.target.value && save({ sourceEntityIds: [...t.sourceEntityIds, Number(e.target.value)] })} data-testid="select-transform-add-source">
              <option value="">+ add {t.fromLayer} table</option>
              {sourceOptions.filter((e) => !t.sourceEntityIds.includes(e.id)).map((e) => <option key={e.id} value={e.id}>{qualified(e)}</option>)}
            </select>
          </div>
        )}
        <span className="eyebrow">Load pattern</span>
        <div className="flex gap-1">
          {PATTERNS.map((p) => (
            <button key={p} onClick={() => p !== t.loadPattern && save({ loadPattern: p })} className={`font-mono text-[10px] uppercase px-1.5 h-5 rounded-[2px] border ${t.loadPattern === p ? "bg-foreground text-background border-foreground" : "text-muted-foreground hover:text-foreground"}`} data-testid={`button-pattern-${p}`}>{p}</button>
          ))}
        </div>
      </div>
      <label className="block">
        <span className="eyebrow">Logic</span>
        <textarea className="mt-1 w-full border rounded-[2px] p-1.5 bg-background font-mono text-[11px] leading-[1.5]" rows={4} value={logic} placeholder="Filters, joins, dedupe rule, conformance, data quality checks" onChange={(e) => setLogic(e.target.value)} onBlur={() => logic !== t.logic && save({ logic })} data-testid="input-transform-logic" />
      </label>
      <div>
        <div className="flex items-center gap-2">
          <span className="eyebrow">Column mappings</span>
          <span className="font-mono text-[10px] text-muted-foreground">{maps.length}</span>
          {unmapped.length > 0 && <span className="font-mono text-[10px] text-[hsl(var(--amber))]">{unmapped.length} target columns unmapped</span>}
          <button className="ml-auto text-[10.5px] flex items-center gap-0.5 hover:underline" onClick={() => setMaps([...maps, { column: unmapped[0]?.name ?? "", expression: "" }])} data-testid="button-add-mapping"><Plus className="w-3 h-3" />Add mapping</button>
        </div>
        <div className="mt-1 border rounded-[2px] bg-background">
          {maps.length === 0 && <div className="px-2 py-1.5 text-muted-foreground">No column mappings.</div>}
          {maps.map((m, i) => (
            <div key={i} className="grid grid-cols-[minmax(120px,1fr)_14px_minmax(160px,2fr)_16px] gap-1.5 items-center px-1.5 py-0.5 border-b last:border-0">
              <input className="h-5 px-1 font-mono text-[10.5px] bg-transparent border-0 focus:outline-none focus:bg-secondary" value={m.column} placeholder="target column" onChange={(e) => setMaps(maps.map((x, j) => (j === i ? { ...x, column: e.target.value } : x)))} onBlur={() => saveMaps(maps)} />
              <span className="text-muted-foreground text-[10px]">=</span>
              <input className="h-5 px-1 font-mono text-[10.5px] bg-transparent border-0 focus:outline-none focus:bg-secondary" value={m.expression} placeholder="SQL expression" onChange={(e) => setMaps(maps.map((x, j) => (j === i ? { ...x, expression: e.target.value } : x)))} onBlur={() => saveMaps(maps)} />
              <button title="Remove mapping" onClick={() => saveMaps(maps.filter((_, j) => j !== i))}><X className="w-3 h-3 text-muted-foreground hover:text-foreground" /></button>
            </div>
          ))}
        </div>
      </div>
      <div className="flex justify-end">
        <button
          onClick={() => del.mutate({ transformationId: t.id }, { onSuccess: onChanged, onError: (e) => toast({ title: "Could not delete", description: apiError(e), variant: "destructive" }) })}
          className="h-6 px-2 border rounded-[2px] text-[11px] flex items-center gap-1 text-destructive hover:bg-destructive/10"
          data-testid="button-delete-transform"
        ><Trash2 className="w-3 h-3" />Delete transformation</button>
      </div>
    </div>
  );
}
