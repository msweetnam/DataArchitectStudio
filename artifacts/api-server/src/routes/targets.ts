import { Router, type IRouter } from "express";
import { asc, eq, sql } from "drizzle-orm";
import { db, targetsTable, practicesTable, diagramsTable, type TargetRow } from "@workspace/db";
import {
  ListTargetsResponse,
  GetTargetResponse,
  UpdateTargetBody,
  UpdateTargetResponse,
  CreatePracticeBody,
  CreatePracticeResponse,
  UpdatePracticeBody,
  UpdatePracticeResponse,
} from "@workspace/api-zod";
import { formatsForFamily, supportsMedallion } from "../lib/targetPacks";
import { body, fail, intParam, strParam } from "./util";

const router: IRouter = Router();

async function summary(t: TargetRow) {
  const practices = await db.select().from(practicesTable).where(eq(practicesTable.targetId, t.id));
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(diagramsTable)
    .where(eq(diagramsTable.targetId, t.id));
  return {
    id: t.id,
    name: t.name,
    family: t.family,
    description: t.description,
    outputFormats: formatsForFamily(t.family),
    practiceCount: practices.length,
    enabledPracticeCount: practices.filter((p) => p.enabled).length,
    diagramCount: count,
    supportsMedallion: supportsMedallion(t.family),
  };
}

async function detail(id: string) {
  const [t] = await db.select().from(targetsTable).where(eq(targetsTable.id, id));
  if (!t) return null;
  const practices = await db
    .select()
    .from(practicesTable)
    .where(eq(practicesTable.targetId, id))
    .orderBy(asc(practicesTable.ordinal), asc(practicesTable.id));
  return {
    ...(await summary(t)),
    persona: t.persona,
    namingConventions: t.namingConventions,
    typeMappings: t.typeMappings,
    practices,
  };
}

router.get("/targets", async (_req, res): Promise<void> => {
  const rows = await db.select().from(targetsTable).orderBy(asc(targetsTable.ordinal));
  const out = [];
  for (const t of rows) out.push(await summary(t));
  res.json(ListTargetsResponse.parse(out));
});

router.get("/targets/:targetId", async (req, res): Promise<void> => {
  const d = await detail(strParam(req, "targetId"));
  if (!d) return fail(res, 404, "Target not found");
  res.json(GetTargetResponse.parse(d));
});

router.patch("/targets/:targetId", async (req, res): Promise<void> => {
  const id = strParam(req, "targetId");
  const input = body(UpdateTargetBody, req, res);
  if (!input) return;
  const [t] = await db.update(targetsTable).set(input).where(eq(targetsTable.id, id)).returning();
  if (!t) return fail(res, 404, "Target not found");
  res.json(UpdateTargetResponse.parse(await detail(id)));
});

router.post("/targets/:targetId/practices", async (req, res): Promise<void> => {
  const id = strParam(req, "targetId");
  const input = body(CreatePracticeBody, req, res);
  if (!input) return;
  const [t] = await db.select().from(targetsTable).where(eq(targetsTable.id, id));
  if (!t) return fail(res, 404, "Target not found");
  const [{ max }] = await db
    .select({ max: sql<number>`coalesce(max(${practicesTable.ordinal}), -1)::int` })
    .from(practicesTable)
    .where(eq(practicesTable.targetId, id));
  const [p] = await db
    .insert(practicesTable)
    .values({
      targetId: id,
      title: input.title,
      category: input.category || "general",
      content: input.content,
      enabled: input.enabled ?? true,
      ordinal: max + 1,
    })
    .returning();
  res.status(201).json(CreatePracticeResponse.parse(p));
});

router.patch("/practices/:practiceId", async (req, res): Promise<void> => {
  const id = intParam(req, "practiceId");
  const input = body(UpdatePracticeBody, req, res);
  if (!input) return;
  const [p] = id ? await db.update(practicesTable).set(input).where(eq(practicesTable.id, id)).returning() : [];
  if (!p) return fail(res, 404, "Practice not found");
  res.json(UpdatePracticeResponse.parse(p));
});

router.delete("/practices/:practiceId", async (req, res): Promise<void> => {
  const id = intParam(req, "practiceId");
  if (id) await db.delete(practicesTable).where(eq(practicesTable.id, id));
  res.status(204).end();
});

export default router;
