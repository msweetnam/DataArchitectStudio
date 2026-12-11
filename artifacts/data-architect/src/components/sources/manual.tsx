import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Lock, LockOpen, RotateCcw, Check, ArrowRight, AlertTriangle, ChevronDown, ChevronRight, Hand } from "lucide-react";
import {
  useListManualChanges,
  getListManualChangesQueryKey,
  lockManualChange,
  lockManualChanges,
  keepManualChange,
  useSourceForConflict,
} from "@workspace/api-client-react";
import type { ManualChange, ManualChanges, ManualConflict } from "@workspace/api-client-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Btn } from "@/components/shell";
import { useToast } from "@/hooks/use-toast";
import { apiError } from "@/components/wb/ctx";

/** Run a manual-changes action, then refresh everything it can touch (model, design, findings). */
export function useManualActions(modelId: number) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<ManualChanges>) => {
    setBusy(true);
    try {
      qc.setQueryData(getListManualChangesQueryKey(modelId), await fn());
    } catch (e) {
      toast({ title: "Could not change that", description: apiError(e), variant: "destructive" });
    } finally {
      setBusy(false);
      qc.invalidateQueries();
    }
  };
  return {
    busy,
    lock: (id: number, locked: boolean) => run(() => lockManualChange(id, { locked })),
    lockMany: (locked: boolean, entityId: number | null = null) => run(() => lockManualChanges(modelId, { locked, entityId })),
    keep: (id: number) => run(() => keepManualChange(id)),
    useSource: (id: number) => run(() => useSourceForConflict(id)),
  };
}

type Actions = ReturnType<typeof useManualActions>;

/** A conflict: where the sources disagree with one of the user's changes. */
export function ConflictLine({ c, a, onTable, testPrefix = "" }: { c: ManualConflict; a: Actions; onTable?: (entityId: number) => void; testPrefix?: string }) {
  const open = c.status === "open";
  return (
    <div className={`flex items-start gap-2 text-[12px] px-2 py-1.5 rounded-sm ${open ? "bg-[hsl(var(--amber))]/10" : "bg-secondary/40"}`} data-testid={`${testPrefix}manual-conflict-${c.id}`}>
      <AlertTriangle className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${open ? "text-[hsl(var(--amber))]" : "text-muted-foreground"}`} />
      <div className="min-w-0 flex-1">
        <div>
          {onTable && c.entityId ? (
            <button className="font-mono text-[11.5px] hover:underline" onClick={() => onTable(c.entityId!)}>{c.label}</button>
          ) : (
            <span className="font-mono text-[11.5px]">{c.label}</span>
          )}
          <span className="text-muted-foreground"> · {open ? "Source disagrees" : "You kept yours"}</span>
        </div>
        <div className="text-[11.5px]">
          {c.property ? <span className="text-muted-foreground">{c.property}: </span> : null}
          yours <b className="font-medium">{c.mine}</b>
          <span className="text-muted-foreground"> · sources say </span>
          <span className="font-medium">{c.theirs}</span>
        </div>
        <div className="text-[11px] text-muted-foreground truncate" title={c.reason}>From: {c.title}</div>
      </div>
      {open && (
        <Btn variant="primary" className="h-6 text-[11px] shrink-0" disabled={a.busy} onClick={() => a.keep(c.id)} data-testid={`${testPrefix}button-keep-mine-${c.id}`}>
          <Check className="w-3 h-3" /> Keep mine
        </Btn>
      )}
      <Btn variant="outline" className="h-6 text-[11px] shrink-0" disabled={a.busy} onClick={() => a.useSource(c.id)} data-testid={`${testPrefix}button-use-source-${c.id}`}>
        <ArrowRight className="w-3 h-3" /> Use source
      </Btn>
    </div>
  );
}

function LockButton({ locked, onClick, disabled, testId }: { locked: boolean; onClick: () => void; disabled: boolean; testId: string }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={locked ? "Locked: your change wins over the sources. Click to let the sources decide." : "Unlocked: the sources decide. Click to make your change win again."}
      className={`h-6 px-1.5 rounded-[2px] border text-[11px] inline-flex items-center gap-1 shrink-0 disabled:opacity-40 ${locked ? "border-primary/50 text-primary bg-primary/5" : "text-muted-foreground hover:text-foreground"}`}
      data-testid={testId}
    >
      {locked ? <Lock className="w-3 h-3" /> : <LockOpen className="w-3 h-3" />}
      {locked ? "Mine wins" : "Sources decide"}
    </button>
  );
}

function EntryRow({ e, conflicts, a }: { e: ManualChange; conflicts: ManualConflict[]; a: Actions }) {
  const replaced = e.status === "replaced";
  return (
    <div className="pl-6 pr-3 py-1.5 border-t space-y-1" data-testid={`manual-change-${e.id}`}>
      <div className="flex items-center gap-2 text-[12px]">
        <span className={`flex-1 min-w-0 truncate ${replaced ? "text-muted-foreground line-through decoration-muted-foreground/50" : ""}`} title={e.summary}>{e.summary}</span>
        {replaced ? (
          <>
            <span className="text-[11px] text-muted-foreground shrink-0">Replaced by source</span>
            <Btn variant="outline" className="h-6 text-[11px] shrink-0" disabled={a.busy} onClick={() => a.lock(e.id, true)} data-testid={`button-restore-mine-${e.id}`}>
              <RotateCcw className="w-3 h-3" /> Restore mine
            </Btn>
          </>
        ) : (
          <LockButton locked={e.locked} disabled={a.busy} onClick={() => a.lock(e.id, !e.locked)} testId={`button-lock-${e.id}`} />
        )}
      </div>
      {conflicts.map((c) => <ConflictLine key={c.id} c={c} a={a} />)}
    </div>
  );
}

/** The "Manual changes" source: the user's own edits to the logical model, grouped by table, with locks and conflicts. */
export function ManualChangesCard({ modelId, compact = false }: { modelId: number; compact?: boolean }) {
  const q = useListManualChanges(modelId, { query: { queryKey: getListManualChangesQueryKey(modelId) } });
  const a = useManualActions(modelId);
  const [openTables, setOpenTables] = useState<Record<string, boolean>>({});
  const v = q.data;
  if (q.isLoading) return <Skeleton className="h-14" />;
  if (!v) return null;
  const entries = v.entries;
  if (compact && !entries.length) return null;
  const groups = new Map<string, ManualChange[]>();
  for (const e of entries) groups.set(e.table || "(model)", [...(groups.get(e.table || "(model)") ?? []), e]);
  const openCount = v.conflicts.filter((c) => c.status === "open").length;
  const allLocked = entries.every((e) => e.locked && e.status === "active");
  const noneLocked = entries.every((e) => !e.locked);

  return (
    <section className="border bg-card rounded-sm" data-testid="section-manual-changes">
      <div className="flex items-center gap-3 px-3 py-2 border-b">
        <Hand className="w-4 h-4 text-primary shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-[13px] flex items-center gap-2">
            Manual changes
            <span className="font-mono text-[10.5px] text-muted-foreground">{entries.length} {entries.length === 1 ? "change" : "changes"}</span>
            {openCount > 0 && <span className="font-mono text-[10.5px] px-1 rounded-[2px] bg-[hsl(var(--amber))]/15 text-[hsl(var(--amber))]" data-testid="badge-manual-conflicts">{openCount} disagree</span>}
          </div>
          {!compact && <div className="text-[11.5px] text-muted-foreground">Your own edits to the logical model, made in the diagram or by asking the architect. A locked change wins when a source disagrees; unlock it to let the sources decide.</div>}
        </div>
        {entries.length > 0 && (
          <>
            <Btn variant="outline" className="h-6 text-[11px]" disabled={a.busy || allLocked} onClick={() => a.lockMany(true)} data-testid="button-lock-all"><Lock className="w-3 h-3" /> Lock all</Btn>
            <Btn variant="outline" className="h-6 text-[11px]" disabled={a.busy || noneLocked} onClick={() => a.lockMany(false)} data-testid="button-unlock-all"><LockOpen className="w-3 h-3" /> Unlock all</Btn>
          </>
        )}
      </div>
      {entries.length === 0 && <div className="px-3 py-2.5 text-[12px] text-muted-foreground">None yet. When you edit the logical model yourself, the changes are listed here and kept when sources change.</div>}
      {[...groups.entries()].map(([table, list]) => {
        const conflictsOf = (e: ManualChange) => v.conflicts.filter((c) => c.manualChangeId === e.id);
        const disagree = list.reduce((n, e) => n + e.openConflicts, 0);
        const open = openTables[table] ?? (!compact || disagree > 0);
        const entityId = list.find((e) => e.entityId)?.entityId ?? null;
        const tableLocked = list.every((e) => e.locked && e.status === "active");
        return (
          <div key={table} className="border-t first:border-t-0" data-testid={`manual-table-${table}`}>
            <div className="flex items-center gap-2 px-3 py-1.5">
              <button className="flex items-center gap-1.5 flex-1 min-w-0 text-left" onClick={() => setOpenTables((s) => ({ ...s, [table]: !open }))}>
                {open ? <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" /> : <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />}
                <span className="font-mono text-[12px] truncate">{table}</span>
                <span className="font-mono text-[10.5px] text-muted-foreground">{list.length}</span>
                {disagree > 0 && <AlertTriangle className="w-3 h-3 text-[hsl(var(--amber))]" />}
              </button>
              {entityId && (
                <LockButton locked={tableLocked} disabled={a.busy} onClick={() => a.lockMany(!tableLocked, entityId)} testId={`button-lock-table-${entityId}`} />
              )}
            </div>
            {open && list.map((e) => <EntryRow key={e.id} e={e} conflicts={conflictsOf(e)} a={a} />)}
          </div>
        );
      })}
    </section>
  );
}

/** Conflicts between the user's locked changes and the sources, for the design page's Changes tab. */
export function ManualConflicts({ modelId, onTable }: { modelId: number; onTable: (entityId: number) => void }) {
  const q = useListManualChanges(modelId, { query: { queryKey: getListManualChangesQueryKey(modelId) } });
  const a = useManualActions(modelId);
  const list = q.data?.conflicts ?? [];
  const open = list.filter((c) => c.status === "open");
  const kept = list.filter((c) => c.status === "kept");
  return (
    <section>
      <h2 className="eyebrow mb-2">Conflicts with your changes</h2>
      <div className="text-[12px] text-muted-foreground mb-2">Where sources disagree with a change you made yourself. Your locked change wins until you choose Use source. Lock or unlock your changes under Manual changes on the Sources page.</div>
      {open.length === 0 && kept.length === 0 && <div className="text-muted-foreground text-[12.5px]">None.</div>}
      <div className="space-y-1">
        {[...open, ...kept].map((c) => <ConflictLine key={c.id} c={c} a={a} onTable={onTable} />)}
      </div>
    </section>
  );
}
