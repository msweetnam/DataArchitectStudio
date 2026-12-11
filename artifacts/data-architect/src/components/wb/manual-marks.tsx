import { useState } from "react";
import { Link } from "wouter";
import { Lock, LockOpen, ArrowRight } from "lucide-react";
import type { ManualChange, ManualChanges, ManualConflict } from "@workspace/api-client-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ConflictLine, useManualActions } from "@/components/sources/manual";
import { useWb } from "./ctx";

/** The user's own (manual) changes and conflicts that touch one table on this diagram. */
export type ManualMark = {
  entries: ManualChange[];
  conflicts: ManualConflict[];
  /** At least one active change is locked (wins over the sources). */
  locked: boolean;
  /** Open conflicts: a source disagrees and the user has not chosen yet. */
  open: number;
};
export type ManualMarks = { byEntity: Map<number, ManualMark>; byAttr: Map<number, ManualMark> };

export const EMPTY_MARKS: ManualMarks = { byEntity: new Map(), byAttr: new Map() };

const AMBER = "hsl(var(--amber))";

function add(m: Map<number, ManualMark>, id: number, e: ManualChange | null, c: ManualConflict | null) {
  const cur = m.get(id) ?? { entries: [], conflicts: [], locked: false, open: 0 };
  if (e && !cur.entries.includes(e)) {
    cur.entries.push(e);
    if (e.locked) cur.locked = true;
  }
  if (c && !cur.conflicts.includes(c)) {
    cur.conflicts.push(c);
    if (c.status === "open") cur.open++;
  }
  m.set(id, cur);
}

/** Group the model's active manual changes (and their conflicts) by table and column, for one diagram. */
export function buildManualMarks(v: ManualChanges | undefined, diagramId: number): ManualMarks {
  if (!v) return EMPTY_MARKS;
  const byEntity = new Map<number, ManualMark>();
  const byAttr = new Map<number, ManualMark>();
  const mine = new Map(v.entries.filter((e) => e.diagramId === diagramId).map((e) => [e.id, e]));
  for (const e of mine.values()) {
    if (e.status !== "active") continue;
    if (e.entityId) add(byEntity, e.entityId, e, null);
    if (e.attributeId) add(byAttr, e.attributeId, e, null);
  }
  for (const c of v.conflicts) {
    const e = mine.get(c.manualChangeId);
    if (!e) continue;
    const entityId = c.entityId ?? e.entityId;
    const attributeId = c.attributeId ?? e.attributeId;
    if (entityId) add(byEntity, entityId, e.status === "active" ? e : null, c);
    if (attributeId) add(byAttr, attributeId, e.status === "active" ? e : null, c);
  }
  return { byEntity, byAttr };
}

/** Lock marker for a table or column; amber when a source disagrees. Click opens the changes and conflicts. */
export function ManualMarker({ mark, entityId, attributeId, label }: { mark: ManualMark; entityId: number; attributeId?: number; label: string }) {
  const { modelId } = useWb();
  const a = useManualActions(modelId);
  const [open, setOpen] = useState(false);
  const amber = mark.open > 0;
  const Icon = mark.locked ? Lock : LockOpen;
  const tip = amber
    ? `${mark.open} ${mark.open === 1 ? "source disagrees" : "sources disagree"} with your change. Click to choose.`
    : mark.locked
      ? "You changed this yourself. Locked: your change wins over the sources."
      : "You changed this yourself. Unlocked: the sources decide.";
  const testId = attributeId ? `manual-mark-attr-${attributeId}` : `manual-mark-entity-${entityId}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`nodrag nopan inline-flex items-center gap-0.5 font-mono text-[9px] font-semibold leading-none rounded-[2px] ${attributeId ? "px-0" : "px-0.5 h-4 border"}`}
          style={{ color: amber ? AMBER : "hsl(var(--primary))", borderColor: attributeId ? undefined : amber ? AMBER : "hsl(var(--primary) / 0.45)", background: amber && !attributeId ? "hsl(var(--amber) / 0.12)" : undefined }}
          title={tip}
          data-testid={testId}
          data-state-amber={amber ? "true" : "false"}
          onClick={(ev) => ev.stopPropagation()}
          onDoubleClick={(ev) => ev.stopPropagation()}
        >
          <Icon className={attributeId ? "w-2.5 h-2.5" : "w-3 h-3"} />
          {!attributeId && amber && <span>{mark.open}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-[380px] p-0 text-[12px]" align="start" onClick={(ev) => ev.stopPropagation()} data-testid={`${testId}-popover`}>
        <ManualChangesList mark={mark} entityId={entityId} attributeId={attributeId} label={label} a={a} />
        <div className="px-3 py-1.5 border-t bg-secondary/30">
          <Link href={`/models/${modelId}/sources`} className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1">
            All manual changes <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

type Actions = ReturnType<typeof useManualActions>;

/**
 * The user's changes and conflicts on one table or column, with lock toggles and Keep mine / Use source.
 * Shared by the canvas marker popover and the Properties panel; `testPrefix` keeps test ids unique when both show.
 */
function ManualChangesList({ mark, entityId, attributeId, label, a, testPrefix = "" }: { mark: ManualMark; entityId: number; attributeId?: number; label: string; a: Actions; testPrefix?: string }) {
  const tableLocked = mark.entries.length > 0 && mark.entries.every((e) => e.locked);
  const openConflicts = [...mark.conflicts.filter((c) => c.status === "open"), ...mark.conflicts.filter((c) => c.status !== "open")];
  return (
    <>
      <div className="flex items-center gap-2 px-3 py-2 border-b">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-[12.5px]">Your changes · <span className="font-mono">{label}</span></div>
          <div className="text-[11px] text-muted-foreground">{tableLocked ? "Locked: your changes win when a source disagrees." : "Some changes are unlocked: the sources decide for those."}</div>
        </div>
        {!attributeId && mark.entries.length > 0 && (
          <button
            className={`h-6 px-1.5 rounded-[2px] border text-[11px] inline-flex items-center gap-1 shrink-0 disabled:opacity-40 ${tableLocked ? "border-primary/50 text-primary bg-primary/5" : "text-muted-foreground hover:text-foreground"}`}
            disabled={a.busy}
            onClick={() => a.lockMany(!tableLocked, entityId)}
            data-testid={`${testPrefix}button-manual-lock-table-${entityId}`}
            title={tableLocked ? "Unlock: let the sources decide for this table" : "Lock: your changes to this table win"}
          >
            {tableLocked ? <Lock className="w-3 h-3" /> : <LockOpen className="w-3 h-3" />}
            {tableLocked ? "Mine wins" : "Lock all"}
          </button>
        )}
      </div>
      {openConflicts.length > 0 && (
        <div className="p-2 space-y-1 border-b">
          {openConflicts.map((c) => <ConflictLine key={c.id} c={c} a={a} testPrefix={testPrefix} />)}
        </div>
      )}
      <div className="max-h-48 overflow-auto">
        {mark.entries.map((e) => (
          <div key={e.id} className="flex items-center gap-2 px-3 py-1 border-b last:border-b-0" data-testid={`${testPrefix}manual-mark-change-${e.id}`}>
            <span className="flex-1 min-w-0 truncate" title={e.summary}>{e.summary}</span>
            <button
              className={`h-5 px-1 rounded-[2px] border text-[10.5px] inline-flex items-center gap-1 shrink-0 disabled:opacity-40 ${e.locked ? "border-primary/50 text-primary" : "text-muted-foreground hover:text-foreground"}`}
              disabled={a.busy}
              onClick={() => a.lock(e.id, !e.locked)}
              title={e.locked ? "Locked: your change wins. Click to let the sources decide." : "Unlocked: the sources decide. Click to make your change win."}
              data-testid={`${testPrefix}button-manual-mark-lock-${e.id}`}
            >
              {e.locked ? <Lock className="w-2.5 h-2.5" /> : <LockOpen className="w-2.5 h-2.5" />}
              {e.locked ? "Locked" : "Unlocked"}
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

/** "Your changes" section for the Properties panel: the selected table's or column's manual changes and conflicts. */
export function ManualChangesSection({ entityId, attributeId, label }: { entityId: number; attributeId?: number; label: string }) {
  const { modelId, manual } = useWb();
  const a = useManualActions(modelId);
  const mark = attributeId ? manual.byAttr.get(attributeId) : manual.byEntity.get(entityId);
  if (!mark || (mark.entries.length === 0 && mark.conflicts.length === 0)) return null;
  const amber = mark.open > 0;
  return (
    <div className="pt-2" data-testid={attributeId ? `prop-manual-attr-${attributeId}` : `prop-manual-entity-${entityId}`}>
      <div className="eyebrow mb-1 flex items-center gap-1">
        {mark.locked ? <Lock className="w-3 h-3" /> : <LockOpen className="w-3 h-3" />}
        Your changes
        {amber && <span className="normal-case tracking-normal font-mono" style={{ color: AMBER }}>· {mark.open} to review</span>}
      </div>
      <div className="border rounded-[2px] bg-card text-[12px]" style={amber ? { borderColor: AMBER } : undefined}>
        <ManualChangesList mark={mark} entityId={entityId} attributeId={attributeId} label={label} a={a} testPrefix="prop-" />
        <div className="px-3 py-1 border-t bg-secondary/30">
          <Link href={`/models/${modelId}/sources`} className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1">
            All manual changes <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
      </div>
    </div>
  );
}

/** Small lock (amber with a count when a source disagrees) for an explorer row. */
export function ManualRowBadge({ mark, entityId, selected }: { mark: ManualMark; entityId: number; selected: boolean }) {
  const amber = mark.open > 0;
  const Icon = mark.locked ? Lock : LockOpen;
  const tip = amber
    ? `${mark.open} ${mark.open === 1 ? "source disagrees" : "sources disagree"} with your change. Select to choose.`
    : `You changed this yourself${mark.locked ? " (locked: your change wins)" : " (unlocked: the sources decide)"}.`;
  return (
    <span
      className="inline-flex items-center gap-0.5 font-mono text-[9.5px] shrink-0"
      style={{ color: amber ? AMBER : selected ? undefined : "hsl(var(--primary))" }}
      title={tip}
      data-testid={`tree-manual-${entityId}`}
      data-state-amber={amber ? "true" : "false"}
    >
      <Icon className="w-2.5 h-2.5" />
      {amber && mark.open}
    </span>
  );
}
