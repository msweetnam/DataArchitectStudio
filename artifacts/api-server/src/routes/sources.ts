import { Router, type IRouter, type Request, type Response } from "express";
import {
  ListSourcesResponse,
  AddSourceResponse,
  RereadSourceResponse,
  GetSourceRemovePreviewResponse,
  CorrectSourceTableBody,
  CorrectSourceFieldBody,
  CreateSourceLinkBody,
  CreateSourceLinkResponse,
  SetSourceLinkStatusBody,
} from "@workspace/api-zod";
import { db, sourceFilesTable, sourceTablesTable } from "@workspace/db";
import { eq, count } from "drizzle-orm";
import { createHash } from "node:crypto";
import { readSource, kindFromName, rereadName } from "../lib/sources/read";
import {
  SourceError,
  addSource,
  getSources,
  rereadSource,
  removePreview,
  removeSource,
  restoreSource,
  correctTable,
  correctField,
  createUserLink,
  setLinkStatus,
  deleteUserLink,
  serializeFile,
} from "../lib/sources/store";
import { body, fail, intParam } from "./util";
import { afterSourcesChanged } from "../lib/design/hooks";

const router: IRouter = Router();

/** Run a handler, turning SourceError into its HTTP status. */
const handle =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof SourceError) return fail(res, err.status, err.message);
      throw err;
    }
  };

function uploadMeta(req: Request): { fileName: string; totalBytes: number | null } | null {
  const fileName = typeof req.query["fileName"] === "string" ? req.query["fileName"].trim() : "";
  if (!fileName) return null;
  const tb = Number(req.query["totalBytes"]);
  return { fileName, totalBytes: Number.isFinite(tb) && tb > 0 ? tb : null };
}

/** Pass the upload through while hashing it, so a file that did not change is not read into the model again. */
function hashing(chunks: AsyncIterable<Buffer>) {
  const h = createHash("sha256");
  const iter = (async function* () {
    for await (const c of chunks) {
      h.update(c);
      yield c;
    }
  })();
  return { iter, digest: () => h.digest("hex") };
}

async function keepSamples(modelId: number) {
  const v = await getSources(modelId);
  return v.keepSampleValues;
}

async function fileOut(id: number) {
  const [f] = await db.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, id));
  const [{ n }] = await db.select({ n: count() }).from(sourceTablesTable).where(eq(sourceTablesTable.sourceFileId, id));
  return serializeFile(f!, n);
}

router.get(
  "/models/:modelId/sources",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!id) return fail(res, 404, "Model not found");
    res.json(ListSourcesResponse.parse(await getSources(id)));
  }),
);

router.post(
  "/models/:modelId/sources",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!id) return fail(res, 404, "Model not found");
    const meta = uploadMeta(req);
    if (!meta) return fail(res, 400, "fileName is required");
    if (!kindFromName(meta.fileName) && /\.[a-z0-9]+$/i.test(meta.fileName)) {
      req.resume();
      return fail(res, 400, `${meta.fileName}: this kind of file cannot be read. Use CSV or other delimited text, Excel (.xlsx), DDL (.sql), JSON or XML.`);
    }
    const keep = await keepSamples(id);
    const up = hashing(req);
    const result = await readSource({ fileName: meta.fileName, chunks: up.iter, totalBytes: meta.totalBytes, keepSamples: keep });
    const fileId = await addSource(id, meta.fileName, result);
    await db.update(sourceFilesTable).set({ contentHash: up.digest() }).where(eq(sourceFilesTable.id, fileId));
    await afterSourcesChanged(id);
    req.log.info({ modelId: id, fileId, kind: result.kind, tables: result.tables.length, bytesRead: result.bytesRead, bytesTotal: result.bytesTotal }, "source added");
    res.status(201).json(AddSourceResponse.parse({ source: await fileOut(fileId) }));
  }),
);

router.post(
  "/sources/:sourceId/reread",
  handle(async (req, res) => {
    const id = intParam(req, "sourceId");
    if (!id) return fail(res, 404, "Source not found");
    const meta = uploadMeta(req);
    if (!meta) return fail(res, 400, "fileName is required");
    const [f] = await db.select().from(sourceFilesTable).where(eq(sourceFilesTable.id, id));
    if (!f || f.removedAt) {
      req.resume();
      return fail(res, 404, "Source not found");
    }
    const keep = await keepSamples(f.modelId);
    const up = hashing(req);
    const result = await readSource({ fileName: rereadName(f.fileName, meta.fileName), chunks: up.iter, totalBytes: meta.totalBytes, keepSamples: keep });
    const hash = up.digest();
    // the same bytes as last time: nothing in the model changes and nothing downstream is redone
    if (f.contentHash && f.contentHash === hash) {
      res.json(RereadSourceResponse.parse({ source: await fileOut(id), changes: [], correctionsKept: [], correctionsLost: [], unchanged: true }));
      return;
    }
    const { diff } = await rereadSource(id, meta.fileName, result);
    await db.update(sourceFilesTable).set({ contentHash: hash }).where(eq(sourceFilesTable.id, id));
    await afterSourcesChanged(f.modelId);
    res.json(RereadSourceResponse.parse({ source: await fileOut(id), ...diff }));
  }),
);

router.get(
  "/sources/:sourceId/remove-preview",
  handle(async (req, res) => {
    const id = intParam(req, "sourceId");
    if (!id) return fail(res, 404, "Source not found");
    res.json(GetSourceRemovePreviewResponse.parse(await removePreview(id)));
  }),
);

router.delete(
  "/sources/:sourceId",
  handle(async (req, res) => {
    const id = intParam(req, "sourceId");
    if (!id) return fail(res, 404, "Source not found");
    await afterSourcesChanged(await removeSource(id));
    res.status(204).end();
  }),
);

router.post(
  "/sources/:sourceId/restore",
  handle(async (req, res) => {
    const id = intParam(req, "sourceId");
    if (!id) return fail(res, 404, "Source not found");
    await afterSourcesChanged(await restoreSource(id));
    res.status(204).end();
  }),
);

router.patch(
  "/source-tables/:tableId",
  handle(async (req, res) => {
    const id = intParam(req, "tableId");
    if (!id) return fail(res, 404, "Source table not found");
    const input = body(CorrectSourceTableBody, req, res);
    if (!input) return;
    await correctTable(id, input);
    res.status(204).end();
  }),
);

router.patch(
  "/source-fields/:fieldId",
  handle(async (req, res) => {
    const id = intParam(req, "fieldId");
    if (!id) return fail(res, 404, "Source field not found");
    const input = body(CorrectSourceFieldBody, req, res);
    if (!input) return;
    await correctField(id, input);
    res.status(204).end();
  }),
);

router.post(
  "/models/:modelId/source-links",
  handle(async (req, res) => {
    const id = intParam(req, "modelId");
    if (!id) return fail(res, 404, "Model not found");
    const input = body(CreateSourceLinkBody, req, res);
    if (!input) return;
    const linkId = await createUserLink(id, input.childFieldIds, input.parentFieldIds);
    await afterSourcesChanged(id);
    res.status(201).json(CreateSourceLinkResponse.parse({ id: linkId }));
  }),
);

router.patch(
  "/source-links/:linkId",
  handle(async (req, res) => {
    const id = intParam(req, "linkId");
    if (!id) return fail(res, 404, "Link not found");
    const input = body(SetSourceLinkStatusBody, req, res);
    if (!input) return;
    await afterSourcesChanged(await setLinkStatus(id, input.status));
    res.status(204).end();
  }),
);

router.delete(
  "/source-links/:linkId",
  handle(async (req, res) => {
    const id = intParam(req, "linkId");
    if (!id) return fail(res, 404, "Link not found");
    await afterSourcesChanged(await deleteUserLink(id));
    res.status(204).end();
  }),
);

export default router;
