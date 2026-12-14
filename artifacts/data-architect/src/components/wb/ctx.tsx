import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useCreateEntity,
  useUpdateEntity,
  useDeleteEntity,
  useCreateAttribute,
  useUpdateAttribute,
  useDeleteAttribute,
  useCreateRelationship,
  useUpdateRelationship,
  useDeleteRelationship,
  useReviewDiagramChanges,
  useCreateConstraint,
  useUpdateConstraint,
  useDeleteConstraint,
  useCreateDomain,
  useUpdateDomain,
  useDeleteDomain,
  useCreateSubmodel,
  useUpdateSubmodel,
  useDeleteSubmodel,
  useCreateView,
  useUpdateView,
  useDeleteView,
  useExpandView,
  getGetDiagramQueryKey,
  getGetDesignQueryKey,
  getListDiagramChangesQueryKey,
  getListDiagramFindingsQueryKey,
  getListArchitectMessagesQueryKey,
  getListDiagramDecisionsQueryKey,
  getListTransformationsQueryKey,
  getGetModelQueryKey,
  getListManualChangesQueryKey,
} from "@workspace/api-client-react";
import type { ManualMarks } from "./manual-marks";
import type {
  Finding,
  EntityInput,
  EntityUpdate,
  AttributeInput,
  AttributeUpdate,
  RelationshipInput,
  RelationshipUpdate,
  ConstraintInput,
  ConstraintUpdate,
  DomainInput,
  DomainUpdate,
  Domain,
  Submodel,
  SubmodelInput,
  SubmodelUpdate,
  View,
  ViewInput,
  ViewUpdate,
  ViewExpandInput,
  ViewExpandResult,
} from "@workspace/api-client-react";

import type { Drift } from "./drift";

/** A drop target in the explorer: a submodel id, the main diagram, or a view ("v" + id). */
export type DropKey = number | "main" | `v${number}`;

export type Selection =
  | { type: "entity"; id: number }
  | { type: "attribute"; id: number; entityId: number }
  | { type: "relationship"; id: number }
  | null;

/** Sends an instruction to the architect chat; resolves with the change summaries it applied. */
export type AskArchitect = (content: string, focusEntityIds: number[]) => Promise<string[]>;

export type WbCtx = {
  diagramId: number;
  isPhysical: boolean;
  selection: Selection;
  select: (s: Selection) => void;
  findingsByEntity: Map<number, Finding[]>;
  findingsByAttr: Map<number, Finding[]>;
  /** The user's own changes by table / column (logical diagrams only). */
  manual: ManualMarks;
  ops: ReturnType<typeof useDiagramOps>;
  confirm: (message: string, action: () => void) => void;
  focusEntity: (id: number) => void;
  typeSuggestions: string[];
  /** Platform family of a physical diagram's target (e.g. "postgres", "fabric", "redshift"); null for logical diagrams. */
  targetFamily: string | null;
  modelId: number;
  domains: Domain[];
  submodels: Submodel[];
  activeSubmodel: Submodel | null;
  setActiveSubmodel: (id: number | null) => void;
  /** Views of this diagram (any tables of this one model, in any number of views). */
  views: View[];
  activeView: View | null;
  setActiveView: (id: number | null) => void;
  /** Short name of the model this diagram is (e.g. "Logical model", "Physical · Snowflake"), used to say which model a view belongs to. */
  modelLabel: string;
  /** Add tables to a view (drop, menu or selection bar). */
  addToView: (viewId: number, entityIds: number[]) => void;
  /** Create a view (optionally nested) holding these tables, and open it. */
  newView: (parentId: number | null, entityIds: number[]) => void;
  /** Add related tables, or medallion feeder tables, to a view. */
  expandView: (viewId: number, mode: "related" | "feeders", entityIds?: number[]) => void;
  medallion: boolean;
  openDomain: (id: number | "new") => void;
  /** Entities selected on the canvas (lasso / Shift-drag, Ctrl-click). */
  selectedIds: number[];
  /** Every selected table, however it was selected (canvas, lasso, explorer, properties or findings links). */
  selectedTables: number[];
  /** Replace the canvas selection. */
  selectNodes: (ids: number[]) => void;
  /** Drop tables on a submodel (null = main diagram). Dropping on a parent of the open submodel removes them from it. */
  dropOnSubmodel: (targetId: number | null, entityIds: number[]) => void;
  /** Open the copy-to-diagram dialog for these tables. */
  copyToDiagram: (entityIds: number[]) => void;
  /** Delete the current canvas selection (asks first). */
  deleteSelected: () => void;
  /** Explorer row currently under a dragged canvas selection. */
  dropHover: DropKey | null;
  /** Filled in by the architect panel once it mounts. */
  askArchitect: { current: AskArchitect | null };
  architectBusy: boolean;
  setArchitectBusy: (b: boolean) => void;
  /** Real logical↔physical differences indexed by table/column on this canvas. */
  drift: Drift;
  /** Open Compare for a physical diagram, filtered to one table of the current canvas. */
  openCompare: (physicalDiagramId: number, entityId: number) => void;
};

/** Error message from an API client error, falling back to a generic text. */
export function apiError(e: unknown, fallback = "The change could not be saved."): string {
  const d = (e as { data?: { error?: string } })?.data;
  if (isNetworkError(e)) return "Could not reach the server. It may be restarting; try again in a few seconds.";
  return d?.error ?? (e instanceof Error && e.message ? e.message : fallback);
}

/** fetch() rejects with a TypeError when the request never got a response (server down or restarting). */
export function isNetworkError(e: unknown): boolean {
  return e instanceof TypeError && /fetch|network|load failed/i.test(e.message);
}

export const WorkbenchContext = createContext<WbCtx | null>(null);
export function useWb() {
  const c = useContext(WorkbenchContext);
  if (!c) throw new Error("no workbench");
  return c;
}

export function useInvalidateDiagram(diagramId: number, modelId?: number) {
  const qc = useQueryClient();
  return useCallback(() => {
    qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
    qc.invalidateQueries({ queryKey: getListDiagramChangesQueryKey(diagramId) });
    qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(diagramId) });
    qc.invalidateQueries({ queryKey: getListTransformationsQueryKey(diagramId) });
    qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === "string" && (q.queryKey[0] as string).startsWith(`/api/diagrams/${diagramId}/output`) });
    if (modelId) {
      qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
      qc.invalidateQueries({ queryKey: getGetDesignQueryKey(modelId) });
      qc.invalidateQueries({ queryKey: getListManualChangesQueryKey(modelId) });
    }
    qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === "string" && /^\/api\/attributes\/\d+\/trace/.test(q.queryKey[0] as string) });
  }, [qc, diagramId, modelId]);
}

/** Debounced live review: 4s after the last user edit, ask the architect to review. */
export function useLiveReview(diagramId: number, enabled: boolean) {
  const qc = useQueryClient();
  const review = useReviewDiagramChanges();
  const mutateRef = useRef(review.mutate);
  mutateRef.current = review.mutate;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = useRef(false);
  const [armed, setArmed] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const fire = useCallback(() => {
    if (running.current) {
      timer.current = setTimeout(fire, 2000);
      return;
    }
    setArmed(false);
    running.current = true;
    mutateRef.current(
      { diagramId },
      {
        // a review that could not run is reported (the edits stay unreviewed and are picked up by the next review)
        onSuccess: (r) => setFailure(r.error ?? null),
        onError: (e) => setFailure(apiError(e, "The architect could not review your edit.")),
        onSettled: () => {
          running.current = false;
          qc.invalidateQueries({ queryKey: getListArchitectMessagesQueryKey(diagramId) });
          qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(diagramId) });
          qc.invalidateQueries({ queryKey: getListDiagramDecisionsQueryKey(diagramId) });
          qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
          qc.invalidateQueries({ queryKey: getListDiagramChangesQueryKey(diagramId) });
        },
      },
    );
  }, [diagramId, qc]);

  const touch = useCallback(() => {
    if (!enabledRef.current) return;
    if (timer.current) clearTimeout(timer.current);
    setArmed(true);
    timer.current = setTimeout(fire, 4000);
  }, [fire]);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, [diagramId]);

  return { touch, armed, reviewing: review.isPending, error: review.isError, failure, retry: fire, clearFailure: () => setFailure(null) };
}

export function useDiagramOps(diagramId: number, invalidate: () => void, onEdit: () => void, onError: (message: string) => void) {
  const ce = useCreateEntity();
  const ue = useUpdateEntity();
  const de = useDeleteEntity();
  const ca = useCreateAttribute();
  const ua = useUpdateAttribute();
  const da = useDeleteAttribute();
  const cr = useCreateRelationship();
  const ur = useUpdateRelationship();
  const dr = useDeleteRelationship();
  const ck = useCreateConstraint();
  const uk = useUpdateConstraint();
  const dk = useDeleteConstraint();
  const cd = useCreateDomain();
  const ud = useUpdateDomain();
  const dd = useDeleteDomain();
  const cs = useCreateSubmodel();
  const us = useUpdateSubmodel();
  const ds = useDeleteSubmodel();
  const cv = useCreateView();
  const uv = useUpdateView();
  const dv = useDeleteView();
  const xv = useExpandView();
  const qc = useQueryClient();
  const r = useRef({ ce, ue, de, ca, ua, da, cr, ur, dr, ck, uk, dk, cd, ud, dd, cs, us, ds, cv, uv, dv, xv, qc });
  r.current = { ce, ue, de, ca, ua, da, cr, ur, dr, ck, uk, dk, cd, ud, dd, cs, us, ds, cv, uv, dv, xv, qc };
  const cbs = useRef({ invalidate, onEdit, onError });
  cbs.current = { invalidate, onEdit, onError };
  const done = useCallback(<T,>(after?: (v: T) => void, review = true) => ({
    onSuccess: (v: T) => {
      cbs.current.invalidate();
      if (review) cbs.current.onEdit();
      after?.(v);
    },
    onError: (e: unknown) => {
      cbs.current.onError(apiError(e));
      cbs.current.invalidate();
    },
  }), []);
  const viewsChanged = useCallback(() => r.current.qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === "string" && /^\/api\/models\/\d+\/views$/.test(q.queryKey[0] as string) }), []);
  const pending = [ce, ue, de, ca, ua, da, cr, ur, dr, ck, uk, dk, cd, ud, dd, cs, us, ds, cv, uv, dv, xv].some((m) => m.isPending);
  // The operations read the latest mutations through refs, so they keep one identity per diagram: components that
  // only call them do not re-render on every workbench render.
  const fns = useMemo(() => ({
    createEntity: (data: EntityInput, after?: (id: number) => void) => r.current.ce.mutate({ diagramId, data }, done((e: { id: number }) => after?.(e.id))),
    updateEntity: (entityId: number, data: EntityUpdate) => r.current.ue.mutate({ entityId, data }, done()),
    deleteEntity: (entityId: number, after?: () => void) => r.current.de.mutate({ entityId }, done(() => after?.())),
    createAttribute: (entityId: number, data: AttributeInput, after?: (id: number) => void) => r.current.ca.mutate({ entityId, data }, done((a: { id: number }) => after?.(a.id))),
    updateAttribute: (attributeId: number, data: AttributeUpdate) => r.current.ua.mutate({ attributeId, data }, done()),
    deleteAttribute: (attributeId: number, after?: () => void) => r.current.da.mutate({ attributeId }, done(() => after?.())),
    createRelationship: (data: RelationshipInput, after?: (id: number) => void) => r.current.cr.mutate({ diagramId, data }, done((x: { id: number }) => after?.(x.id))),
    updateRelationship: (relationshipId: number, data: RelationshipUpdate) => r.current.ur.mutate({ relationshipId, data }, done()),
    deleteRelationship: (relationshipId: number, after?: () => void) => r.current.dr.mutate({ relationshipId }, done(() => after?.())),
    createConstraint: (entityId: number, data: ConstraintInput, after?: () => void) => r.current.ck.mutate({ entityId, data }, done(() => after?.())),
    updateConstraint: (constraintId: number, data: ConstraintUpdate) => r.current.uk.mutate({ constraintId, data }, done()),
    deleteConstraint: (constraintId: number) => r.current.dk.mutate({ constraintId }, done()),
    createDomain: (modelId: number, data: DomainInput, after?: (id: number) => void) => r.current.cd.mutate({ modelId, data }, done((x: { id: number }) => after?.(x.id), false)),
    updateDomain: (domainId: number, data: DomainUpdate, after?: () => void) => r.current.ud.mutate({ domainId, data }, done(() => after?.(), false)),
    deleteDomain: (domainId: number, after?: () => void) => r.current.dd.mutate({ domainId }, done(() => after?.(), false)),
    createSubmodel: (data: SubmodelInput, after?: (id: number) => void) => r.current.cs.mutate({ diagramId, data }, done((x: { id: number }) => after?.(x.id), false)),
    updateSubmodel: (submodelId: number, data: SubmodelUpdate, after?: () => void) => r.current.us.mutate({ submodelId, data }, done(() => after?.(), false)),
    deleteSubmodel: (submodelId: number, after?: () => void) => r.current.ds.mutate({ submodelId }, done(() => after?.(), false)),
    // views change the model page's view list too
    createView: (data: ViewInput, after?: (id: number) => void) => r.current.cv.mutate({ diagramId, data }, done((x: { id: number }) => { viewsChanged(); after?.(x.id); }, false)),
    updateView: (viewId: number, data: ViewUpdate, after?: () => void) => r.current.uv.mutate({ viewId, data }, done(() => { viewsChanged(); after?.(); }, false)),
    deleteView: (viewId: number, after?: () => void) => r.current.dv.mutate({ viewId }, done(() => { viewsChanged(); after?.(); }, false)),
    expandView: (viewId: number, data: ViewExpandInput, after?: (r: ViewExpandResult) => void) => r.current.xv.mutate({ viewId, data }, done((x: ViewExpandResult) => { viewsChanged(); after?.(x); }, false)),
  }), [diagramId, done]);
  return useMemo(() => ({ pending, ...fns }), [pending, fns]);
}

export const ROLE_COLOR: Record<string, string> = {
  entity: "222 47% 13%",
  fact: "11 88% 50%",
  dimension: "190 60% 30%",
  bridge: "262 35% 45%",
  reference: "38 85% 45%",
  staging: "222 12% 50%",
  associative: "152 35% 35%",
};
