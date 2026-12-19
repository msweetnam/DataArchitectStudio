import { ExplorerFilter, useExplorerFilter, folders, matchFolder } from "./explorer-filter";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Plus, Trash2, Table2, GitBranch, Layers, Shapes, Copy, FolderMinus, FolderInput, Eye, EyeOff, Link2, ArrowLeftToLine, CornerLeftUp } from "lucide-react";
import type { Entity, Relationship } from "@workspace/api-client-react";
import { useWb } from "./ctx";
import type { DropKey } from "./ctx";
import { submodelTree, LAYER_DOT, MoveTargets, ViewTargets, viewDescendants } from "./selection";
import { ManualRowBadge, onlyReplaced } from "./manual-marks";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

function Rename({ value, onCommit, onDone, testId }: { value: string; onCommit: (v: string) => void; onDone: () => void; testId: string }) {
  const [v, setV] = useState(value);
  return (
    <input
      autoFocus
      data-testid={testId}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={() => { if (v.trim() && v !== value) onCommit(v.trim()); onDone(); }}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") { setV(value); onDone(); } e.stopPropagation(); }}
      className="flex-1 min-w-0 bg-card border border-primary h-[18px] px-1 text-[12px] outline-none rounded-[2px]"
    />
  );
}

const DRAG_TYPE = "application/x-da-entities";

export function Explorer({ entities, relationships, onNewSubmodel }: { entities: Entity[]; relationships: Relationship[]; onNewSubmodel: (parentId: number | null) => void }) {
  const { selection, select, ops, confirm, focusEntity, findingsByEntity, isPhysical, domains, submodels, activeSubmodel, setActiveSubmodel, openDomain, selectedIds, selectedTables, selectNodes, dropOnSubmodel, dropHover, copyToDiagram, manual, views, activeView, setActiveView, modelLabel, addToView, newView, expandView, medallion } = useWb();
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const [viewCollapsed, setViewCollapsed] = useState<Set<number>>(new Set());
  const [tablesOpen, setTablesOpen] = useState(true);
  const [viewOpen, setViewOpen] = useState(true);
  const [viewMenu, setViewMenu] = useState<{ x: number; y: number; id: number } | null>(null);
  const [dragOver, setDragOver] = useState<DropKey | null>(null);
  const viewTree = submodelTree(views);
  const viewById = new Map(views.map((x) => [x.id, x]));
  const hiddenByViewCollapse = (v: { parentId?: number | null }) => {
    let p = v.parentId;
    let guard = 0;
    while (p != null && guard++ < 50) { if (viewCollapsed.has(p)) return true; p = viewById.get(p)?.parentId; }
    return false;
  };
  /** The tables a "new view" starts with: the canvas selection, else the selected table. */
  const pickedIds = () => (selectedIds.length ? selectedIds : selection?.type === "entity" ? [selection.id] : []);
  // Views are drop targets too: tables dropped on a view are added to it (and stay wherever else they are).
  const viewDropProps = (id: number) => ({
    "data-drop-view": String(id),
    onDragOver: (ev: React.DragEvent) => { if (ev.dataTransfer.types.includes(DRAG_TYPE)) { ev.preventDefault(); ev.dataTransfer.dropEffect = "copy"; setDragOver(`v${id}`); } },
    onDragLeave: () => setDragOver(null),
    onDrop: (ev: React.DragEvent) => {
      const raw = ev.dataTransfer.getData(DRAG_TYPE);
      setDragOver(null);
      if (!raw) return;
      ev.preventDefault();
      addToView(id, JSON.parse(raw) as number[]);
    },
  });
  const tree = submodelTree(submodels);
  const subById = new Map(submodels.map((x) => [x.id, x]));
  const hiddenByCollapse = (s: { parentId?: number | null }) => {
    let p = s.parentId;
    let guard = 0;
    while (p != null && guard++ < 50) { if (collapsed.has(p)) return true; p = subById.get(p)?.parentId; }
    return false;
  };
  // Explorer rows are drop targets for tables dragged from the list (HTML drag) or from the canvas (data-drop-submodel).
  const dropProps = (id: number | null) => ({
    "data-drop-submodel": id == null ? "main" : String(id),
    onDragOver: (ev: React.DragEvent) => { if (ev.dataTransfer.types.includes(DRAG_TYPE)) { ev.preventDefault(); ev.dataTransfer.dropEffect = "move"; setDragOver(id ?? "main"); } },
    onDragLeave: () => setDragOver(null),
    onDrop: (ev: React.DragEvent) => {
      const raw = ev.dataTransfer.getData(DRAG_TYPE);
      setDragOver(null);
      if (!raw) return;
      ev.preventDefault();
      dropOnSubmodel(id, JSON.parse(raw) as number[]);
    },
  });
  const dropRing = (k: DropKey) => (dragOver === k || dropHover === k ? "outline outline-2 -outline-offset-2 outline-primary bg-primary/10" : "");
  const multi = new Set(selectedIds.length > 1 ? selectedIds : []);
  const picked = useMemo(() => new Set(selectedTables), [selectedTables]);
  /** The tables a row action applies to: the whole selection when the row is part of it, else just that row. */
  const targetsFor = (id: number) => (multi.has(id) ? [...multi] : [id]);
  const [subOpen, setSubOpen] = useState(true);
  const [domOpen, setDomOpen] = useState(true);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [relOpen, setRelOpen] = useState(true);
  const [renaming, setRenaming] = useState<string | null>(null);
  const subs = useExplorerFilter(), view = useExplorerFilter(), tables = useExplorerFilter(), rel = useExplorerFilter(), dom = useExplorerFilter();
  const filters = [subs, view, tables, rel, dom];
  const tableLabel = isPhysical ? "tables" : "entities";
  const [menu, setMenu] = useState<{ x: number; y: number; ids: number[] } | null>(null);
  const byId = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  // typing stays responsive on large models: the list filters on a deferred copy of the text
  const ql = tables.query;
  // searchable text per table, worked out once per model change (not per keystroke)
  const sorted = useMemo(
    () => [...entities].sort((a, b) => a.name.localeCompare(b.name)).map((e) => ({ e, hay: `${e.name}\u0000${e.schemaName ?? ""}\u0000${e.attributes.map((a) => a.name).join("\u0000")}`.toLowerCase() })),
    [entities],
  );
  const scope = activeSubmodel ?? activeView;
  const scoped = useMemo(() => {
    if (!scope) return sorted;
    const ids = new Set(scope.members.map(m => m.entityId));
    return sorted.filter(({e}) => ids.has(e.id));
  }, [sorted, scope]);
  const list = useMemo(() => scoped.filter(({e,hay}) => {
    if (ql && !hay.includes(ql)) return false;
    switch (tables.kind) {
      case '': return true;
      case 'picked': return picked.has(e.id);
      case 'findings': return !!findingsByEntity.get(e.id)?.length;
      case 'manual': { const mark = manual.byEntity.get(e.id); return !!mark && !onlyReplaced(mark); }
      case 'noPK': return !e.attributes.some(a => a.isPrimaryKey);
      default: return e.role === tables.kind;
    }
  }).map(x=>x.e), [scoped,ql,tables.kind,picked,findingsByEntity,manual]);
  const matchingSubs = subs.active ? tree.filter(({sub}) => matchFolder(sub,subs,byId,picked)) : tree;
  const matchingViews = view.active ? viewTree.filter(({sub}) => matchFolder(sub,view,byId,picked)) : viewTree;
  const matchingRels = useMemo(() => relationships.filter(r => {
    if (rel.kind === 'identifying' && !r.identifying || rel.kind === 'other' && r.identifying) return false;
    if (rel.kind === 'picked' && !picked.has(r.parentEntityId) && !picked.has(r.childEntityId)) return false;
    if (rel.kind.startsWith('card:') && rel.kind !== `card:${r.cardinality}`) return false;
    return !rel.query || [r.name,byId.get(r.parentEntityId)?.name,byId.get(r.childEntityId)?.name].some(name=>name?.toLowerCase().includes(rel.query));
  }),[relationships,rel.query,rel.kind,picked,byId]);
  const matchingDomains = domains.filter(d => {
    if (dom.kind==='used' && !d.usageCount || dom.kind==='unused' && d.usageCount) return false;
    if (dom.kind==='nullable' && !d.nullable || dom.kind==='required' && d.nullable) return false;
    return !dom.query || [d.name,d.definition,d.dataType].some(value=>value?.toLowerCase().includes(dom.query));
  });
  // only the rows near the visible part of the list are rendered; more are added as the user scrolls
  const PAGE = 150;
  const [shown, setShown] = useState(PAGE);
  const [relShown, setRelShown] = useState(PAGE);
  useEffect(() => setShown(PAGE), [ql, tables.kind, activeSubmodel?.id, activeView?.id]);
  useEffect(() => setRelShown(PAGE), [rel.query,rel.kind]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const moreTables = useRef<HTMLButtonElement>(null);
  const moreRelationships = useRef<HTMLButtonElement>(null);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const viewport = el.getBoundingClientRect();
    const near = (button: HTMLButtonElement | null) => {
      if (!button) return false;
      const { top } = button.getBoundingClientRect();
      return top >= viewport.top && top < viewport.bottom + 200;
    };
    if (near(moreTables.current)) setShown(n => n + PAGE);
    if (near(moreRelationships.current)) setRelShown(n => n + PAGE);
  };
  const toggle = (id: number) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div className="h-full flex flex-col bg-card/50 text-[12px]">
      <div className="flex items-center gap-1 border-b px-2 py-1 text-[11px]">
        <select className="min-w-0 flex-1 bg-transparent h-5" aria-label="Jump to explorer section" value="" onChange={e=>{
          const id=e.target.value;
          if (!id) return;
          ({submodels:setSubOpen, views:setViewOpen, tables:setTablesOpen, relationships:setRelOpen, domains:setDomOpen} as Record<string,(v:boolean)=>void>)[id]?.(true);
          requestAnimationFrame(()=>{
            const field=scrollRef.current?.querySelector<HTMLInputElement>(`[data-testid="${id==='tables'?'input-explorer-filter':`search-${id}`}"]`);
            field?.scrollIntoView({block:'center'}); field?.focus();
          });
        }}>
          <option value="" disabled>Jump to search…</option>
          <option value="submodels">Submodels</option><option value="views">Views</option><option value="tables">{isPhysical?'Tables':'Entities'}</option><option value="relationships">Relationships</option><option value="domains">Domains</option>
        </select>
        {filters.some(f=>f.active) && <button className="text-primary hover:underline" onClick={()=>filters.forEach(f=>f.clear())}>Clear all</button>}
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin py-1" ref={scrollRef} onScroll={onScroll} data-testid="explorer-scroll">
        <div
          {...dropProps(null)}
          onClick={() => setActiveSubmodel(null)}
          className={`flex items-center gap-1.5 pl-2 pr-1.5 h-[22px] cursor-default font-semibold ${!activeSubmodel && !activeView ? "bg-foreground text-background" : "hover:bg-secondary"} ${dropRing("main")}`}
          title="The main diagram always holds every table. Drop tables here to take them out of the open submodel."
          data-testid="tree-submodel-main"
        >
          <Layers className="w-3.5 h-3.5 opacity-70 shrink-0" /><span className="truncate flex-1">Main diagram</span><span className="font-mono text-[9.5px] opacity-70 font-normal">{entities.length}</span>
        </div>
        <div className="flex items-center pr-1.5 pl-2">
          <button onClick={() => setSubOpen(!subOpen)} className="eyebrow pl-2 py-1 flex items-center gap-1 flex-1"><ChevronRight className={`w-3 h-3 ${subOpen ? "rotate-90" : ""}`} />Submodels · {subs.count(matchingSubs.length,submodels.length)}</button>
          <button onClick={() => onNewSubmodel(null)} className="text-muted-foreground hover:text-primary" title="New submodel under the main diagram (selected tables go into it)" data-testid="button-new-submodel"><Plus className="w-3 h-3" /></button>
        </div>
        {subOpen && <ExplorerFilter id="submodels" label="submodels" hint="Submodel or member" filter={subs} options={{...folders,layer:'Medallion layers'}} count={matchingSubs.length}/>}
        {subOpen && matchingSubs.filter(({ sub }) => subs.active || !hiddenByCollapse(sub)).map(({ sub: s, depth }) => {
          const act = activeSubmodel?.id === s.id;
          const kids = submodels.filter((x) => x.parentId === s.id).length;
          return (
            <div key={s.id} {...dropProps(s.id)} onClick={() => setActiveSubmodel(s.id)} onDoubleClick={() => setRenaming(`s${s.id}`)}
              style={{ paddingLeft: 12 + (subs.active ? 0 : depth * 12) }}
              className={`group flex items-center gap-1 pr-1.5 h-[20px] cursor-default ${act ? "bg-foreground text-background" : "hover:bg-secondary"} ${dropRing(s.id)}`}
              title={s.layer ? `${s.name} layer: only ${s.layer} tables (and submodels nested under it)` : undefined}
              data-testid={`tree-submodel-${s.id}`}>
              <button onClick={(ev) => { ev.stopPropagation(); setCollapsed((c) => { const n = new Set(c); if (n.has(s.id)) n.delete(s.id); else n.add(s.id); return n; }); }} className={`w-3 grid place-items-center ${kids && !subs.active ? "" : "invisible"}`} data-testid={`button-toggle-submodel-${s.id}`}>
                <ChevronRight className={`w-3 h-3 ${collapsed.has(s.id) ? "" : "rotate-90"}`} />
              </button>
              {s.layer ? <span className={`w-2 h-2 rounded-full shrink-0 ${LAYER_DOT[s.layer]}`} /> : <Layers className="w-3 h-3 opacity-60 shrink-0" />}
              {renaming === `s${s.id}` ? (
                <Rename value={s.name} testId={`input-rename-submodel-${s.id}`} onCommit={(v) => ops.updateSubmodel(s.id, { name: v })} onDone={() => setRenaming(null)} />
              ) : <span className="truncate flex-1 ml-0.5">{s.name}</span>}
              <span className="font-mono text-[9.5px] opacity-70 group-hover:hidden">{s.members.length}</span>
              <button className="hidden group-hover:block hover:text-primary" title={`New submodel inside ${s.name} (selected tables go into it)`} onClick={(ev) => { ev.stopPropagation(); setCollapsed((c) => { const n = new Set(c); n.delete(s.id); return n; }); onNewSubmodel(s.id); }} data-testid={`button-add-child-submodel-${s.id}`}><Plus className="w-3 h-3" /></button>
              <button className="hidden group-hover:block hover:text-destructive" title="Delete submodel (tables stay in the model; nested submodels move up)" onClick={(ev) => { ev.stopPropagation(); confirm(`Delete submodel ${s.name}? Its tables stay in the model${kids ? ` and its ${kids} nested submodel${kids === 1 ? "" : "s"} move up a level` : ""}.`, () => ops.deleteSubmodel(s.id, () => act && setActiveSubmodel(null))); }} data-testid={`button-delete-submodel-${s.id}`}><Trash2 className="w-3 h-3" /></button>
            </div>
          );
        })}
        {subOpen && !subs.active && !submodels.length && <div className="pl-4 pr-2 text-[11px] text-muted-foreground">Group tables into subject areas. Select tables, then press +.</div>}
        <div className="flex items-center pr-1.5 pl-2 pt-1">
          <button onClick={() => setViewOpen(!viewOpen)} className="eyebrow pl-2 py-1 flex items-center gap-1 flex-1" data-testid="button-toggle-views"><ChevronRight className={`w-3 h-3 ${viewOpen ? "rotate-90" : ""}`} />Views · {view.count(matchingViews.length,views.length)}</button>
          <button onClick={() => newView(null, pickedIds())} className="text-muted-foreground hover:text-primary" title={`New view of the ${modelLabel} (selected ${isPhysical ? "tables" : "entities"} go into it)`} data-testid="button-new-view"><Plus className="w-3 h-3" /></button>
        </div>
        {viewOpen && <div className="pl-4 pr-2 pb-0.5 text-[10.5px] text-muted-foreground truncate" title="A view only holds tables of this one model. Each model has its own views." data-testid="text-views-model">{modelLabel} only</div>}
        {viewOpen && <ExplorerFilter id="views" label="views" hint="View or member" filter={view} options={folders} count={matchingViews.length}/>}
        {viewOpen && matchingViews.filter(({ sub }) => view.active || !hiddenByViewCollapse(sub)).map(({ sub: v, depth }) => {
          const act = activeView?.id === v.id;
          const kids = views.filter((x) => x.parentId === v.id).length;
          return (
            <div key={v.id} {...viewDropProps(v.id)} onClick={() => setActiveView(v.id)} onDoubleClick={() => setRenaming(`v${v.id}`)}
              onContextMenu={(ev) => { ev.preventDefault(); setViewMenu({ x: ev.clientX, y: ev.clientY, id: v.id }); }}
              style={{ paddingLeft: 12 + (view.active ? 0 : depth * 12) }}
              className={`group flex items-center gap-1 pr-1.5 h-[20px] cursor-default ${act ? "bg-[hsl(var(--teal))] text-white" : "hover:bg-secondary"} ${dropRing(`v${v.id}`)}`}
              title={`${v.name}: view of the ${modelLabel}. Drop ${isPhysical ? "tables" : "entities"} here to add them; they stay in other views too. Right-click for more.`}
              data-testid={`tree-view-${v.id}`}>
              <button onClick={(ev) => { ev.stopPropagation(); setViewCollapsed((c) => { const n = new Set(c); if (n.has(v.id)) n.delete(v.id); else n.add(v.id); return n; }); }} className={`w-3 grid place-items-center ${kids && !view.active ? "" : "invisible"}`} data-testid={`button-toggle-view-${v.id}`}>
                <ChevronRight className={`w-3 h-3 ${viewCollapsed.has(v.id) ? "" : "rotate-90"}`} />
              </button>
              <Eye className="w-3 h-3 opacity-60 shrink-0" />
              {renaming === `v${v.id}` ? (
                <Rename value={v.name} testId={`input-rename-view-${v.id}`} onCommit={(val) => ops.updateView(v.id, { name: val })} onDone={() => setRenaming(null)} />
              ) : <span className="truncate flex-1 ml-0.5">{v.name}</span>}
              <span className="font-mono text-[9.5px] opacity-70 group-hover:hidden">{v.members.length}</span>
              <button className="hidden group-hover:block hover:text-primary" title={`New view inside ${v.name} (selected tables go into it)`} onClick={(ev) => { ev.stopPropagation(); setViewCollapsed((c) => { const n = new Set(c); n.delete(v.id); return n; }); newView(v.id, pickedIds()); }} data-testid={`button-add-child-view-${v.id}`}><Plus className="w-3 h-3" /></button>
              <button className="hidden group-hover:block hover:text-destructive" title="Delete view (tables stay in the model; nested views move up)" onClick={(ev) => { ev.stopPropagation(); confirm(`Delete view ${v.name}? Its tables stay in the model${kids ? ` and its ${kids} nested view${kids === 1 ? "" : "s"} move up a level` : ""}.`, () => ops.deleteView(v.id, () => act && setActiveView(null))); }} data-testid={`button-delete-view-${v.id}`}><Trash2 className="w-3 h-3" /></button>
            </div>
          );
        })}
        {viewOpen && !view.active && !views.length && <div className="pl-4 pr-2 text-[11px] text-muted-foreground">Any {isPhysical ? "tables" : "entities"} of this model, e.g. a business process. A {isPhysical ? "table" : "entity"} can be in many views. Select some, then press +.</div>}
        {viewMenu && (() => {
          const v = viewById.get(viewMenu.id);
          if (!v) return null;
          const banned = new Set([v.id, ...viewDescendants(views, v.id)]);
          return (
            <DropdownMenu open onOpenChange={(o) => !o && setViewMenu(null)}>
              <DropdownMenuTrigger asChild><span style={{ position: "fixed", left: viewMenu.x, top: viewMenu.y, width: 1, height: 1 }} /></DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-[220px]" data-testid="menu-view">
                <div className="px-2 py-1 text-[10.5px] font-mono text-muted-foreground truncate">{v.name} · {modelLabel}</div>
                <DropdownMenuItem className="text-[12px]" onSelect={() => setRenaming(`v${v.id}`)} data-testid="menu-view-rename">Rename</DropdownMenuItem>
                <DropdownMenuItem className="text-[12px]" disabled={!v.members.length} onSelect={() => expandView(v.id, "related")} data-testid="menu-view-related"><Link2 className="w-3.5 h-3.5 mr-1.5" />Add related {isPhysical ? "tables" : "entities"}</DropdownMenuItem>
                {medallion && <DropdownMenuItem className="text-[12px]" disabled={!v.members.length} onSelect={() => expandView(v.id, "feeders")} data-testid="menu-view-feeders"><ArrowLeftToLine className="w-3.5 h-3.5 mr-1.5" />Add feeder tables (bronze/silver)</DropdownMenuItem>}
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger className="text-[12px]" data-testid="menu-view-move"><CornerLeftUp className="w-3.5 h-3.5 mr-1.5" />Move under</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="min-w-[200px] max-h-[320px] overflow-y-auto">
                    <DropdownMenuItem className="text-[12px]" disabled={v.parentId == null} onSelect={() => ops.updateView(v.id, { parentId: null })} data-testid="move-view-top">Top level</DropdownMenuItem>
                    {viewTree.filter(({ sub }) => !banned.has(sub.id)).map(({ sub, depth }) => (
                      <DropdownMenuItem key={sub.id} className="text-[12px]" disabled={sub.id === v.parentId} style={{ paddingLeft: 8 + depth * 12 }} onSelect={() => ops.updateView(v.id, { parentId: sub.id })} data-testid={`move-view-under-${sub.id}`}>
                        <Eye className="w-3 h-3 mr-1.5 opacity-60" />{sub.name}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="text-[12px] text-destructive" onSelect={() => confirm(`Delete view ${v.name}? Its tables stay in the model.`, () => ops.deleteView(v.id, () => activeView?.id === v.id && setActiveView(null)))} data-testid="menu-view-delete"><Trash2 className="w-3.5 h-3.5 mr-1.5" />Delete view</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          );
        })()}
        <button onClick={() => setTablesOpen(v => !v)} aria-expanded={tablesOpen} data-testid="button-toggle-tables"
          className="eyebrow px-2 pt-3 pb-1 flex items-center gap-1 w-full text-left hover:text-primary">
          <ChevronRight className={`w-3 h-3 shrink-0 ${tablesOpen ? "rotate-90" : ""}`} />
          <span className="truncate">{isPhysical ? "Tables" : "Entities"} · {tables.count(list.length,scoped.length)}{(activeSubmodel ?? activeView) && <span className="normal-case tracking-normal"> in {(activeSubmodel ?? activeView)!.name}</span>}</span>
        </button>
        {tablesOpen && <ExplorerFilter id="tables" label={tableLabel} hint={isPhysical?'Table, schema or column':'Entity or attribute'} filter={tables} count={list.length}
          options={{picked:'Selected',findings:'With findings',manual:'Manual changes',noPK:'No primary key',fact:'Facts',dimension:'Dimensions',bridge:'Bridges',reference:'Reference',staging:'Staging',associative:'Associative',entity:'Entity role'}}/>}
        {tablesOpen && list.slice(0, shown).map((e) => {
          const isOpen = open.has(e.id) || (!!ql && list.length <= 60);
          const sel = picked.has(e.id);
          const fc = findingsByEntity.get(e.id)?.length;
          const mm = manual.byEntity.get(e.id);
          return (
            <div key={e.id}>
              <div
                className={`group flex items-center gap-1 pl-1 pr-1.5 h-[22px] cursor-default ${sel ? "bg-foreground text-background" : "hover:bg-secondary"}`}
                draggable={renaming !== `e${e.id}`}
                onDragStart={(ev) => {
                  const ids = targetsFor(e.id);
                  ev.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
                  ev.dataTransfer.effectAllowed = "copyMove";
                  const ghost = document.createElement("div");
                  ghost.textContent = ids.length > 1 ? `${ids.length} ${isPhysical ? "tables" : "entities"}` : e.name;
                  ghost.style.cssText = "position:fixed;top:-100px;padding:2px 8px;background:#121a2b;color:#fff;font:12px sans-serif;border-radius:2px";
                  document.body.appendChild(ghost);
                  ev.dataTransfer.setDragImage(ghost, 0, 0);
                  setTimeout(() => ghost.remove(), 0);
                }}
                onContextMenu={(ev) => { ev.preventDefault(); setMenu({ x: ev.clientX, y: ev.clientY, ids: targetsFor(e.id) }); }}
                onClick={(ev) => {
                  if (ev.metaKey || ev.ctrlKey || ev.shiftKey) {
                    const cur = new Set(selectedIds.length ? selectedIds : selection?.type === "entity" ? [selection.id] : []);
                    if (cur.has(e.id)) cur.delete(e.id); else cur.add(e.id);
                    selectNodes([...cur]);
                    return;
                  }
                  select({ type: "entity", id: e.id }); focusEntity(e.id);
                }}
                onDoubleClick={() => setRenaming(`e${e.id}`)}
                data-testid={`tree-entity-${e.id}`}
              >
                <button onClick={(ev) => { ev.stopPropagation(); toggle(e.id); }} className="w-4 grid place-items-center"><ChevronRight className={`w-3 h-3 transition-transform ${isOpen ? "rotate-90" : ""}`} /></button>
                <Table2 className="w-3 h-3 opacity-60 shrink-0" />
                {renaming === `e${e.id}` ? (
                  <Rename value={e.name} testId={`input-rename-entity-${e.id}`} onCommit={(v) => ops.updateEntity(e.id, { name: v })} onDone={() => setRenaming(null)} />
                ) : (
                  <span className="truncate flex-1">{e.name}</span>
                )}
                {mm && !onlyReplaced(mm) && <ManualRowBadge mark={mm} entityId={e.id} selected={sel} />}
                {!!fc && <span className={`font-mono text-[9.5px] ${sel ? "" : "text-primary"}`}>{fc}</span>}
                <button className="opacity-0 group-hover:opacity-100 hover:text-primary" title="Add attribute" onClick={(ev) => { ev.stopPropagation(); setOpen((s) => new Set(s).add(e.id)); ops.createAttribute(e.id, { name: `new_column_${e.attributes.length + 1}`, dataType: isPhysical ? "varchar(100)" : "String(100)", nullable: true, ordinal: e.attributes.length + 1 }, (id) => { select({ type: "attribute", id, entityId: e.id }); setRenaming(`a${id}`); }); }} data-testid={`button-tree-add-attr-${e.id}`}><Plus className="w-3 h-3" /></button>
                <button className="opacity-0 group-hover:opacity-100 hover:text-destructive" title="Delete" onClick={(ev) => { ev.stopPropagation(); confirm(`Delete ${e.name} and its relationships?`, () => ops.deleteEntity(e.id, () => select(null))); }} data-testid={`button-tree-delete-entity-${e.id}`}><Trash2 className="w-3 h-3" /></button>
              </div>
              {isOpen &&
                [...e.attributes].sort((a, b) => Number(b.isPrimaryKey) - Number(a.isPrimaryKey) || a.ordinal - b.ordinal).map((a) => {
                  const asel = selection?.type === "attribute" && selection.id === a.id;
                  return (
                    <div
                      key={a.id}
                      className={`group flex items-center gap-1 pl-8 pr-1.5 h-[20px] cursor-default ${asel ? "bg-primary/15" : "hover:bg-secondary"} ${ql && a.name.toLowerCase().includes(ql) ? "text-primary" : ""}`}
                      onClick={() => select({ type: "attribute", id: a.id, entityId: e.id })}
                      onDoubleClick={() => setRenaming(`a${a.id}`)}
                      data-testid={`tree-attr-${a.id}`}
                    >
                      <span className="font-mono text-[8.5px] w-4 text-primary">{a.isPrimaryKey ? "PK" : a.isForeignKey ? <span className="text-[hsl(var(--teal))]">FK</span> : ""}</span>
                      {renaming === `a${a.id}` ? (
                        <Rename value={a.name} testId={`input-rename-attr-${a.id}`} onCommit={(v) => ops.updateAttribute(a.id, { name: v })} onDone={() => setRenaming(null)} />
                      ) : (
                        <span className="truncate flex-1">{a.name}</span>
                      )}
                      <span className="font-mono text-[9.5px] text-muted-foreground truncate max-w-[70px] group-hover:hidden">{a.dataType}</span>
                      <button className="hidden group-hover:block hover:text-destructive" onClick={(ev) => { ev.stopPropagation(); confirm(`Delete attribute ${e.name}.${a.name}?`, () => ops.deleteAttribute(a.id, () => select({ type: "entity", id: e.id }))); }} data-testid={`button-tree-delete-attr-${a.id}`}><Trash2 className="w-3 h-3" /></button>
                    </div>
                  );
                })}
            </div>
          );
        })}
        {tablesOpen && shown < list.length && (
          <button className="pl-6 h-[22px] text-[11px] text-muted-foreground hover:text-primary" onClick={() => setShown((n) => n + PAGE * 4)} ref={moreTables} data-testid="button-explorer-more">
            {list.length - shown} more… (scroll or click)
          </button>
        )}
        <button onClick={() => setRelOpen(!relOpen)} className="eyebrow px-2 pt-3 pb-1 flex items-center gap-1 w-full"><ChevronRight className={`w-3 h-3 ${relOpen ? "rotate-90" : ""}`} />Relationships · {rel.count(matchingRels.length,relationships.length)}</button>
        {relOpen && <ExplorerFilter id="relationships" label="relationships" hint="Name or endpoint" filter={rel} count={matchingRels.length}
          options={{picked:'Touches selection',identifying:'Identifying',other:'Non-identifying','card:zero-or-more':'Zero or more','card:one-or-more':'One or more','card:zero-or-one':'Zero or one','card:exactly-one':'Exactly one'}}/>}
        {relOpen &&
          matchingRels.slice(0, relShown).map((r) => {
            const sel = selection?.type === "relationship" && selection.id === r.id;
            return (
              <div key={r.id} onClick={() => select({ type: "relationship", id: r.id })} className={`flex items-center gap-1.5 pl-3 pr-1.5 h-[20px] cursor-default ${sel ? "bg-foreground text-background" : "hover:bg-secondary"}`} data-testid={`tree-rel-${r.id}`}>
                <GitBranch className="w-3 h-3 opacity-60 shrink-0" />
                <span className="truncate font-mono text-[10.5px]">{byId.get(r.parentEntityId)?.name} <span className="opacity-50">{r.identifying ? "—" : "- -"}</span> {byId.get(r.childEntityId)?.name}</span>
              </div>
            );
          })}
        {relOpen && relShown < matchingRels.length && (
          <button className="pl-3 h-[20px] text-[11px] text-muted-foreground hover:text-primary" onClick={() => setRelShown((n) => n + PAGE * 4)} ref={moreRelationships} data-testid="button-explorer-more-rels">
            {matchingRels.length - relShown} more relationships…
          </button>
        )}
        <div className="flex items-center pr-1.5 pt-2">
          <button onClick={() => setDomOpen(!domOpen)} className="eyebrow px-2 py-1 flex items-center gap-1 flex-1"><ChevronRight className={`w-3 h-3 ${domOpen ? "rotate-90" : ""}`} />Domains · {dom.count(matchingDomains.length,domains.length)}</button>
          <button onClick={() => openDomain("new")} className="text-muted-foreground hover:text-primary" title="New domain" data-testid="button-new-domain"><Plus className="w-3 h-3" /></button>
        </div>
        {domOpen && <ExplorerFilter id="domains" label="domains" hint="Domain or data type" filter={dom} count={matchingDomains.length} options={{used:'In use',unused:'Unused',nullable:'Nullable',required:'Required'}}/>}
        {domOpen && matchingDomains.map((d) => (
          <div key={d.id} onClick={() => openDomain(d.id)} className="flex items-center gap-1.5 pl-3 pr-1.5 h-[20px] cursor-default hover:bg-secondary" data-testid={`tree-domain-${d.id}`} title={d.definition || undefined}>
            <Shapes className="w-3 h-3 opacity-60 shrink-0" />
            <span className="truncate flex-1">{d.name}</span>
            <span className="font-mono text-[9.5px] text-muted-foreground truncate max-w-[70px]">{d.dataType}</span>
            <span className="font-mono text-[9.5px] text-muted-foreground w-4 text-right" title="Bound attributes">{d.usageCount}</span>
          </div>
        ))}
        {menu && (
          <DropdownMenu open onOpenChange={(o) => !o && setMenu(null)}>
            <DropdownMenuTrigger asChild><span style={{ position: "fixed", left: menu.x, top: menu.y, width: 1, height: 1 }} /></DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[200px]" data-testid="menu-entity">
              <div className="px-2 py-1 text-[10.5px] font-mono text-muted-foreground">{menu.ids.length > 1 ? `${menu.ids.length} ${isPhysical ? "tables" : "entities"}` : entities.find((x) => x.id === menu.ids[0])?.name}</div>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="text-[12px]" data-testid="menu-move"><FolderInput className="w-3.5 h-3.5 mr-1.5" />Move to submodel</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[220px] max-h-[320px] overflow-y-auto"><MoveTargets ids={menu.ids} onPick={() => setMenu(null)} /></DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="text-[12px]" data-testid="menu-add-to-view"><Eye className="w-3.5 h-3.5 mr-1.5" />Add to view</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[220px] max-h-[320px] overflow-y-auto"><ViewTargets ids={menu.ids} onPick={() => setMenu(null)} /></DropdownMenuSubContent>
              </DropdownMenuSub>
              {activeView && (
                <DropdownMenuItem className="text-[12px]" onSelect={() => ops.updateView(activeView.id, { removeEntityIds: menu.ids })} data-testid="menu-remove-from-view">
                  <EyeOff className="w-3.5 h-3.5 mr-1.5" />Remove from view {activeView.name}
                </DropdownMenuItem>
              )}
              {activeView && (
                <DropdownMenuItem className="text-[12px]" onSelect={() => expandView(activeView.id, "related", menu.ids)} data-testid="menu-view-add-related"><Link2 className="w-3.5 h-3.5 mr-1.5" />Add related to view</DropdownMenuItem>
              )}
              {activeView && medallion && (
                <DropdownMenuItem className="text-[12px]" onSelect={() => expandView(activeView.id, "feeders", menu.ids)} data-testid="menu-view-add-feeders"><ArrowLeftToLine className="w-3.5 h-3.5 mr-1.5" />Add feeder tables to view</DropdownMenuItem>
              )}
              {activeSubmodel && (
                <DropdownMenuItem className="text-[12px]" onSelect={() => dropOnSubmodel(activeSubmodel.parentId ?? null, menu.ids)} data-testid="menu-remove-from-submodel">
                  <FolderMinus className="w-3.5 h-3.5 mr-1.5" />Remove from {activeSubmodel.name}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem className="text-[12px]" onSelect={() => copyToDiagram(menu.ids)} data-testid="menu-copy"><Copy className="w-3.5 h-3.5 mr-1.5" />Copy to another diagram…</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-[12px] text-destructive" data-testid="menu-delete" onSelect={() => {
                const ids = menu.ids;
                const label = ids.length > 1 ? `${ids.length} ${isPhysical ? "tables" : "entities"}` : entities.find((x) => x.id === ids[0])?.name ?? "";
                confirm(`Delete ${label} from the whole model, with their relationships?`, () => { ids.forEach((id) => ops.deleteEntity(id)); select(null); });
              }}><Trash2 className="w-3.5 h-3.5 mr-1.5" />Delete from model</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {domOpen && !dom.active && !domains.length && <div className="pl-3 pr-2 text-[11px] text-muted-foreground">Reusable column definitions shared across the model.</div>}
      </div>
    </div>
  );
}
