import { Router, type IRouter, type Request, type Response } from "express";
import {
  ListDemandResponse,
  AddDemandResponse,
  GetSourceScriptResponse,
  UpdateDemandItemBody,
  MergeDemandItemsBody,
  SplitDemandItemBody,
  SplitDemandItemResponse,
  UpdateDemandBindingBody,
  SetSourceTakeoverBody,
} from "@workspace/api-zod";
import { db, modelsTable, sourceFilesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { AiNotConfiguredError } from "../lib/ai";
import { SourceError } from "../lib/sources/store";
import { collectBytes, demandKindSupported, readDemand, DEMAND_EXTENSIONS } from "../lib/demand/read";
import {
  addDemand,
  getDemand,
  removeDemandFile,
  restoreDemandFile,
  updateItem,
  mergeItems,
  splitItem,
  setBinding,
  setTakeover,
  demandScript,
  knownFieldNames,
} from "../lib/demand/store";
import { afterSourcesChanged } from "../lib/design/hooks";
import { clearSwapBlocks } from "../lib/design/swap";
import { body, fail, intParam } from "./util";

const router: IRouter = Router();

const handle =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof SourceError) return fail(res, err.status, err.message);
      if (err instanceof AiNotConfiguredError) return fail(res, 400, `${err.message} Reports, screenshots and documents are read by the AI; SQL and BI report definitions are not.`);
      if (err instanceof Error && err.name === "AbortError") return;
      throw err;
    }
  };

router.get(
  "/models/:modelId/demand",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!id) return fail(res, 404, "Model not found");
    const [m] = await db.select({ id: modelsTable.id }).from(modelsTable).where(eq(modelsTable.id, id));
    if (!m) return fail(res, 404, "Model not found");
    res.json(ListDemandResponse.parse(await getDemand(id)));
  }),
);

router.post(
  "/models/:modelId/demand",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!id) return fail(res, 404, "Model not found");
    const fileName = typeof req.query["fileName"] === "string" ? req.query["fileName"].trim() : "";
    if (!fileName) return fail(res, 400, "fileName is required");
    if (!demandKindSupported(fileName)) {
      req.resume();
      return fail(res, 400, `${fileName}: this kind of file cannot be read as demand. Use ${DEMAND_EXTENSIONS.map((e) => `.${e}`).join(", ")}.`);
    }
    const [m] = await db.select({ id: modelsTable.id }).from(modelsTable).where(eq(modelsTable.id, id));
    if (!m) {
      req.resume();
      return fail(res, 404, "Model not found");
    }
    const tb = Number(req.query["totalBytes"]);
    const { buf, seen } = await collectBytes(req);
    // stop the AI if the browser goes away (the user cancelled)
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const result = await readDemand(buf, fileName, {
      knownFields: await knownFieldNames(id),
      total: Number.isFinite(tb) && tb > seen ? tb : seen,
      abortSignal: abort.signal,
    });
    if (abort.signal.aborted) return;
    const added = await addDemand(id, fileName, result);
    await afterSourcesChanged(id);
    req.log.info({ modelId: id, demandFileId: added.demandFileId, kind: result.kind, readBy: result.readBy, items: result.items.length }, "demand added");
    res.status(201).json(AddDemandResponse.parse(added));
  }),
);

router.delete(
  "/demand-files/:demandFileId",
  handle(async (req, res) => {
    const id = intParam(req, "demandFileId");
    if (!id) return fail(res, 404, "Demand file not found");
    await afterSourcesChanged(await removeDemandFile(id));
    res.status(204).end();
  }),
);

router.post(
  "/demand-files/:demandFileId/restore",
  handle(async (req, res) => {
    const id = intParam(req, "demandFileId");
    if (!id) return fail(res, 404, "Demand file not found");
    await afterSourcesChanged(await restoreDemandFile(id));
    res.status(204).end();
  }),
);

router.patch(
  "/demand-items/:itemId",
  handle(async (req, res) => {
    const id = intParam(req, "itemId");
    if (!id) return fail(res, 404, "Demand item not found");
    const input = body(UpdateDemandItemBody, req, res);
    if (!input) return;
    await updateItem(id, input);
    res.status(204).end();
  }),
);

router.post(
  "/demand-items/:itemId/merge",
  handle(async (req, res) => {
    const id = intParam(req, "itemId");
    if (!id) return fail(res, 404, "Demand item not found");
    const input = body(MergeDemandItemsBody, req, res);
    if (!input) return;
    await mergeItems(id, input.itemIds);
    res.status(204).end();
  }),
);

router.post(
  "/demand-items/:itemId/split",
  handle(async (req, res) => {
    const id = intParam(req, "itemId");
    if (!id) return fail(res, 404, "Demand item not found");
    const input = body(SplitDemandItemBody, req, res);
    if (!input) return;
    const { newItemId } = await splitItem(id, input.refIds, input.name);
    res.status(201).json(SplitDemandItemResponse.parse({ id: newItemId }));
  }),
);

router.patch(
  "/demand-bindings/:bindingId",
  handle(async (req, res) => {
    const id = intParam(req, "bindingId");
    if (!id) return fail(res, 404, "Binding not found");
    const input = body(UpdateDemandBindingBody, req, res);
    if (!input) return;
    await setBinding(id, input);
    res.status(204).end();
  }),
);

router.put(
  "/source-tables/:tableId/takeover",
  handle(async (req, res) => {
    const id = intParam(req, "tableId");
    if (!id) return fail(res, 404, "Source table not found");
    const input = body(SetSourceTakeoverBody, req, res);
    if (!input) return;
    const modelId = await setTakeover(id, input.useReal);
    if (input.useReal) await clearSwapBlocks(id);
    // the logical model's lineage moves to the real file (or back to the table built from demand)
    await afterSourcesChanged(modelId);
    res.status(204).end();
  }),
);

router.get(
  "/sources/:sourceId/script",
  handle(async (req, res) => {
    const id = intParam(req, "sourceId");
    if (!id) return fail(res, 404, "Source not found");
    const script = await demandScript(id);
    const [f] = await db.select({ fileName: sourceFilesTable.fileName }).from(sourceFilesTable).where(eq(sourceFilesTable.id, id));
    res.json(GetSourceScriptResponse.parse({ fileName: f!.fileName, script }));
  }),
);

export default router;
