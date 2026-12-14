import { Router, type IRouter, type Request, type Response } from "express";
import {
  GetDesignResponse,
  StartDesignBody,
  StartDesignResponse,
  CancelDesignResponse,
  ReviseDesignAssumptionBody,
  ApplyDesignProposalResponse,
  UndoDesignUpdateResponse,
  SetSwapTypesBody,
  SetSwapTypesResponse,
  SetTableLineageBody,
  SetColumnLineageBody,
  TraceAttributeResponse,
  ListManualChangesResponse,
  LockManualChangesBody,
  LockManualChangeBody,
} from "@workspace/api-zod";
import { db, modelsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { acceptUpdate, undoUpdate } from "../lib/design/updates";
import { listManual, setManualLocked, setManualLockedMany, keepMine, useSource } from "../lib/design/manual";
import { DesignError, startDesign, cancelDesign, reviseAssumption, applyProposal, dismissProposal } from "../lib/design/run";
import { setSwapTypes } from "../lib/design/swap";
import { getDesign, setTableLineage, setColumnLineage, traceAttribute } from "../lib/design/store";
import { logger } from "../lib/logger";
import { body, fail, intParam } from "./util";

const router: IRouter = Router();

const handle =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof DesignError) return fail(res, err.status, err.message);
      throw err;
    }
  };

async function modelExists(id: number | null) {
  if (!id) return false;
  const [m] = await db.select({ id: modelsTable.id }).from(modelsTable).where(eq(modelsTable.id, id));
  return !!m;
}

router.get(
  "/models/:modelId/design",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!(await modelExists(id))) return fail(res, 404, "Model not found");
    res.json(GetDesignResponse.parse(await getDesign(id!)));
  }),
);

router.post(
  "/models/:modelId/design",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!(await modelExists(id))) return fail(res, 404, "Model not found");
    const input = body(StartDesignBody, req, res);
    if (!input) return;
    await startDesign(id!, { instructions: input.instructions, replace: input.replace, update: input.update, style: input.style });
    res.status(202).json(StartDesignResponse.parse(await getDesign(id!)));
  }),
);

router.post(
  "/models/:modelId/design/cancel",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!(await modelExists(id))) return fail(res, 404, "Model not found");
    await cancelDesign(id!);
    res.json(CancelDesignResponse.parse(await getDesign(id!)));
  }),
);

router.post(
  "/design-assumptions/:assumptionId/revise",
  handle(async (req, res) => {
    const id = intParam(req, "assumptionId");
    if (!id) return fail(res, 404, "Assumption not found");
    const input = body(ReviseDesignAssumptionBody, req, res);
    if (!input) return;
    const r = await reviseAssumption(id, input.instead?.trim() || null);
    void r.run().catch((err) => logger.error({ err, assumptionId: id }, "revision crashed"));
    res.status(202).end();
  }),
);

router.post(
  "/design-proposals/:proposalId/apply",
  handle(async (req, res) => {
    const id = intParam(req, "proposalId");
    if (!id) return fail(res, 404, "Proposal not found");
    const r = await applyProposal(id);
    res.json(ApplyDesignProposalResponse.parse({ changes: r.changes, errors: r.errors }));
  }),
);

router.post(
  "/design-proposals/:proposalId/dismiss",
  handle(async (req, res) => {
    const id = intParam(req, "proposalId");
    if (!id) return fail(res, 404, "Proposal not found");
    await dismissProposal(id);
    res.status(204).end();
  }),
);

router.post(
  "/design-proposals/:proposalId/accept",
  handle(async (req, res) => {
    const id = intParam(req, "proposalId");
    if (!id) return fail(res, 404, "Update not found");
    await acceptUpdate(id);
    res.status(204).end();
  }),
);

router.post(
  "/design-proposals/:proposalId/undo",
  handle(async (req, res) => {
    const id = intParam(req, "proposalId");
    if (!id) return fail(res, 404, "Update not found");
    const r = await undoUpdate(id);
    res.json(UndoDesignUpdateResponse.parse({ changes: r.changes, errors: r.errors }));
  }),
);

router.post(
  "/design-proposals/:proposalId/swap-types",
  handle(async (req, res) => {
    const id = intParam(req, "proposalId");
    if (!id) return fail(res, 404, "Update not found");
    const input = body(SetSwapTypesBody, req, res);
    if (!input) return;
    const r = await setSwapTypes(id, input.choice);
    res.json(SetSwapTypesResponse.parse({ changed: r.changed, skipped: r.skipped }));
  }),
);

const manualView = async (res: Response, modelId: number) => {
  res.json(ListManualChangesResponse.parse(await listManual(modelId)));
};

router.get(
  "/models/:modelId/manual-changes",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!(await modelExists(id))) return fail(res, 404, "Model not found");
    await manualView(res, id!);
  }),
);

router.post(
  "/models/:modelId/manual-changes/lock",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!(await modelExists(id))) return fail(res, 404, "Model not found");
    const input = body(LockManualChangesBody, req, res);
    if (!input) return;
    await setManualLockedMany(id!, input.locked, input.entityId ?? null);
    await manualView(res, id!);
  }),
);

router.post(
  "/manual-changes/:manualChangeId/lock",
  handle(async (req, res) => {
    const id = intParam(req, "manualChangeId");
    if (!id) return fail(res, 404, "Manual change not found");
    const input = body(LockManualChangeBody, req, res);
    if (!input) return;
    await manualView(res, await setManualLocked(id, input.locked));
  }),
);

router.post(
  "/manual-conflicts/:conflictId/keep",
  handle(async (req, res) => {
    const id = intParam(req, "conflictId");
    if (!id) return fail(res, 404, "Conflict not found");
    await manualView(res, await keepMine(id));
  }),
);

router.post(
  "/manual-conflicts/:conflictId/use-source",
  handle(async (req, res) => {
    const id = intParam(req, "conflictId");
    if (!id) return fail(res, 404, "Conflict not found");
    await manualView(res, await useSource(id));
  }),
);

router.put(
  "/entities/:entityId/lineage",
  handle(async (req, res) => {
    const id = intParam(req, "entityId");
    if (!id) return fail(res, 404, "Table not found");
    const input = body(SetTableLineageBody, req, res);
    if (!input) return;
    await setTableLineage(id, input);
    res.status(204).end();
  }),
);

router.put(
  "/attributes/:attributeId/lineage",
  handle(async (req, res) => {
    const id = intParam(req, "attributeId");
    if (!id) return fail(res, 404, "Column not found");
    const input = body(SetColumnLineageBody, req, res);
    if (!input) return;
    await setColumnLineage(id, input);
    res.status(204).end();
  }),
);

router.get(
  "/attributes/:attributeId/trace",
  handle(async (req, res) => {
    const id = intParam(req, "attributeId");
    if (!id) return fail(res, 404, "Column not found");
    res.json(TraceAttributeResponse.parse(await traceAttribute(id)));
  }),
);

export default router;
