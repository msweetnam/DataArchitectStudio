import { Router, type IRouter, type Request, type Response } from "express";
import {
  CompareDiagramResponse,
  SetCompareIgnoredBody,
  SetCompareIgnoredResponse,
  SetComparePairBody,
  SetComparePairResponse,
  PreviewComparePushBody,
  PreviewComparePushResponse,
  ApplyComparePushBody,
  ApplyComparePushResponse,
  PullCompareChangesBody,
  PullCompareChangesResponse,
  UndoCompareBatchBody,
  UndoCompareBatchResponse,
  UpdatePhysicalFromLogicalResponse,
  StartComparePushPlanBody,
  StartComparePushPlanResponse,
} from "@workspace/api-zod";
import { getDiagramRow, serializeChange } from "../lib/modelStore";
import { compareDiagrams, setIgnored, setPair, CompareError } from "../lib/compare";
import { pushPreview, pushApply, pull, undoBatch, startUpdateFromLogical, UpdateBusyError, type SyncResult } from "../lib/sync";
import type { AiOp } from "../lib/architect";
import { loadTarget } from "../lib/architect";
import { AiNotConfiguredError, describeAiError } from "../lib/ai";
import { body, fail, intParam } from "./util";
import { startPushPlan } from "../lib/pushJob";
import { serializeJob } from "../lib/jobs/engine";

const router: IRouter = Router();

async function payload(id: number) {
  const { ctx, items } = await compareDiagrams(id);
  const target = ctx.physicalRow.targetId ? await loadTarget(ctx.physicalRow.targetId) : null;
  return {
    logicalDiagramId: ctx.logicalRow.id,
    physicalDiagramId: ctx.physicalRow.id,
    logicalName: ctx.logicalRow.name,
    physicalName: ctx.physicalRow.name,
    targetName: target?.name ?? null,
    lastSyncedAt: ctx.baseline,
    items,
  };
}

function syncJson(r: SyncResult) {
  return { diagramId: r.diagramId, changes: r.changes.map((c) => serializeChange(c)), errors: r.errors };
}

/** Resolve the diagram id and run the handler; compare errors become 400s. */
function handle(fn: (id: number, req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    const id = intParam(req, "diagramId");
    const row = id ? await getDiagramRow(id) : null;
    if (!id || !row) return fail(res, 404, "Diagram not found");
    if (row.status === "updating" && req.method !== "GET") return fail(res, 409, "The architect is updating this physical model from the logical model. Try again when it finishes.");
    try {
      await fn(id, req, res);
    } catch (err) {
      if (err instanceof CompareError) return fail(res, 400, err.message);
      if (err instanceof UpdateBusyError) return fail(res, 409, err.message);
      req.log.error({ err }, "Compare request failed");
      fail(res, err instanceof AiNotConfiguredError ? 400 : 500, describeAiError(err));
    }
  };
}

router.get(
  "/diagrams/:diagramId/compare",
  handle(async (id, _req, res) => {
    res.json(CompareDiagramResponse.parse(await payload(id)));
  }),
);

router.post(
  "/diagrams/:diagramId/compare/ignore",
  handle(async (id, req, res) => {
    const input = body(SetCompareIgnoredBody, req, res);
    if (!input) return;
    await setIgnored(id, input.keys, input.ignored);
    res.json(SetCompareIgnoredResponse.parse(await payload(id)));
  }),
);

router.post(
  "/diagrams/:diagramId/compare/pair",
  handle(async (id, req, res) => {
    const input = body(SetComparePairBody, req, res);
    if (!input) return;
    await setPair(id, input);
    res.json(SetComparePairResponse.parse(await payload(id)));
  }),
);

router.post(
  "/diagrams/:diagramId/update-from-logical",
  handle(async (id, _req, res) => {
    res.json(UpdatePhysicalFromLogicalResponse.parse(await startUpdateFromLogical(id)));
  }),
);

router.post(
  "/diagrams/:diagramId/compare/push-preview",
  handle(async (id, req, res) => {
    const input = body(PreviewComparePushBody, req, res);
    if (!input) return;
    if (!input.keys.length) return fail(res, 400, "Select at least one difference to push.");
    res.json(PreviewComparePushResponse.parse(await pushPreview(id, input.keys)));
  }),
);

router.post(
  "/diagrams/:diagramId/compare/push-plan",
  handle(async (id, req, res) => {
    const input = body(StartComparePushPlanBody, req, res);
    if (!input) return;
    if (!input.keys.length) return fail(res, 400, "Select at least one difference to push.");
    const job = await startPushPlan(id, input.keys);
    res.status(202).json(StartComparePushPlanResponse.parse(await serializeJob(job)));
  }),
);

router.post(
  "/diagrams/:diagramId/compare/push-apply",
  handle(async (id, req, res) => {
    const input = body(ApplyComparePushBody, req, res);
    if (!input) return;
    const r = await pushApply(id, {
      keys: input.keys,
      operations: input.operations.map((o) => o.op as unknown as AiOp),
      decisions: input.decisions.map((d) => ({ ...d, practice: d.practice ?? null })),
      findings: input.findings.map((f) => ({ ...f, suggestion: f.suggestion ?? undefined })),
      reply: input.reply,
    });
    res.json(ApplyComparePushResponse.parse(syncJson(r)));
  }),
);

router.post(
  "/diagrams/:diagramId/compare/pull",
  handle(async (id, req, res) => {
    const input = body(PullCompareChangesBody, req, res);
    if (!input) return;
    if (!input.keys.length) return fail(res, 400, "Select at least one difference to pull.");
    res.json(PullCompareChangesResponse.parse(syncJson(await pull(id, input.keys))));
  }),
);

router.post(
  "/diagrams/:diagramId/compare/undo",
  handle(async (id, req, res) => {
    const input = body(UndoCompareBatchBody, req, res);
    if (!input) return;
    res.json(UndoCompareBatchResponse.parse(syncJson(await undoBatch(id, input.changeIds))));
  }),
);

export default router;
