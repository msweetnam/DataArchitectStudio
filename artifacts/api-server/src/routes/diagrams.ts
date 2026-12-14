import { syncLineageFindings } from "../lib/design/problems";
import { Router, type IRouter } from "express";
import { and, asc, desc, eq } from "drizzle-orm";
import {
  db,
  diagramsTable,
  modelsTable,
  entitiesTable,
  attributesTable,
  relationshipsTable,
  changesTable,
  findingsTable,
  architectMessagesTable,
  decisionsTable,
  targetsTable,
  submodelsTable,
  submodelMembersTable,
  viewsTable,
  viewMembersTable,
  transformationsTable,
  designsTable,
} from "@workspace/db";
import {
  ListTransformationsResponse,
  CreateTransformationBody,
  CreateTransformationResponse,
  UpdateTransformationBody,
  UpdateTransformationResponse,
} from "@workspace/api-zod";
import { listTransformations, serializeTransformation, addToLayerSubmodel } from "../lib/medallion";
import { copyEntities, CopyError } from "../lib/copyEntities";
import { listModelViews, getView, createView, updateView, deleteView, expandView, addToView, saveViewLayout, ViewRuleError } from "../lib/views";
import {
  addToSubmodel,
  removeFromSubmodel,
  createSubmodel as createSubmodelTree,
  deleteSubmodel as deleteSubmodelTree,
  lockedLayerOf,
  SubmodelRuleError,
} from "../lib/submodels";
import {
  GetDiagramResponse,
  UpdateDiagramBody,
  UpdateDiagramResponse,
  CancelConversionResponse,
  SaveDiagramLayoutBody,
  CreateEntityBody,
  CreateEntityResponse,
  UpdateEntityBody,
  UpdateEntityResponse,
  CreateAttributeBody,
  CreateAttributeResponse,
  UpdateAttributeBody,
  UpdateAttributeResponse,
  CreateRelationshipBody,
  CreateRelationshipResponse,
  UpdateRelationshipBody,
  UpdateRelationshipResponse,
  ListDiagramChangesResponse,
  UndoLastChangeResponse,
  ListDiagramFindingsResponse,
  UpdateFindingBody,
  UpdateFindingResponse,
  ListArchitectMessagesResponse,
  SendArchitectMessageBody,
  SendArchitectMessageResponse,
  ReviewDiagramChangesResponse,
  ListDiagramDecisionsResponse,
  GenerateDiagramOutputResponse,
  CreateConstraintBody,
  CreateConstraintResponse,
  UpdateConstraintBody,
  UpdateConstraintResponse,
  CreateSubmodelBody,
  CopyEntitiesBody,
  CopyEntitiesResponse,
  CreateSubmodelResponse,
  UpdateSubmodelBody,
  UpdateSubmodelResponse,
  ListModelViewsResponse,
  CreateViewBody,
  CreateViewResponse,
  UpdateViewBody,
  UpdateViewResponse,
  ExpandViewBody,
  ExpandViewResponse,
} from "@workspace/api-zod";
import {
  getFullDiagram,
  getDiagramRow,
  summarizeDiagram,
  loadDiagramGraph,
  fkSet,
  serializeEntity,
  serializeAttribute,
  serializeRelationship,
  serializeChange,
  createEntity,
  updateEntity,
  deleteEntity,
  createAttribute,
  updateAttribute,
  deleteAttribute,
  createRelationship,
  updateRelationship,
  deleteRelationship,
  undoLast,
  createConstraint,
  updateConstraint,
  deleteConstraint,
  serializeConstraint,
  getSubmodel,
} from "../lib/modelStore";
import { runLint } from "../lib/lint";
import { saveVersion, listVersions, getVersion, serializeVersion, renameVersion, deleteVersion, restoreVersion, VersionError } from "../lib/versions";
import {
  ListDiagramVersionsResponse,
  SaveDiagramVersionBody,
  SaveDiagramVersionResponse,
  GetDiagramVersionResponse,
  UpdateDiagramVersionBody,
  UpdateDiagramVersionResponse,
  RestoreDiagramVersionResponse,
} from "@workspace/api-zod";
import { generate, subsetGraph, exportFileName } from "../lib/generators";
import { formatsForFamily } from "../lib/targetPacks";
import { NOSQL_FORMATS, isNoSqlStyle } from "../lib/nosqlOutput";
import { chat, review } from "../lib/architect";
import { cancelConversion } from "../lib/conversion";
import { runningJob, stopJob } from "../lib/jobs/engine";
import { AiNotConfiguredError, describeAiError } from "../lib/ai";
import { body, fail, intParam, strParam } from "./util";

const router: IRouter = Router();

/** The design style of a logical diagram designed from sources (null when drawn by hand). */
async function designStyleOf(diagramId: number): Promise<string | null> {
  const [row] = await db.select({ style: designsTable.style, designedAt: designsTable.designedAt }).from(designsTable).where(eq(designsTable.diagramId, diagramId));
  return row?.designedAt ? row.style : null;
}

async function familyOf(targetId: string | null): Promise<string | null> {
  if (!targetId) return null;
  const [t] = await db.select({ family: targetsTable.family }).from(targetsTable).where(eq(targetsTable.id, targetId));
  return t?.family ?? null;
}

async function relint(diagramId: number) {
  const d = await getDiagramRow(diagramId);
  if (d) await runLint(d, await familyOf(d.targetId));
  // a designed logical model: marks for sources that are gone follow edits and undo
  if (d?.kind === "logical") await syncLineageFindings(d.modelId);
}

async function entityPayload(entityId: number) {
  const [e] = await db.select().from(entitiesTable).where(eq(entitiesTable.id, entityId));
  if (!e) return null;
  const g = await loadDiagramGraph(e.diagramId);
  return serializeEntity(e, g.attributes, fkSet(g.relationships), g.constraints);
}

async function attributePayload(attributeId: number, diagramId: number) {
  const [a] = await db.select().from(attributesTable).where(eq(attributesTable.id, attributeId));
  if (!a) return null;
  const rels = await db.select().from(relationshipsTable).where(eq(relationshipsTable.diagramId, diagramId));
  return serializeAttribute(a, fkSet(rels));
}

// ---------- diagrams ----------

router.get("/diagrams/:diagramId", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const d = id ? await getFullDiagram(id) : null;
  if (!d) return fail(res, 404, "Diagram not found");
  res.json(GetDiagramResponse.parse(d));
});

router.patch("/diagrams/:diagramId", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(UpdateDiagramBody, req, res);
  if (!input) return;
  const [d] = id ? await db.update(diagramsTable).set(input).where(eq(diagramsTable.id, id)).returning() : [];
  if (!d) return fail(res, 404, "Diagram not found");
  res.json(UpdateDiagramResponse.parse(await summarizeDiagram(d)));
});

router.delete("/diagrams/:diagramId", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const d = id ? await getDiagramRow(id) : null;
  if (!d) return fail(res, 404, "Diagram not found");
  if (d.kind === "logical") return fail(res, 400, "The logical diagram cannot be deleted; delete the model instead.");
  await db.delete(diagramsTable).where(eq(diagramsTable.id, d.id));
  res.status(204).end();
});

router.put("/diagrams/:diagramId/layout", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(SaveDiagramLayoutBody, req, res);
  if (!input || !id) return;
  if (input.viewId) {
    const v = await getView(input.viewId);
    if (!v || v.diagramId !== id) return fail(res, 404, "View not found");
    await saveViewLayout(v.id, input.positions);
    res.status(204).end();
    return;
  }
  if (input.submodelId) {
    const [sm] = await db.select().from(submodelsTable).where(and(eq(submodelsTable.id, input.submodelId), eq(submodelsTable.diagramId, id)));
    if (!sm) return fail(res, 404, "Submodel not found");
    for (const p of input.positions) {
      await db
        .update(submodelMembersTable)
        .set({ x: p.x, y: p.y })
        .where(and(eq(submodelMembersTable.submodelId, sm.id), eq(submodelMembersTable.entityId, p.entityId)));
    }
    res.status(204).end();
    return;
  }
  for (const p of input.positions) {
    await db
      .update(entitiesTable)
      .set({ x: p.x, y: p.y })
      .where(and(eq(entitiesTable.id, p.entityId), eq(entitiesTable.diagramId, id)));
  }
  res.status(204).end();
});

// ---------- entities ----------

router.post("/diagrams/:diagramId/entities", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(CreateEntityBody, req, res);
  if (!input) return;
  if (!id || !(await getDiagramRow(id))) return fail(res, 404, "Diagram not found");
  const { submodelId, viewId, ...entityInput } = input;
  const view = viewId ? await getView(viewId) : null;
  if (viewId && view?.diagramId !== id) return fail(res, 404, "View not found");
  const [sm] = submodelId
    ? await db.select().from(submodelsTable).where(and(eq(submodelsTable.id, submodelId), eq(submodelsTable.diagramId, id)))
    : [];
  // a table created inside a medallion layer view (or a submodel nested under one) belongs to that layer
  const lock = sm ? await lockedLayerOf(sm.id) : null;
  if (lock) {
    entityInput.options = { ...(entityInput.options ?? {}), layer: lock };
    entityInput.schemaName = entityInput.schemaName ?? lock;
  }
  const r = await createEntity(id, entityInput, "user");
  if (lock) await addToLayerSubmodel(id, r.entity);
  if (sm) await addToSubmodel(sm.id, [r.entity.id]);
  if (view) await addToView(view.id, [r.entity.id]);
  await relint(id);
  res.status(201).json(CreateEntityResponse.parse(await entityPayload(r.entity.id)));
});

router.patch("/entities/:entityId", async (req, res): Promise<void> => {
  const id = intParam(req, "entityId");
  const input = body(UpdateEntityBody, req, res);
  if (!input) return;
  const r = id ? await updateEntity(id, input, "user") : null;
  if (!r) return fail(res, 404, "Entity not found");
  await relint(r.entity.diagramId);
  res.json(UpdateEntityResponse.parse(await entityPayload(r.entity.id)));
});

router.delete("/entities/:entityId", async (req, res): Promise<void> => {
  const id = intParam(req, "entityId");
  const [e] = id ? await db.select().from(entitiesTable).where(eq(entitiesTable.id, id)) : [];
  if (!e) return fail(res, 404, "Entity not found");
  await deleteEntity(e.id, "user");
  await relint(e.diagramId);
  res.status(204).end();
});

// ---------- attributes ----------

router.post("/entities/:entityId/attributes", async (req, res): Promise<void> => {
  const id = intParam(req, "entityId");
  const input = body(CreateAttributeBody, req, res);
  if (!input) return;
  let r;
  try {
    r = id ? await createAttribute(id, input, "user") : null;
  } catch (err) {
    return fail(res, 400, err instanceof Error ? err.message : "Could not create attribute");
  }
  if (!r) return fail(res, 404, "Entity not found");
  await relint(r.entity.diagramId);
  res.status(201).json(CreateAttributeResponse.parse(await attributePayload(r.attribute.id, r.entity.diagramId)));
});

router.patch("/attributes/:attributeId", async (req, res): Promise<void> => {
  const id = intParam(req, "attributeId");
  const input = body(UpdateAttributeBody, req, res);
  if (!input) return;
  let r;
  try {
    r = id ? await updateAttribute(id, input, "user") : null;
  } catch (err) {
    return fail(res, 400, err instanceof Error ? err.message : "Could not update attribute");
  }
  if (!r) return fail(res, 404, "Attribute not found");
  await relint(r.entity.diagramId);
  res.json(UpdateAttributeResponse.parse(await attributePayload(r.attribute.id, r.entity.diagramId)));
});

router.delete("/attributes/:attributeId", async (req, res): Promise<void> => {
  const id = intParam(req, "attributeId");
  const r = id ? await deleteAttribute(id, "user") : null;
  if (!r) return fail(res, 404, "Attribute not found");
  await relint(r.change.diagramId);
  res.status(204).end();
});

// ---------- constraints ----------

router.post("/entities/:entityId/constraints", async (req, res): Promise<void> => {
  const id = intParam(req, "entityId");
  const input = body(CreateConstraintBody, req, res);
  if (!input) return;
  try {
    const r = id ? await createConstraint(id, input, "user") : null;
    if (!r) return fail(res, 404, "Entity not found");
    await relint(r.entity.diagramId);
    res.status(201).json(CreateConstraintResponse.parse(serializeConstraint(r.constraint)));
  } catch (err) {
    fail(res, 400, err instanceof Error ? err.message : "Could not create constraint");
  }
});

router.patch("/constraints/:constraintId", async (req, res): Promise<void> => {
  const id = intParam(req, "constraintId");
  const input = body(UpdateConstraintBody, req, res);
  if (!input) return;
  try {
    const r = id ? await updateConstraint(id, input, "user") : null;
    if (!r) return fail(res, 404, "Constraint not found");
    await relint(r.entity.diagramId);
    res.json(UpdateConstraintResponse.parse(serializeConstraint(r.constraint)));
  } catch (err) {
    fail(res, 400, err instanceof Error ? err.message : "Could not update constraint");
  }
});

router.delete("/constraints/:constraintId", async (req, res): Promise<void> => {
  const id = intParam(req, "constraintId");
  const r = id ? await deleteConstraint(id, "user") : null;
  if (!r) return fail(res, 404, "Constraint not found");
  await relint(r.entity.diagramId);
  res.status(204).end();
});

// ---------- submodels ----------

router.post("/diagrams/:diagramId/submodels", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(CreateSubmodelBody, req, res);
  if (!input) return;
  if (!id || !(await getDiagramRow(id))) return fail(res, 404, "Diagram not found");
  try {
    const sm = await createSubmodelTree(id, input);
    res.status(201).json(CreateSubmodelResponse.parse(await getSubmodel(sm.id)));
  } catch (e) {
    if (e instanceof SubmodelRuleError) return fail(res, 400, e.message);
    throw e;
  }
});

router.patch("/submodels/:submodelId", async (req, res): Promise<void> => {
  const id = intParam(req, "submodelId");
  const input = body(UpdateSubmodelBody, req, res);
  if (!input) return;
  const [sm] = id ? await db.select().from(submodelsTable).where(eq(submodelsTable.id, id)) : [];
  if (!sm) return fail(res, 404, "Submodel not found");
  const { addEntityIds, removeEntityIds, ...fields } = input;
  if (Object.keys(fields).length) await db.update(submodelsTable).set(fields).where(eq(submodelsTable.id, sm.id));
  try {
    await addToSubmodel(sm.id, addEntityIds ?? []);
  } catch (e) {
    if (e instanceof SubmodelRuleError) return fail(res, 400, e.message);
    throw e;
  }
  await removeFromSubmodel(sm.id, removeEntityIds ?? []);
  res.json(UpdateSubmodelResponse.parse(await getSubmodel(sm.id)));
});

router.post("/diagrams/:diagramId/copy-entities", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(CopyEntitiesBody, req, res);
  if (!input) return;
  if (!id) return fail(res, 404, "Diagram not found");
  try {
    const r = await copyEntities(id, input.targetDiagramId, input.entityIds);
    await relint(input.targetDiagramId);
    res.json(CopyEntitiesResponse.parse(r));
  } catch (e) {
    if (e instanceof CopyError) return fail(res, 400, e.message);
    throw e;
  }
});

router.delete("/submodels/:submodelId", async (req, res): Promise<void> => {
  const id = intParam(req, "submodelId");
  const sm = id ? await deleteSubmodelTree(id) : null;
  if (!sm) return fail(res, 404, "Submodel not found");
  res.status(204).end();
});

// ---------- views (free-form table sets of one diagram; not part of the change log) ----------

router.get("/models/:modelId/views", async (req, res): Promise<void> => {
  const id = intParam(req, "modelId");
  if (!id) return fail(res, 404, "Model not found");
  res.json(ListModelViewsResponse.parse(await listModelViews(id)));
});

router.post("/diagrams/:diagramId/views", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(CreateViewBody, req, res);
  if (!input) return;
  if (!id || !(await getDiagramRow(id))) return fail(res, 404, "Diagram not found");
  try {
    const v = await createView(id, input);
    res.status(201).json(CreateViewResponse.parse(await getView(v.id)));
  } catch (e) {
    if (e instanceof ViewRuleError) return fail(res, 400, e.message);
    throw e;
  }
});

router.patch("/views/:viewId", async (req, res): Promise<void> => {
  const id = intParam(req, "viewId");
  const input = body(UpdateViewBody, req, res);
  if (!input) return;
  try {
    const v = id ? await updateView(id, input) : null;
    if (!v) return fail(res, 404, "View not found");
    res.json(UpdateViewResponse.parse(await getView(v.id)));
  } catch (e) {
    if (e instanceof ViewRuleError) return fail(res, 400, e.message);
    throw e;
  }
});

router.delete("/views/:viewId", async (req, res): Promise<void> => {
  const id = intParam(req, "viewId");
  const v = id ? await deleteView(id) : null;
  if (!v) return fail(res, 404, "View not found");
  res.status(204).end();
});

router.post("/views/:viewId/expand", async (req, res): Promise<void> => {
  const id = intParam(req, "viewId");
  const input = body(ExpandViewBody, req, res);
  if (!input) return;
  if (!id || !(await getView(id))) return fail(res, 404, "View not found");
  try {
    const added = await expandView(id, input.mode, input.entityIds);
    res.json(ExpandViewResponse.parse({ view: await getView(id), addedEntityIds: added }));
  } catch (e) {
    if (e instanceof ViewRuleError) return fail(res, 400, e.message);
    throw e;
  }
});

// ---------- transformations (medallion) ----------

/** Keep only table ids that belong to this diagram. */
async function diagramEntityIds(diagramId: number, ids: (number | null | undefined)[]) {
  const own = new Set((await db.select({ id: entitiesTable.id }).from(entitiesTable).where(eq(entitiesTable.diagramId, diagramId))).map((e) => e.id));
  return ids.filter((x): x is number => typeof x === "number" && own.has(x));
}

router.get("/diagrams/:diagramId/transformations", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id || !(await getDiagramRow(id))) return fail(res, 404, "Diagram not found");
  res.json(ListTransformationsResponse.parse((await listTransformations(id)).map(serializeTransformation)));
});

router.post("/diagrams/:diagramId/transformations", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(CreateTransformationBody, req, res);
  if (!input) return;
  const d = id ? await getDiagramRow(id) : null;
  if (!d) return fail(res, 404, "Diagram not found");
  if (d.architecture !== "medallion") return fail(res, 400, "Transformations are only tracked on medallion diagrams.");
  const [target] = input.targetEntityId ? await diagramEntityIds(d.id, [input.targetEntityId]) : [];
  const existing = await listTransformations(d.id);
  const [t] = await db
    .insert(transformationsTable)
    .values({
      diagramId: d.id,
      name: input.name.trim(),
      fromLayer: input.fromLayer,
      toLayer: input.toLayer,
      targetEntityId: target ?? null,
      sourceEntityIds: await diagramEntityIds(d.id, input.sourceEntityIds ?? []),
      sourceSystem: input.sourceSystem ?? null,
      loadPattern: input.loadPattern ?? (input.toLayer === "bronze" ? "append" : "merge"),
      logic: input.logic ?? "",
      columnMappings: input.columnMappings ?? [],
      ordinal: existing.length,
    })
    .returning();
  await relint(d.id);
  res.status(201).json(CreateTransformationResponse.parse(serializeTransformation(t!)));
});

router.patch("/transformations/:transformationId", async (req, res): Promise<void> => {
  const id = intParam(req, "transformationId");
  const input = body(UpdateTransformationBody, req, res);
  if (!input) return;
  const [t] = id ? await db.select().from(transformationsTable).where(eq(transformationsTable.id, id)) : [];
  if (!t) return fail(res, 404, "Transformation not found");
  const { targetEntityId, sourceEntityIds, name, ...rest } = input;
  const patch: Partial<typeof transformationsTable.$inferInsert> = { ...rest };
  if (name !== undefined) patch.name = name.trim();
  if (targetEntityId !== undefined)
    patch.targetEntityId = targetEntityId === null ? null : ((await diagramEntityIds(t.diagramId, [targetEntityId]))[0] ?? null);
  if (sourceEntityIds !== undefined) patch.sourceEntityIds = await diagramEntityIds(t.diagramId, sourceEntityIds);
  const [u] = await db.update(transformationsTable).set(patch).where(eq(transformationsTable.id, t.id)).returning();
  await relint(t.diagramId);
  res.json(UpdateTransformationResponse.parse(serializeTransformation(u!)));
});

router.delete("/transformations/:transformationId", async (req, res): Promise<void> => {
  const id = intParam(req, "transformationId");
  const [t] = id ? await db.delete(transformationsTable).where(eq(transformationsTable.id, id)).returning() : [];
  if (!t) return fail(res, 404, "Transformation not found");
  await relint(t.diagramId);
  res.status(204).end();
});

// ---------- relationships ----------

router.post("/diagrams/:diagramId/relationships", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(CreateRelationshipBody, req, res);
  if (!input) return;
  if (!id) return fail(res, 404, "Diagram not found");
  try {
    const r = await createRelationship(id, input, "user");
    await relint(id);
    res.status(201).json(CreateRelationshipResponse.parse(serializeRelationship(r.relationship)));
  } catch (err) {
    fail(res, 400, err instanceof Error ? err.message : "Could not create relationship");
  }
});

router.patch("/relationships/:relationshipId", async (req, res): Promise<void> => {
  const id = intParam(req, "relationshipId");
  const input = body(UpdateRelationshipBody, req, res);
  if (!input) return;
  const r = id ? await updateRelationship(id, input, "user") : null;
  if (!r) return fail(res, 404, "Relationship not found");
  await relint(r.relationship.diagramId);
  res.json(UpdateRelationshipResponse.parse(serializeRelationship(r.relationship)));
});

router.delete("/relationships/:relationshipId", async (req, res): Promise<void> => {
  const id = intParam(req, "relationshipId");
  const r = id ? await deleteRelationship(id, "user") : null;
  if (!r) return fail(res, 404, "Relationship not found");
  await relint(r.change.diagramId);
  res.status(204).end();
});

// ---------- saved versions ----------

function versionFail(res: Parameters<typeof fail>[0], e: unknown) {
  if (e instanceof VersionError) return fail(res, e.status, e.message);
  throw e;
}

router.get("/diagrams/:diagramId/versions", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id) return fail(res, 404, "Diagram not found");
  try {
    res.json(ListDiagramVersionsResponse.parse(await listVersions(id)));
  } catch (e) {
    versionFail(res, e);
  }
});

router.post("/diagrams/:diagramId/versions", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(SaveDiagramVersionBody, req, res);
  if (!input) return;
  if (!id) return fail(res, 404, "Diagram not found");
  if (!input.name.trim()) return fail(res, 400, "A version needs a name");
  try {
    const v = await saveVersion(id, input);
    res.status(201).json(SaveDiagramVersionResponse.parse(serializeVersion(v, [])));
  } catch (e) {
    versionFail(res, e);
  }
});

router.get("/versions/:versionId", async (req, res): Promise<void> => {
  const id = intParam(req, "versionId");
  if (!id) return fail(res, 404, "Version not found");
  try {
    const { v, problems } = await getVersion(id);
    res.json(GetDiagramVersionResponse.parse(serializeVersion(v, problems)));
  } catch (e) {
    versionFail(res, e);
  }
});

router.patch("/versions/:versionId", async (req, res): Promise<void> => {
  const id = intParam(req, "versionId");
  const input = body(UpdateDiagramVersionBody, req, res);
  if (!input) return;
  if (!id) return fail(res, 404, "Version not found");
  try {
    res.json(UpdateDiagramVersionResponse.parse(await renameVersion(id, input)));
  } catch (e) {
    versionFail(res, e);
  }
});

router.delete("/versions/:versionId", async (req, res): Promise<void> => {
  const id = intParam(req, "versionId");
  if (!id) return fail(res, 404, "Version not found");
  try {
    await deleteVersion(id);
    res.status(204).end();
  } catch (e) {
    versionFail(res, e);
  }
});

router.post("/versions/:versionId/restore", async (req, res): Promise<void> => {
  const id = intParam(req, "versionId");
  if (!id) return fail(res, 404, "Version not found");
  try {
    const r = await restoreVersion(id);
    await relint(r.diagram.id);
    res.json(RestoreDiagramVersionResponse.parse({ changeCount: r.changeCount, summary: r.summary }));
  } catch (e) {
    versionFail(res, e);
  }
});

// ---------- history ----------

router.get("/diagrams/:diagramId/changes", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id) return fail(res, 404, "Diagram not found");
  const rows = await db
    .select()
    .from(changesTable)
    .where(eq(changesTable.diagramId, id))
    .orderBy(desc(changesTable.id))
    .limit(300);
  res.json(ListDiagramChangesResponse.parse(rows.map((c) => serializeChange(c))));
});

router.post("/diagrams/:diagramId/undo", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id) return fail(res, 404, "Diagram not found");
  const c = await undoLast(id);
  if (!c) return fail(res, 404, "Nothing to undo");
  await relint(id);
  res.json(UndoLastChangeResponse.parse(serializeChange(c)));
});

// ---------- findings ----------

router.get("/diagrams/:diagramId/findings", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id) return fail(res, 404, "Diagram not found");
  const rows = await db
    .select()
    .from(findingsTable)
    .where(eq(findingsTable.diagramId, id))
    .orderBy(asc(findingsTable.status), desc(findingsTable.id));
  res.json(ListDiagramFindingsResponse.parse(rows));
});

router.patch("/findings/:findingId", async (req, res): Promise<void> => {
  const id = intParam(req, "findingId");
  const input = body(UpdateFindingBody, req, res);
  if (!input) return;
  const [f] = id ? await db.update(findingsTable).set({ status: input.status }).where(eq(findingsTable.id, id)).returning() : [];
  if (!f) return fail(res, 404, "Finding not found");
  res.json(UpdateFindingResponse.parse(f));
});

// ---------- architect ----------

router.get("/diagrams/:diagramId/messages", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id) return fail(res, 404, "Diagram not found");
  const rows = await db
    .select()
    .from(architectMessagesTable)
    .where(eq(architectMessagesTable.diagramId, id))
    .orderBy(asc(architectMessagesTable.id));
  res.json(ListArchitectMessagesResponse.parse(rows));
});

router.post("/diagrams/:diagramId/messages", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const input = body(SendArchitectMessageBody, req, res);
  if (!input) return;
  if (!id || !(await getDiagramRow(id))) return fail(res, 404, "Diagram not found");
  try {
    const r = await chat(id, input.content, input.focusEntityIds?.length ? input.focusEntityIds : input.focusEntityId ? [input.focusEntityId] : []);
    res.json(
      SendArchitectMessageResponse.parse({ messages: r.messages, appliedChanges: r.changes.map((c) => serializeChange(c)), error: r.error ?? null }),
    );
  } catch (err) {
    req.log.error({ err }, "Architect chat failed");
    fail(res, err instanceof AiNotConfiguredError ? 400 : 502, describeAiError(err));
  }
});

router.post("/diagrams/:diagramId/cancel", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const d = id ? await getDiagramRow(id) : null;
  if (!d) return fail(res, 404, "Diagram not found");
  await cancelConversion(d.id);
  // "Stop" on a physical model also stops an update from the logical model (what is planned so far is applied)
  const upd = await runningJob("update", { diagramId: d.id });
  if (upd) await stopJob(upd.id, { wait: false });
  res.json(CancelConversionResponse.parse(await summarizeDiagram((await getDiagramRow(d.id))!)));
});

router.post("/diagrams/:diagramId/review", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id || !(await getDiagramRow(id))) return fail(res, 404, "Diagram not found");
  try {
    const r = await review(id);
    res.json(ReviewDiagramChangesResponse.parse({ messages: r.messages, appliedChanges: [], error: r.error ?? null }));
  } catch (err) {
    // the user is told the review failed (their edits are kept and reviewed next time)
    req.log.warn({ err }, "Architect review failed");
    res.json(ReviewDiagramChangesResponse.parse({ messages: [], appliedChanges: [], error: `The architect could not review your edit: ${describeAiError(err)}` }));
  }
});

router.get("/diagrams/:diagramId/decisions", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id) return fail(res, 404, "Diagram not found");
  const rows = await db
    .select()
    .from(decisionsTable)
    .where(eq(decisionsTable.diagramId, id))
    .orderBy(desc(decisionsTable.id));
  res.json(ListDiagramDecisionsResponse.parse(rows));
});

// ---------- output ----------

router.get("/diagrams/:diagramId/output/:format", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  const d = id ? await getDiagramRow(id) : null;
  if (!d) return fail(res, 404, "Diagram not found");
  const family = await familyOf(d.targetId);
  // a logical model in a NoSQL design style (time series, document, key-value) exports its logical description, not DDL
  const style = d.kind === "logical" ? await designStyleOf(d.id) : null;
  const formats = isNoSqlStyle(style) ? [NOSQL_FORMATS[style]] : d.kind === "logical" || !family ? formatsForFamily("generic") : formatsForFamily(family);
  const requested = strParam(req, "format");
  const fmt =
    formats.find((f) => f.id === requested) ??
    formats.find((f) => f.id === d.outputFormat) ??
    formats[0]!;
  const full = await loadDiagramGraph(d.id);
  // A submodel (or view) or an explicit list of tables exports only those tables.
  let subsetName: string | null = null;
  let keep: Set<number> | null = null;
  const subRaw = req.query["submodelId"];
  if (subRaw !== undefined && subRaw !== "") {
    const sid = Number(subRaw);
    const [sm] = Number.isInteger(sid) && sid > 0 ? await db.select().from(submodelsTable).where(and(eq(submodelsTable.id, sid), eq(submodelsTable.diagramId, d.id))) : [];
    if (!sm) return fail(res, 404, "Submodel not found in this diagram");
    const members = await db.select({ entityId: submodelMembersTable.entityId }).from(submodelMembersTable).where(eq(submodelMembersTable.submodelId, sm.id));
    keep = new Set(members.map((m) => m.entityId));
    subsetName = sm.name;
  }
  const viewRaw = req.query["viewId"];
  if (viewRaw !== undefined && viewRaw !== "") {
    const vid = Number(viewRaw);
    const [v] = Number.isInteger(vid) && vid > 0 ? await db.select().from(viewsTable).where(and(eq(viewsTable.id, vid), eq(viewsTable.diagramId, d.id))) : [];
    if (!v) return fail(res, 404, "View not found in this diagram");
    const members = await db.select({ entityId: viewMembersTable.entityId }).from(viewMembersTable).where(eq(viewMembersTable.viewId, v.id));
    const set = new Set(members.map((m) => m.entityId));
    keep = keep ? new Set([...keep].filter((x) => set.has(x))) : set;
    subsetName = subsetName ? `${subsetName} - ${v.name}` : v.name;
  }
  const idsRaw = req.query["entityIds"];
  if (typeof idsRaw === "string" && idsRaw.trim()) {
    const ids = idsRaw.split(",").map((x) => Number(x.trim()));
    if (ids.some((n) => !Number.isInteger(n) || n <= 0)) return fail(res, 400, "entityIds must be a comma-separated list of table ids");
    const set = new Set(ids);
    keep = keep ? new Set([...keep].filter((x) => set.has(x))) : set;
  }
  const g = keep ? subsetGraph(full, keep) : full;
  if (keep && !subsetName) subsetName = `${g.entities.length} table${g.entities.length === 1 ? "" : "s"}`;
  const inGraph = new Set(g.entities.map((e) => e.id));
  const critical = await db
    .select()
    .from(findingsTable)
    .where(and(eq(findingsTable.diagramId, d.id), eq(findingsTable.status, "open"), eq(findingsTable.severity, "critical")));
  const entName = new Map(g.entities.map((e) => [e.id, e.name]));
  const criticalFindings = critical
    .filter((f) => !keep || !f.entityId || inGraph.has(f.entityId))
    .map((f) => (f.entityId && entName.has(f.entityId) && !f.message.includes(entName.get(f.entityId)!) ? `${entName.get(f.entityId)}: ${f.message}` : f.message));
  const [m] = await db.select({ name: modelsTable.name }).from(modelsTable).where(eq(modelsTable.id, d.modelId));
  const title = [m?.name, d.name, subsetName].filter(Boolean).join(" - ");
  const out = generate(fmt.id, g, title, { criticalFindings });
  res.json(
    GenerateDiagramOutputResponse.parse({
      format: fmt.id,
      label: fmt.label,
      language: fmt.language,
      fileName: exportFileName([m?.name, d.name, subsetName, fmt.id], out.ext),
      content: out.content,
      formats,
    }),
  );
});

export default router;
