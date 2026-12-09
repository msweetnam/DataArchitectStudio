import { useState } from "react";
import { Plus, X } from "lucide-react";
import type { Entity, Constraint, ConstraintKind } from "@workspace/api-client-react";
import { useWb } from "./ctx";

export const KIND_LABEL: Record<ConstraintKind, string> = { ak: "AK", ie: "IE", check: "CK" };
const KIND_TITLE: Record<ConstraintKind, string> = {
  ak: "Alternate key (unique)",
  ie: "Inversion entry (non-unique index)",
  check: "Check constraint",
};

/** Per-attribute key markers in ER/Studio style: AK1, IE2 ... numbered by order within the entity. */
export function keyMarkers(e: Entity): Map<number, string[]> {
  const m = new Map<number, string[]>();
  const n = { ak: 0, ie: 0 };
  for (const c of e.constraints) {
    if (c.kind === "check") continue;
    const label = `${KIND_LABEL[c.kind]}${++n[c.kind]}`;
    for (const id of c.attributeIds) m.set(id, [...(m.get(id) ?? []), label]);
  }
  return m;
}

function ColumnPicker({ e, value, onChange, testId }: { e: Entity; value: number[]; onChange: (ids: number[]) => void; testId: string }) {
  const attrs = [...e.attributes].sort((a, b) => a.ordinal - b.ordinal);
  const toggle = (id: number) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  return (
    <div className="flex flex-wrap gap-0.5" data-testid={testId}>
      {attrs.map((a) => {
        const i = value.indexOf(a.id);
        return (
          <button
            key={a.id}
            type="button"
            onClick={() => toggle(a.id)}
            data-testid={`${testId}-${a.id}`}
            title={i >= 0 ? `Position ${i + 1} in the key; click to remove` : "Click to add to the key"}
            className={`h-[18px] px-1 rounded-[2px] font-mono text-[10px] border ${i >= 0 ? "bg-foreground text-background border-foreground" : "bg-card text-muted-foreground hover:text-foreground"}`}
          >
            {i >= 0 && <span className="opacity-60 mr-0.5">{i + 1}</span>}
            {a.name}
          </button>
        );
      })}
    </div>
  );
}

function ConstraintRow({ e, c, index }: { e: Entity; c: Constraint; index: number }) {
  const { ops } = useWb();
  const [name, setName] = useState(c.name);
  const [expr, setExpr] = useState(c.expression ?? "");
  const [editCols, setEditCols] = useState(false);
  const attrName = (id: number) => e.attributes.find((a) => a.id === id)?.name ?? `#${id}`;
  return (
    <div className="px-1.5 py-1 border-b last:border-0 space-y-0.5" data-testid={`row-constraint-${c.id}`}>
      <div className="flex items-center gap-1">
        <span className="font-mono text-[9px] font-semibold text-primary w-7 shrink-0" title={KIND_TITLE[c.kind]}>{c.kind === "check" ? "CK" : `${KIND_LABEL[c.kind]}${index}`}</span>
        <input
          value={name}
          onChange={(x) => setName(x.target.value)}
          onBlur={() => name.trim() && name !== c.name ? ops.updateConstraint(c.id, { name: name.trim() }) : setName(c.name)}
          onKeyDown={(x) => { if (x.key === "Enter") (x.target as HTMLInputElement).blur(); }}
          className="flex-1 min-w-0 h-5 bg-transparent font-mono text-[11px] outline-none focus:bg-card focus:border focus:border-primary px-0.5"
          data-testid={`input-constraint-name-${c.id}`}
        />
        <button onClick={() => ops.deleteConstraint(c.id)} className="text-muted-foreground hover:text-destructive" title="Remove" data-testid={`button-delete-constraint-${c.id}`}><X className="w-3 h-3" /></button>
      </div>
      {c.kind === "check" ? (
        <input
          value={expr}
          onChange={(x) => setExpr(x.target.value)}
          onBlur={() => expr.trim() && expr !== (c.expression ?? "") ? ops.updateConstraint(c.id, { expression: expr }) : setExpr(c.expression ?? "")}
          onKeyDown={(x) => { if (x.key === "Enter") (x.target as HTMLInputElement).blur(); }}
          className="w-full h-5 bg-card border rounded-[2px] px-1 font-mono text-[10.5px] outline-none focus:border-primary"
          data-testid={`input-constraint-expr-${c.id}`}
        />
      ) : editCols ? (
        <div className="pl-8 space-y-1">
          <ColumnPicker e={e} value={c.attributeIds} testId={`picker-constraint-${c.id}`} onChange={(ids) => ids.length && ops.updateConstraint(c.id, { attributeIds: ids })} />
          <button className="text-[10.5px] text-muted-foreground hover:text-foreground underline" onClick={() => setEditCols(false)}>Done</button>
        </div>
      ) : (
        <button className="pl-8 text-left font-mono text-[10.5px] text-muted-foreground hover:text-foreground" title="Edit columns" onClick={() => setEditCols(true)} data-testid={`button-edit-constraint-cols-${c.id}`}>
          ({c.attributeIds.map(attrName).join(", ")})
        </button>
      )}
    </div>
  );
}

export function KeysSection({ e }: { e: Entity }) {
  const { ops } = useWb();
  const [adding, setAdding] = useState<ConstraintKind | null>(null);
  const [cols, setCols] = useState<number[]>([]);
  const [expr, setExpr] = useState("");
  const [name, setName] = useState("");
  const counters = { ak: 0, ie: 0, check: 0 };
  const reset = () => { setAdding(null); setCols([]); setExpr(""); setName(""); };
  const canAdd = adding === "check" ? !!expr.trim() : cols.length > 0;
  return (
    <div className="pt-2">
      <div className="flex items-center mb-1">
        <span className="eyebrow">Keys, indexes &amp; checks</span>
        <span className="ml-auto flex gap-0.5">
          {(["ak", "ie", "check"] as ConstraintKind[]).map((k) => (
            <button key={k} onClick={() => { setAdding(k); setCols([]); }} title={`Add ${KIND_TITLE[k].toLowerCase()}`} data-testid={`button-add-constraint-${k}`}
              className={`h-[18px] px-1 rounded-[2px] border font-mono text-[9.5px] flex items-center gap-0.5 ${adding === k ? "bg-foreground text-background" : "bg-card hover:bg-secondary"}`}>
              <Plus className="w-2.5 h-2.5" />{KIND_LABEL[k]}
            </button>
          ))}
        </span>
      </div>
      <div className="border rounded-[2px] bg-card">
        {e.constraints.length === 0 && !adding && <div className="px-1.5 h-6 flex items-center text-[11px] text-muted-foreground">None. AK = unique key, IE = index, CK = check.</div>}
        {e.constraints.map((c) => <ConstraintRow key={`${c.id}-${c.name}-${c.expression}`} e={e} c={c} index={++counters[c.kind]} />)}
        {adding && (
          <div className="px-1.5 py-1.5 space-y-1 bg-secondary/40 border-t" data-testid="form-add-constraint">
            <div className="text-[10.5px] text-muted-foreground">{KIND_TITLE[adding]}</div>
            {adding === "check" ? (
              <input autoFocus value={expr} onChange={(x) => setExpr(x.target.value)} placeholder="quantity > 0" className="w-full h-5 bg-card border rounded-[2px] px-1 font-mono text-[10.5px] outline-none focus:border-primary" data-testid="input-new-constraint-expr" />
            ) : (
              <ColumnPicker e={e} value={cols} onChange={setCols} testId="picker-new-constraint" />
            )}
            <input value={name} onChange={(x) => setName(x.target.value)} placeholder="name (optional)" className="w-full h-5 bg-card border rounded-[2px] px-1 font-mono text-[10.5px] outline-none focus:border-primary" data-testid="input-new-constraint-name" />
            <div className="flex gap-1 justify-end">
              <button className="h-5 px-2 text-[10.5px] border rounded-[2px] bg-card" onClick={reset}>Cancel</button>
              <button
                disabled={!canAdd}
                className="h-5 px-2 text-[10.5px] rounded-[2px] bg-primary text-primary-foreground disabled:opacity-40"
                data-testid="button-save-constraint"
                onClick={() => ops.createConstraint(e.id, { kind: adding, attributeIds: adding === "check" ? [] : cols, expression: adding === "check" ? expr : null, ...(name.trim() ? { name: name.trim() } : {}) }, reset)}
              >
                Add
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function SubmodelMembership({ e }: { e: Entity }) {
  const { submodels, ops } = useWb();
  if (!submodels.length) return null;
  return (
    <div className="pt-2">
      <div className="eyebrow mb-1">Submodels</div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5">
        {submodels.map((s) => {
          const member = s.members.some((m) => m.entityId === e.id);
          return (
            <label key={s.id} className="flex items-center gap-1 text-[11.5px]">
              <input type="checkbox" checked={member} data-testid={`checkbox-submodel-${s.id}`}
                onChange={(x) => ops.updateSubmodel(s.id, x.target.checked ? { addEntityIds: [e.id] } : { removeEntityIds: [e.id] })} />
              {s.name}
            </label>
          );
        })}
      </div>
    </div>
  );
}
