import { useEffect, useRef, useState } from "react";
import { Loader2, Check, X, Trash2 } from "lucide-react";
import {
  useCorrectSourceField,
  useCorrectSourceTable,
  useSetSourceLinkStatus, useDeleteSourceLink,
  useGetSourceRemovePreview,
  getGetSourceRemovePreviewQueryKey,
  useRemoveSource,
} from "@workspace/api-client-react";
import type { SourceField, SourceLink, SourceTable, SourceFile, SourceRereadResult, SourcesView } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Btn } from "@/components/shell";
import { apiError } from "@/components/wb/ctx";
import { useRefreshSources, useRemovedToast } from "./hooks";
import { rereadSourceFile, ACCEPT } from "./upload";
import { Confidence, LinkStatusPill } from "./bits";

const Corrected = ({ on }: { on: boolean }) => (on ? <span className="ml-1 font-mono text-[9px] uppercase text-primary" title="You corrected this">fixed</span> : null);

/** Edit what the app worked out about a field. Every change is kept as a correction and survives a re-read. */
export function FieldDialog({ modelId, table, field, onClose }: { modelId: number; table: SourceTable; field: SourceField | null; onClose: () => void }) {
  const refresh = useRefreshSources(modelId);
  const save = useCorrectSourceField();
  const [name, setName] = useState("");
  const [type, setType] = useState("");
  const [nullable, setNullable] = useState(false);
  const [isKey, setIsKey] = useState(false);
  const [definition, setDefinition] = useState("");
  useEffect(() => {
    if (!field) return;
    setName(field.name);
    setType(field.logicalType);
    setNullable(field.nullable);
    setIsKey(field.isKey);
    setDefinition(field.definition);
  }, [field?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!field) return null;
  const patch = {
    ...(name !== field.name ? { name } : {}),
    ...(type !== field.logicalType ? { logicalType: type } : {}),
    ...(nullable !== field.nullable ? { nullable } : {}),
    ...(isKey !== field.isKey ? { isKey } : {}),
    ...(definition !== field.definition ? { definition } : {}),
  };
  const s = field.stats;
  const c = (p: string) => field.corrected.includes(p);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="font-cond">{table.name}.{field.name}</DialogTitle>
          <DialogDescription>Correct anything the app worked out. Your corrections are kept when the file is re-read.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <label className="block"><span className="eyebrow">Name<Corrected on={c("name")} /></span><Input className="mt-1 h-8" value={name} onChange={(e) => setName(e.target.value)} data-testid="input-field-name" /></label>
            <label className="block"><span className="eyebrow">Logical type<Corrected on={c("logicalType")} /></span><Input className="mt-1 h-8 font-mono" value={type} onChange={(e) => setType(e.target.value)} placeholder="e.g. Decimal(12,2)" data-testid="input-field-type" /></label>
          </div>
          <div className="text-[11.5px] text-muted-foreground">
            {field.typeOrigin === "declared" ? "The source declares" : "The app worked out"} <code className="font-mono bg-secondary px-1 rounded-sm">{field.sourceType}</code>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex items-center justify-between border rounded-sm px-3 py-2"><span>Can be empty<Corrected on={c("nullable")} /></span><Switch checked={nullable} onCheckedChange={setNullable} data-testid="switch-field-nullable" /></label>
            <label className="flex items-center justify-between border rounded-sm px-3 py-2"><span>Key<Corrected on={c("isKey")} /></span><Switch checked={isKey} onCheckedChange={setIsKey} data-testid="switch-field-key" /></label>
          </div>
          <label className="block"><span className="eyebrow">Definition</span><Textarea className="mt-1 text-[12.5px]" rows={2} value={definition} onChange={(e) => setDefinition(e.target.value)} /></label>
          <div className="border rounded-sm p-2.5 bg-secondary/40 space-y-1.5 text-[12px]">
            <div className="flex items-center justify-between"><span className="eyebrow">How sure</span><Confidence value={field.confidence} note={field.confidenceNote} /></div>
            <div className="text-muted-foreground">{field.confidenceNote}</div>
            {s && (
              <div className="font-mono text-[11px] text-muted-foreground">
                {s.values} values · {s.empty} empty · {s.distinct}{s.distinctCapped ? "+" : ""} distinct
                {s.minLength !== undefined && ` · length ${s.minLength}–${s.maxLength}`}
                {s.min !== undefined && ` · ${s.min} … ${s.max}`}
              </div>
            )}
            {field.samples.length > 0 && (
              <div className="flex flex-wrap gap-1">{field.samples.map((v, i) => <code key={i} className="font-mono text-[11px] bg-card border px-1 rounded-sm">{v === "" ? "∅" : v}</code>)}</div>
            )}
          </div>
          {save.isError && <div className="text-destructive text-[12px]">{apiError(save.error)}</div>}
        </div>
        <DialogFooter>
          <Btn variant="outline" onClick={onClose}>Cancel</Btn>
          <Btn variant="primary" disabled={!Object.keys(patch).length || save.isPending} data-testid="button-save-field" onClick={() => save.mutate({ fieldId: field.id, data: patch }, { onSuccess: () => { refresh(); onClose(); } })}>
            {save.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Save correction
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TableRenameDialog({ modelId, table, onClose }: { modelId: number; table: SourceTable | null; onClose: () => void }) {
  const refresh = useRefreshSources(modelId);
  const save = useCorrectSourceTable();
  const [name, setName] = useState("");
  useEffect(() => setName(table?.name ?? ""), [table?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!table) return null;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle className="font-cond">Rename {table.name}</DialogTitle></DialogHeader>
        <Input className="h-8" value={name} onChange={(e) => setName(e.target.value)} data-testid="input-table-name" />
        {save.isError && <div className="text-destructive text-[12px]">{apiError(save.error)}</div>}
        <DialogFooter>
          <Btn variant="primary" disabled={!name.trim() || name === table.name || save.isPending} onClick={() => save.mutate({ tableId: table.id, data: { name } }, { onSuccess: () => { refresh(); onClose(); } })}>Save</Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** One link, its evidence, and the decision. Used from the list and from the diagram. */
export function LinkPanel({ modelId, link, view }: { modelId: number; link: SourceLink; view: SourcesView }) {
  const refresh = useRefreshSources(modelId);
  const set = useSetSourceLinkStatus();
  const fieldName = (id: number) => view.tables.flatMap((t) => t.fields).find((f) => f.id === id)?.name ?? "?";
  const decide = (status: "confirmed" | "rejected") => set.mutate({ linkId: link.id, data: { status } }, { onSuccess: refresh });
  const canDecide = link.origin === "suggested" || link.origin === "declared";
  const remove = useDeleteSourceLink();
  return (
    <div className="space-y-2" data-testid={`panel-link-${link.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-mono text-[12px] break-all">
          {link.childFieldIds.length ? link.childFieldIds.map((id, i) => (
            <div key={id}>{link.childTableName}.{fieldName(id)} <span className="text-muted-foreground">→</span> {link.parentTableName}.{fieldName(link.parentFieldIds[i]!)}</div>
          )) : `${link.childTableName} → ${link.parentTableName}`}
        </div>
        <LinkStatusPill l={link} />
      </div>
      {link.origin === "suggested" && <div className="text-[11px] text-muted-foreground">Suggested by the app · score {Math.round(link.score * 100)}%</div>}
      <ul className="text-[12px] space-y-0.5 list-disc pl-4">{link.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>
      {link.origin === "user" && <Btn variant="outline" className="text-destructive h-7" disabled={remove.isPending} data-testid="delete-link" onClick={() => {
        if (window.confirm("Delete this link? Logical tables that use it will be flagged for review.")) remove.mutate({linkId: link.id}, {onSuccess: refresh});
      }}><Trash2 className="w-3.5 h-3.5" /> Delete link</Btn>}
      {remove.isError && <div role="alert" className="text-destructive text-xs">{apiError(remove.error)}</div>}
      {canDecide && (
        <div className="flex gap-1.5 pt-1">
          {link.status !== "confirmed" && <Btn variant="outline" className="h-7" disabled={set.isPending} onClick={() => decide("confirmed")} data-testid={`button-confirm-link-${link.id}`}><Check className="w-3.5 h-3.5" /> Confirm</Btn>}
          {link.status !== "rejected" && <Btn variant="outline" className="h-7" disabled={set.isPending} onClick={() => decide("rejected")} data-testid={`button-reject-link-${link.id}`}><X className="w-3.5 h-3.5" /> Reject</Btn>}
        </div>
      )}
      {set.isError && <div className="text-destructive text-[12px]">{apiError(set.error)}</div>}
    </div>
  );
}

/** Pick a newer copy of a source's file, then show what changed in its structure. */
export function RereadDialog({ modelId, file, onClose }: { modelId: number; file: SourceFile | null; onClose: () => void }) {
  const refresh = useRefreshSources(modelId);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SourceRereadResult | null>(null);
  useEffect(() => { setResult(null); setError(null); }, [file?.id]);
  if (!file) return null;
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await rereadSourceFile(file.id, f));
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const icon = { added: "+", removed: "−", changed: "~" } as const;
  const color = { added: "text-[hsl(var(--teal))]", removed: "text-destructive", changed: "text-[hsl(var(--amber))]" } as const;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="font-cond">Re-read {file.fileName}</DialogTitle>
          <DialogDescription>Pick a newer copy of the file. Tables and fields are matched by their names in the file; your corrections are applied again where they still fit.</DialogDescription>
        </DialogHeader>
        {!result && (
          <div className="border border-dashed rounded-sm p-6 text-center">
            <Btn variant="primary" disabled={busy} onClick={() => input.current?.click()} data-testid="button-pick-reread">{busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Choose newer file</Btn>
            <input ref={input} type="file" accept={ACCEPT} className="hidden" data-testid="input-reread-file" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
            {error && <div className="text-destructive text-[12px] mt-2">{error}</div>}
          </div>
        )}
        {result && (
          <div className="space-y-3 text-[12.5px]" data-testid="reread-result">
            <div>
              <div className="eyebrow mb-1">What changed</div>
              {result.changes.length === 0 && <div className="text-muted-foreground">The structure is the same.</div>}
              <ul className="space-y-0.5 font-mono text-[12px]">
                {result.changes.map((c, i) => (
                  <li key={i} className={color[c.kind]}><span className="inline-block w-3">{icon[c.kind]}</span>{c.table}{c.field ? `.${c.field}` : ""} <span className="text-muted-foreground font-sans">— {c.detail}</span></li>
                ))}
              </ul>
            </div>
            {result.correctionsKept.length > 0 && (
              <div><div className="eyebrow mb-1">Your corrections, still in place</div><ul className="font-mono text-[12px] space-y-0.5">{result.correctionsKept.map((c, i) => <li key={i}>✓ {c}</li>)}</ul></div>
            )}
            {result.correctionsLost.length > 0 && (
              <div><div className="eyebrow mb-1 text-destructive">Corrections that no longer apply</div><ul className="font-mono text-[12px] space-y-0.5 text-destructive">{result.correctionsLost.map((c, i) => <li key={i}>{c}</li>)}</ul></div>
            )}
          </div>
        )}
        <DialogFooter><Btn variant="outline" onClick={onClose}>{result ? "Done" : "Cancel"}</Btn></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Shows what removing a source takes out before it happens; afterwards a toast offers undo. */
export function RemoveDialog({ modelId, file, onClose, onRemoved }: { modelId: number; file: SourceFile | null; onClose: () => void; onRemoved?: () => void }) {
  const refresh = useRefreshSources(modelId);
  const removedToast = useRemovedToast(modelId);
  const id = file?.id ?? 0;
  const preview = useGetSourceRemovePreview(id, { query: { enabled: !!file, queryKey: getGetSourceRemovePreviewQueryKey(id), staleTime: 0 } });
  const remove = useRemoveSource();
  if (!file) return null;
  const p = preview.data;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="font-cond">Remove {file.fileName}?</DialogTitle>
          <DialogDescription>These come out of the model. You can undo right after.</DialogDescription>
        </DialogHeader>
        {preview.isLoading && <Loader2 className="w-4 h-4 animate-spin" />}
        {p && (
          <div className="space-y-3 text-[12.5px]" data-testid="remove-preview">
            <div>
              <div className="eyebrow mb-1">Tables and fields</div>
              <ul className="font-mono text-[12px] space-y-0.5">{p.tables.map((t) => <li key={t.id}>− {t.name} <span className="text-muted-foreground">({t.fieldCount} fields)</span></li>)}</ul>
            </div>
            {p.links.length > 0 && (
              <div>
                <div className="eyebrow mb-1">Links</div>
                <ul className="font-mono text-[12px] space-y-0.5">
                  {p.links.map((l) => (
                    <li key={l.id} className={l.crossSource ? "text-destructive" : ""}>− {l.childTableName} → {l.parentTableName} {l.crossSource && <span className="font-sans text-[11px]">(to another source)</span>}</li>
                  ))}
                </ul>
              </div>
            )}
            {p.dependents.length > 0 && (
              <div><div className="eyebrow mb-1">Will be marked as having a problem</div><ul className="space-y-0.5">{p.dependents.map((d, i) => <li key={i}>{d.kind} {d.name}: {d.problem}</li>)}</ul></div>
            )}
          </div>
        )}
        {remove.isError && <div className="text-destructive text-[12px]">{apiError(remove.error)}</div>}
        <DialogFooter>
          <Btn variant="outline" onClick={onClose}>Keep</Btn>
          <Btn variant="danger" disabled={!p || remove.isPending} data-testid="button-confirm-remove-source" onClick={() => remove.mutate({ sourceId: file.id }, { onSuccess: () => { refresh(); removedToast(file.id, file.fileName); onClose(); onRemoved?.(); } })}>
            Remove source
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
