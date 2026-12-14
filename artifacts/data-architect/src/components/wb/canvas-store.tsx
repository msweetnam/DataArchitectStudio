import { createContext, useContext, useRef, useSyncExternalStore } from "react";
import type { Finding } from "@workspace/api-client-react";
import type { Selection } from "./ctx";
import type { ManualMark, ManualMarks } from "./manual-marks";
import { EMPTY_MARKS } from "./manual-marks";
import type { Drift, DriftHit } from "./drift";
import { EMPTY_DRIFT } from "./drift";

/**
 * State the diagram's tables, columns and lines read. It lives in a small external store instead of React context,
 * so each table or column re-renders only when the slice it reads changes (its own selection, findings, markers),
 * not whenever anything on the workbench changes.
 */
export type CanvasState = {
  modelId: number;
  isPhysical: boolean;
  selection: Selection;
  findingsByEntity: Map<number, Finding[]>;
  findingsByAttr: Map<number, Finding[]>;
  manual: ManualMarks;
  drift: Drift;
  /** Tables whose full column list is shown (past the column cap). Kept while the diagram is open. */
  expanded: ReadonlySet<number>;
};

/** Stable actions for the canvas; the object never changes identity. */
export type CanvasActions = {
  select: (s: Selection) => void;
  addAttribute: (entityId: number, columnCount: number) => void;
  openCompare: (physicalDiagramId: number, entityId: number) => void;
  toggleExpanded: (entityId: number) => void;
};

export type CanvasStore = {
  get: () => CanvasState;
  set: (patch: Partial<CanvasState>) => void;
  subscribe: (fn: () => void) => () => void;
};

export function createCanvasStore(initial: Partial<CanvasState> = {}): CanvasStore {
  let state: CanvasState = {
    modelId: 0,
    isPhysical: false,
    selection: null,
    findingsByEntity: new Map(),
    findingsByAttr: new Map(),
    manual: EMPTY_MARKS,
    drift: EMPTY_DRIFT,
    expanded: new Set(),
    ...initial,
  };
  const subs = new Set<() => void>();
  return {
    get: () => state,
    set: (patch) => {
      let changed = false;
      for (const k of Object.keys(patch) as (keyof CanvasState)[]) if (patch[k] !== state[k]) changed = true;
      if (!changed) return;
      state = { ...state, ...patch };
      subs.forEach((fn) => fn());
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

export const CanvasStoreContext = createContext<CanvasStore | null>(null);
export const CanvasActionsContext = createContext<CanvasActions | null>(null);

export function useCanvasActions() {
  const a = useContext(CanvasActionsContext);
  if (!a) throw new Error("no canvas");
  return a;
}

/** Read a slice of the canvas state; the component re-renders only when the slice changes (by `eq`). */
export function useCanvas<T>(sel: (s: CanvasState) => T, eq: (a: T, b: T) => boolean = Object.is): T {
  const store = useContext(CanvasStoreContext);
  if (!store) throw new Error("no canvas");
  const last = useRef<{ s: CanvasState; sel: (s: CanvasState) => T; v: T } | null>(null);
  const get = () => {
    const s = store.get();
    const l = last.current;
    if (l && l.s === s && l.sel === sel) return l.v;
    const v = sel(s);
    const keep = l && eq(l.v, v);
    last.current = { s, sel, v: keep ? l.v : v };
    return last.current.v;
  };
  return useSyncExternalStore(store.subscribe, get, get);
}

/** Same items in the same order (items compared by identity). */
export function sameList<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function sameMark(a: ManualMark | undefined, b: ManualMark | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.locked === b.locked && a.open === b.open && sameList(a.entries, b.entries) && sameList(a.conflicts, b.conflicts) && sameList(a.replaced, b.replaced);
}

export function sameHits(a: DriftHit[] | undefined, b: DriftHit[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((h, i) => {
    const o = b[i]!;
    return h.entityId === o.entityId && h.target.physicalDiagramId === o.target.physicalDiagramId && h.target.title === o.target.title && h.target.short === o.target.short && sameList(h.items, o.items);
  });
}
