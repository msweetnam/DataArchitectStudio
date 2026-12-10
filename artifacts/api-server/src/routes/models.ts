import { Router, type IRouter } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  db,
  modelsTable,
  diagramsTable,
  entitiesTable,
  findingsTable,
  targetsTable,
  changesTable,
} from "@workspace/db";
import {
  GetDashboardSummaryResponse,
  ListRecentActivityResponse,
  ListModelsResponse,
  CreateModelBody,
  CreateModelResponse,
  ImportModelBody,
  ImportModelResponse,
  GetModelResponse,
  UpdateModelBody,
  UpdateModelResponse,
  CreatePhysicalDiagramBody,
  CreatePhysicalDiagramResponse,
  ListDomainsResponse,
  CreateDomainBody,
  CreateDomainResponse,
  UpdateDomainBody,
  UpdateDomainResponse,
} from "@workspace/api-zod";
import {
  getModelDetail,
  serializeChange,
  summarizeDiagram,
  targetNames,
  listDomains,
  createDomain,
  updateDomain,
  deleteDomain,
  serializeDomain,
  getDiagramRow,
} from "../lib/modelStore";
import { domainsTable } from "@workspace/db";
import { parseDdl } from "../lib/importers/ddl";
import { parseExcel, buildExcelTemplate } from "../lib/importers/excel";
import { persistGraph } from "../lib/persist";
import { runLint } from "../lib/lint";
import { isConfigured, loadAiSettings } from "../lib/ai";
import { formatsForFamily, supportsMedallion } from "../lib/targetPacks";
import { loadTarget, runConversion } from "../lib/architect";
import { body, fail, intParam } from "./util";
import { setKeepSamples } from "../lib/sources/store";

const router: IRouter = Router();

router.get("/dashboard/summary", async (_req, res): Promise<void> => {
  const [{ modelCount }] = await db.select({ modelCount: sql<number>`count(*)::int` }).from(modelsTable);
  const [{ logicalEntityCount }] = await db
    .select({ logicalEntityCount: sql<number>`count(*)::int` })
    .from(entitiesTable)
    .innerJoin(diagramsTable, eq(entitiesTable.diagramId, diagramsTable.id))
    .where(eq(diagramsTable.kind, "logical"));
  const [{ physicalDiagramCount }] = await db
    .select({ physicalDiagramCount: sql<number>`count(*)::int` })
    .from(diagramsTable)
    .where(eq(diagramsTable.kind, "physical"));
  const [{ openFindingCount }] = await db
    .select({ openFindingCount: sql<number>`count(*)::int` })
    .from(findingsTable)
    .where(eq(findingsTable.status, "open"));
  const targets = await db.select().from(targetsTable).orderBy(targetsTable.ordinal);
  const counts = await db
    .select({ targetId: diagramsTable.targetId, count: sql<number>`count(*)::int` })
    .from(diagramsTable)
    .where(eq(diagramsTable.kind, "physical"))
    .groupBy(diagramsTable.targetId);
  const settings = await loadAiSettings();
  res.json(
    GetDashboardSummaryResponse.parse({
      modelCount,
      logicalEntityCount,
      physicalDiagramCount,
      openFindingCount,
      targetCount: targets.length,
      aiConfigured: isConfigured(settings),
      diagramsByTarget: targets.map((t) => ({
        targetId: t.id,
        targetName: t.name,
        count: counts.find((c) => c.targetId === t.id)?.count ?? 0,
      })),
    }),
  );
});

router.get("/activity/recent", async (req, res): Promise<void> => {
  const limit = Math.min(100, Math.max(1, Number(req.query["limit"]) || 20));
  const rows = await db
    .select({ c: changesTable, diagramName: diagramsTable.name, modelId: diagramsTable.modelId })
    .from(changesTable)
    .innerJoin(diagramsTable, eq(changesTable.diagramId, diagramsTable.id))
    .orderBy(desc(changesTable.id))
    .limit(limit);
  res.json(ListRecentActivityResponse.parse(rows.map((r) => serializeChange(r.c, r.diagramName, r.modelId))));
});

router.get("/models", async (_req, res): Promise<void> => {
  const models = await db.select().from(modelsTable).orderBy(desc(modelsTable.updatedAt));
  const diagrams = await db.select().from(diagramsTable);
  const entityCounts = await db
    .select({ diagramId: entitiesTable.diagramId, count: sql<number>`count(*)::int` })
    .from(entitiesTable)
    .groupBy(entitiesTable.diagramId);
  const names = await targetNames();
  res.json(
    ListModelsResponse.parse(
      models.map((m) => {
        const ds = diagrams.filter((d) => d.modelId === m.id);
        const logical = ds.find((d) => d.kind === "logical");
        const physical = ds.filter((d) => d.kind === "physical");
        return {
          id: m.id,
          name: m.name,
          description: m.description,
          sourceType: m.sourceType,
          logicalDiagramId: logical?.id ?? null,
          entityCount: logical ? (entityCounts.find((c) => c.diagramId === logical.id)?.count ?? 0) : 0,
          physicalDiagramCount: physical.length,
          targets: [...new Set(physical.map((d) => (d.targetId ? (names.get(d.targetId) ?? d.targetId) : "")).filter(Boolean))],
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        };
      }),
    ),
  );
});

router.post("/models", async (req, res): Promise<void> => {
  const input = body(CreateModelBody, req, res);
  if (!input) return;
  const [m] = await db
    .insert(modelsTable)
    .values({ name: input.name, description: input.description ?? "", sourceType: "blank" })
    .returning();
  await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical Model" });
  res.status(201).json(CreateModelResponse.parse(await getModelDetail(m!.id)));
});

router.post("/models/import", async (req, res): Promise<void> => {
  const input = body(ImportModelBody, req, res);
  if (!input) return;
  let parsed;
  try {
    parsed = input.sourceType === "ddl" ? parseDdl(input.content) : await parseExcel(input.content);
  } catch (err) {
    fail(res, 400, err instanceof Error ? err.message : "Could not parse the file");
    return;
  }
  if (!parsed.tables.length) {
    fail(res, 400, parsed.warnings.join(" ") || "No entities found in the input.");
    return;
  }
  const [m] = await db
    .insert(modelsTable)
    .values({ name: input.name, description: input.description ?? "", sourceType: input.sourceType })
    .returning();
  const [d] = await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical Model" }).returning();
  const result = await persistGraph(d!.id, parsed.tables, parsed.relationships);
  await db.insert(changesTable).values({
    diagramId: d!.id,
    actor: "import",
    action: "create",
    objectType: "diagram",
    objectId: d!.id,
    objectName: d!.name,
    summary: `Imported ${result.entityCount} entities and ${result.relationshipCount} relationships from ${input.fileName ?? input.sourceType.toUpperCase()}`,
    reviewed: true,
  });
  await runLint(d!, null);
  req.log.info({ modelId: m!.id, entities: result.entityCount }, "Model imported");
  res.status(201).json(
    ImportModelResponse.parse({
      model: await getModelDetail(m!.id),
      warnings: [...parsed.warnings, ...result.warnings],
      entityCount: result.entityCount,
      relationshipCount: result.relationshipCount,
    }),
  );
});

router.get("/import/excel-template", async (_req, res): Promise<void> => {
  const buf = await buildExcelTemplate();
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="data-architect-import-template.xlsx"');
  res.send(buf);
});

router.get("/models/:modelId", async (req, res): Promise<void> => {
  const id = intParam(req, "modelId");
  const detail = id ? await getModelDetail(id) : null;
  if (!detail) return fail(res, 404, "Model not found");
  res.json(GetModelResponse.parse(detail));
});

router.patch("/models/:modelId", async (req, res): Promise<void> => {
  const id = intParam(req, "modelId");
  const input = body(UpdateModelBody, req, res);
  if (!input) return;
  if (!id) return fail(res, 404, "Model not found");
  const { keepSampleValues, ...rest } = input;
  const [m] = await db.select({ id: modelsTable.id }).from(modelsTable).where(eq(modelsTable.id, id));
  if (!m) return fail(res, 404, "Model not found");
  if (Object.keys(rest).length) await db.update(modelsTable).set(rest).where(eq(modelsTable.id, id));
  if (keepSampleValues !== undefined) await setKeepSamples(id, keepSampleValues);
  res.json(UpdateModelResponse.parse(await getModelDetail(id)));
});

router.delete("/models/:modelId", async (req, res): Promise<void> => {
  const id = intParam(req, "modelId");
  if (id) await db.delete(modelsTable).where(eq(modelsTable.id, id));
  res.status(204).end();
});

router.post("/models/:modelId/physical", async (req, res): Promise<void> => {
  const id = intParam(req, "modelId");
  const input = body(CreatePhysicalDiagramBody, req, res);
  if (!input) return;
  if (!id) return fail(res, 404, "Model not found");
  const [logical] = await db
    .select()
    .from(diagramsTable)
    .where(and(eq(diagramsTable.modelId, id), eq(diagramsTable.kind, "logical")));
  if (!logical) return fail(res, 404, "Model has no logical diagram");
  const target = await loadTarget(input.targetId);
  if (!target) return fail(res, 400, `Unknown target ${input.targetId}`);
  const settings = await loadAiSettings();
  if (!isConfigured(settings)) return fail(res, 400, "The AI provider is not configured. Open Settings to set it up.");
  const formats = formatsForFamily(target.family);
  const outputFormat =
    input.outputFormat && formats.some((f) => f.id === input.outputFormat) ? input.outputFormat : formats[0]!.id;
  const label = formats.find((f) => f.id === outputFormat)!.label;
  const [d] = await db
    .insert(diagramsTable)
    .values({
      modelId: id,
      kind: "physical",
      targetId: target.id,
      sourceDiagramId: logical.id,
      name: input.name?.trim() || (formats.length > 1 ? label : `${target.name} Physical`),
      status: "converting",
      statusMessage: `The ${target.name} architect is designing the physical model...`,
      outputFormat,
      architecture: input.architecture === "medallion" && supportsMedallion(target.family) ? "medallion" : "single",
    })
    .returning();
  void runConversion({
    physicalDiagramId: d!.id,
    logicalDiagramId: logical.id,
    target,
    applyKimball: input.applyKimball ?? false,
    instructions: input.instructions,
  });
  res.status(202).json(CreatePhysicalDiagramResponse.parse(await summarizeDiagram(d!)));
});


// ---------- domains ----------

async function relintDiagrams(ids: number[]) {
  for (const id of ids) {
    const d = await getDiagramRow(id);
    if (!d) continue;
    const t = d.targetId ? await loadTarget(d.targetId) : null;
    await runLint(d, t?.family ?? null);
  }
}

router.get("/models/:modelId/domains", async (req, res): Promise<void> => {
  const id = intParam(req, "modelId");
  if (!id) return fail(res, 404, "Model not found");
  res.json(ListDomainsResponse.parse(await listDomains(id)));
});

router.post("/models/:modelId/domains", async (req, res): Promise<void> => {
  const id = intParam(req, "modelId");
  const input = body(CreateDomainBody, req, res);
  if (!input) return;
  const [m] = id ? await db.select().from(modelsTable).where(eq(modelsTable.id, id)) : [];
  if (!m) return fail(res, 404, "Model not found");
  const existing = await db.select().from(domainsTable).where(eq(domainsTable.modelId, m.id));
  if (existing.some((d) => d.name.toLowerCase() === input.name.trim().toLowerCase())) return fail(res, 400, `A domain named ${input.name} already exists`);
  const d = await createDomain(m.id, { ...input, name: input.name.trim() }, "user");
  res.status(201).json(CreateDomainResponse.parse(serializeDomain(d, 0)));
});

router.patch("/domains/:domainId", async (req, res): Promise<void> => {
  const id = intParam(req, "domainId");
  const input = body(UpdateDomainBody, req, res);
  if (!input) return;
  const r = id ? await updateDomain(id, input, "user") : null;
  if (!r) return fail(res, 404, "Domain not found");
  await relintDiagrams(r.touchedDiagrams);
  res.json(UpdateDomainResponse.parse(serializeDomain(r.domain, r.usageCount)));
});

router.delete("/domains/:domainId", async (req, res): Promise<void> => {
  const id = intParam(req, "domainId");
  const r = id ? await deleteDomain(id, "user") : null;
  if (!r) return fail(res, 404, "Domain not found");
  await relintDiagrams(r.touchedDiagrams);
  res.status(204).end();
});

export default router;
