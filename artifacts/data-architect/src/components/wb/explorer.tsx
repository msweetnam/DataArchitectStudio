import { useState } from "react";
import { ChevronRight, Plus, Trash2, Table2, GitBranch, Search } from "lucide-react";
import type { Entity, Relationship } from "@workspace/api-client-react";
import { useWb } from "./ctx";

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

export function Explorer({ entities, relationships, onAddEntity }: { entities: Entity[]; relationships: Relationship[]; onAddEntity: () => void }) {
  const { selection, select, ops, confirm, focusEntity, findingsByEntity, isPhysical } = useWb();
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [relOpen, setRelOpen] = useState(true);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const byId = new Map(entities.map((e) => [e.id, e]));
  const ql = q.toLowerCase();
  const list = [...entities]
    .sort((a, b) => a.name.localeCompare(b.name))
    .filter((e) => !ql || e.name.toLowerCase().includes(ql) || e.attributes.some((a) => a.name.toLowerCase().includes(ql)));
  const toggle = (id: number) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div className="h-full flex flex-col bg-card/50 text-[12px]">
      <div className="flex items-center justify-between px-2 h-7 border-b">
        <span className="eyebrow">Model explorer</span>
        <button onClick={onAddEntity} className="text-muted-foreground hover:text-primary" title="New entity (N)" data-testid="button-explorer-add-entity"><Plus className="w-3.5 h-3.5" /></button>
      </div>
      <div className="px-2 py-1 border-b flex items-center gap-1">
        <Search className="w-3 h-3 text-muted-foreground" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter" className="flex-1 bg-transparent outline-none text-[12px] h-5" data-testid="input-explorer-filter" />
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin py-1">
        <div className="eyebrow px-2 py-1">{isPhysical ? "Tables" : "Entities"} · {entities.length}</div>
        {list.map((e) => {
          const isOpen = open.has(e.id) || !!ql;
          const sel = selection?.type === "entity" && selection.id === e.id;
          const fc = findingsByEntity.get(e.id)?.length;
          return (
            <div key={e.id}>
              <div
                className={`group flex items-center gap-1 pl-1 pr-1.5 h-[22px] cursor-default ${sel ? "bg-foreground text-background" : "hover:bg-secondary"}`}
                onClick={() => { select({ type: "entity", id: e.id }); focusEntity(e.id); }}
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
        <button onClick={() => setRelOpen(!relOpen)} className="eyebrow px-2 pt-3 pb-1 flex items-center gap-1 w-full"><ChevronRight className={`w-3 h-3 ${relOpen ? "rotate-90" : ""}`} />Relationships · {relationships.length}</button>
        {relOpen &&
          relationships.map((r) => {
            const sel = selection?.type === "relationship" && selection.id === r.id;
            return (
              <div key={r.id} onClick={() => select({ type: "relationship", id: r.id })} className={`flex items-center gap-1.5 pl-3 pr-1.5 h-[20px] cursor-default ${sel ? "bg-foreground text-background" : "hover:bg-secondary"}`} data-testid={`tree-rel-${r.id}`}>
                <GitBranch className="w-3 h-3 opacity-60 shrink-0" />
                <span className="truncate font-mono text-[10.5px]">{byId.get(r.parentEntityId)?.name} <span className="opacity-50">{r.identifying ? "—" : "- -"}</span> {byId.get(r.childEntityId)?.name}</span>
              </div>
            );
          })}
      </div>
    </div>
  );
}
