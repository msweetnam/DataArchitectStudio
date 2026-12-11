/**
 * Logical models are designed from sources. Models whose logical diagram was imported (or drawn) before that have no
 * sources, so their logical model becomes a stated DDL source of the same model, every table and column is traced to
 * it, and a design row records it, so the Kimball architect can redesign from it and later changes are tracked.
 * Idempotent: a model that has a design row is left alone.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db, modelsTable, entitiesTable, attributesTable, designsTable, sourceFilesTable, sourceTablesTable, sourceFieldsTable } from "@workspace/db";
import { generate } from "../generators";
import { loadDiagramGraph } from "../modelStore";
import { readDdlText } from "../sources/ddl";
import { addSource } from "../sources/store";
import { logger } from "../logger";
import { logicalDiagramOf } from "./problems";
import { loadDesignInputs } from "./data";

export const CONVERTED_SUMMARY = (fileName: string) =>
  `This logical model existed before models were designed from sources, so it was added to the model as the source **${fileName}** and every table is traced to it. Add your other sources and demand, then ask the Kimball architect to redesign: the old model is just one of the inputs.`;

/** Turn one model's logical diagram into a source and trace the diagram to it. Returns the new source file id, or null. */
export async function convertLogicalModelToSource(modelId: number): Promise<number | null> {
  const [m] = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId));
  const diagram = m ? await logicalDiagramOf(modelId) : null;
  if (!m || !diagram) return null;
  const [design] = await db.select().from(designsTable).where(eq(designsTable.modelId, modelId));
  if (design) return null;
  const g = await loadDiagramGraph(diagram.id);
  if (!g.entities.length) return null;

  const fileName = `${m.name.replace(/[\\/:*?"<>|]+/g, " ").trim() || "model"} - logical model.sql`;
  const ddl = generate("generic-ddl", g, `${m.name} (logical model)`).content;
  const fileId = await addSource(modelId, fileName, readDdlText(ddl, Buffer.byteLength(ddl)));

  // trace each logical table and column to the source table and field it now has
  const tables = await db.select().from(sourceTablesTable).where(eq(sourceTablesTable.sourceFileId, fileId));
  const fields = tables.length ? await db.select().from(sourceFieldsTable).where(inArray(sourceFieldsTable.sourceTableId, tables.map((t) => t.id))) : [];
  const tableByName = new Map(tables.map((t) => [t.name.toLowerCase(), t]));
  for (const e of g.entities) {
    const t = tableByName.get(e.name.toLowerCase());
    if (!t) continue;
    await db
      .update(entitiesTable)
      .set({ lineage: { sourceTableIds: [t.id], joins: [], filters: [], notes: "", demandItemIds: e.lineage?.demandItemIds ?? [] } })
      .where(eq(entitiesTable.id, e.id));
    const byName = new Map(fields.filter((f) => f.sourceTableId === t.id).map((f) => [f.name.toLowerCase(), f]));
    for (const a of g.attributes.filter((x) => x.entityId === e.id)) {
      const f = byName.get(a.name.toLowerCase());
      if (f) await db.update(attributesTable).set({ lineage: { fieldIds: [f.id], expression: "", demandItemIds: a.lineage?.demandItemIds ?? [] } }).where(eq(attributesTable.id, a.id));
    }
  }
  const inp = await loadDesignInputs(modelId);
  await db.insert(designsTable).values({
    modelId,
    diagramId: diagram.id,
    status: "ready",
    summary: CONVERTED_SUMMARY(fileName),
    // everything the model has now is what this logical model stands on; only later additions are changes
    knownFieldIds: [...inp.idx.fields.values()].map((f) => f.id),
    knownItemIds: inp.items.map((i) => i.id),
    designedAt: new Date(),
  }).onConflictDoNothing();
  return fileId;
}

/** Run at startup: convert every model that has a logical model but was never designed from sources. */
export async function convertLogicalModelsToSources(): Promise<void> {
  const models = await db.select({ id: modelsTable.id }).from(modelsTable).leftJoin(designsTable, eq(designsTable.modelId, modelsTable.id)).where(isNull(designsTable.id));
  for (const { id } of models) {
    try {
      const fileId = await convertLogicalModelToSource(id);
      if (fileId) logger.info({ modelId: id, fileId }, "Converted the logical model to a source");
    } catch (err) {
      logger.error({ err, modelId: id }, "Could not convert the logical model to a source");
    }
  }
}

/** Source files of a model that are not removed (used by tests). */
export async function activeSourceFiles(modelId: number) {
  return db.select().from(sourceFilesTable).where(and(eq(sourceFilesTable.modelId, modelId), isNull(sourceFilesTable.removedAt)));
}
