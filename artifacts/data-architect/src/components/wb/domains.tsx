import { useEffect, useState } from "react";
import type { Domain } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { useWb } from "./ctx";

export function parseList(s: string): string[] {
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

type Draft = { name: string; dataType: string; nullable: boolean; defaultValue: string; checkExpression: string; allowedValues: string; definition: string };

function toDraft(d?: Domain): Draft {
  return {
    name: d?.name ?? "",
    dataType: d?.dataType ?? "String(100)",
    nullable: d?.nullable ?? true,
    defaultValue: d?.defaultValue ?? "",
    checkExpression: d?.checkExpression ?? "",
    allowedValues: (d?.allowedValues ?? []).join(", "),
    definition: d?.definition ?? "",
  };
}

/** Create or edit a model-level domain. Saving an existing domain updates every bound attribute. */
export function DomainDialog({ domainId, onClose }: { domainId: number | "new" | null; onClose: () => void }) {
  const { domains, ops, modelId, typeSuggestions, confirm } = useWb();
  const existing = typeof domainId === "number" ? domains.find((d) => d.id === domainId) : undefined;
  const [f, setF] = useState<Draft>(toDraft(existing));
  useEffect(() => setF(toDraft(existing)), [domainId]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setF((x) => ({ ...x, [k]: v }));
  const payload = {
    name: f.name.trim(),
    dataType: f.dataType.trim(),
    nullable: f.nullable,
    defaultValue: f.defaultValue.trim() || null,
    checkExpression: f.checkExpression.trim() || null,
    allowedValues: parseList(f.allowedValues),
    definition: f.definition,
  };
  const save = () => {
    if (existing) ops.updateDomain(existing.id, payload, onClose);
    else ops.createDomain(modelId, payload, onClose);
  };
  const inp = "w-full h-7 bg-card border rounded-[2px] px-1.5 text-[12px] outline-none focus:border-primary";
  return (
    <Dialog open={domainId !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle className="font-cond">{existing ? `Domain ${existing.name}` : "New domain"}</DialogTitle></DialogHeader>
        <div className="grid grid-cols-2 gap-2 text-[12px]">
          <label><span className="eyebrow">Name</span><input autoFocus className={`${inp} font-mono`} value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="EmailAddress" data-testid="input-domain-name" /></label>
          <label><span className="eyebrow">Logical data type</span><input className={`${inp} font-mono`} list="domain-types" value={f.dataType} onChange={(e) => set("dataType", e.target.value)} data-testid="input-domain-type" /></label>
          <datalist id="domain-types">{typeSuggestions.map((t) => <option key={t} value={t} />)}</datalist>
          <label><span className="eyebrow">Default</span><input className={`${inp} font-mono`} value={f.defaultValue} onChange={(e) => set("defaultValue", e.target.value)} placeholder="none" data-testid="input-domain-default" /></label>
          <label className="flex items-end gap-2 pb-1.5"><input type="checkbox" checked={f.nullable} onChange={(e) => set("nullable", e.target.checked)} data-testid="checkbox-domain-nullable" /> Nullable</label>
          <label className="col-span-2"><span className="eyebrow">Allowed values (comma separated)</span><input className={`${inp} font-mono`} value={f.allowedValues} onChange={(e) => set("allowedValues", e.target.value)} placeholder="active, closed" data-testid="input-domain-allowed" /></label>
          <label className="col-span-2"><span className="eyebrow">Check expression</span><input className={`${inp} font-mono`} value={f.checkExpression} onChange={(e) => set("checkExpression", e.target.value)} placeholder="value > 0" data-testid="input-domain-check" /></label>
          <label className="col-span-2"><span className="eyebrow">Definition</span><textarea className={`${inp} h-16 py-1 resize-y`} value={f.definition} onChange={(e) => set("definition", e.target.value)} data-testid="input-domain-definition" /></label>
          {existing && (
            <p className="col-span-2 text-[11px] text-muted-foreground">
              {existing.usageCount ? `Used by ${existing.usageCount} attribute(s). Saving updates all of them; physical columns keep their own data type.` : "Not used by any attribute yet. Bind attributes from their properties."}
            </p>
          )}
        </div>
        <DialogFooter className="sm:justify-between">
          {existing ? (
            <button className="h-7 px-3 border border-destructive/40 text-destructive rounded-sm text-[12px]" data-testid="button-delete-domain"
              onClick={() => confirm(`Delete domain ${existing.name}? Bound attributes keep their current values.`, () => ops.deleteDomain(existing.id, onClose))}>Delete</button>
          ) : <span />}
          <div className="flex gap-2">
            <button className="h-7 px-3 border rounded-sm text-[12px]" onClick={onClose}>Cancel</button>
            <button className="h-7 px-3 rounded-sm bg-primary text-primary-foreground text-[12px] disabled:opacity-40" disabled={!payload.name || !payload.dataType || ops.pending} onClick={save} data-testid="button-save-domain">Save</button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
