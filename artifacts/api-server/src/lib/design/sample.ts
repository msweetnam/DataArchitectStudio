import { eq } from "drizzle-orm";
import { db, modelsTable, diagramsTable, appFlagsTable } from "@workspace/db";
import { readSource, chunksOf } from "../sources/read";
import { addSource } from "../sources/store";
import { readDemand } from "../demand/read";
import { addDemand, knownFieldNames } from "../demand/store";
import { logger } from "../logger";
import { SAMPLE_SOURCES, SAMPLE_DEMAND } from "./sampleFiles";

const FLAG = "sample:retail-sources-demand";
export const SAMPLE_NAME = "Retail sources and demand (sample)";

/** Create the sources-and-demand sample model from its files (read the same way as uploads). Returns the model id. */
export async function createSourcesSample(name = SAMPLE_NAME): Promise<number> {
  const [m] = await db
    .insert(modelsTable)
    .values({
      name,
      description: "Try the whole flow: a CRM export and the ERP schema both hold customers, a web shop feed holds orders, and two SQL reports and a Tableau workbook show what people use. Open Design to have the architect design the target.",
      sourceType: "sources",
    })
    .returning();
  await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical Model" });
  for (const f of SAMPLE_SOURCES) {
    const buf = Buffer.from(f.content);
    await addSource(m!.id, f.fileName, await readSource({ fileName: f.fileName, chunks: chunksOf(buf), totalBytes: buf.length, keepSamples: true }));
  }
  for (const f of SAMPLE_DEMAND) {
    const r = await readDemand(Buffer.from(f.content), f.fileName, { knownFields: await knownFieldNames(m!.id) });
    await addDemand(m!.id, f.fileName, r);
  }
  return m!.id;
}

/** Seed the sample once. A user who deletes it does not get it back. */
export async function seedSourcesSample() {
  const [flag] = await db.select().from(appFlagsTable).where(eq(appFlagsTable.key, FLAG));
  if (flag) return;
  const id = await createSourcesSample();
  await db.insert(appFlagsTable).values({ key: FLAG }).onConflictDoNothing();
  logger.info({ modelId: id }, "Seeded sources and demand sample model");
}
