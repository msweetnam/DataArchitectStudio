/**
 * Large-model test helpers: a deterministic generator for a made-up model of any size (1,000+ tables, 20,000+ fields),
 * bulk seeding straight into the tables, and a stand-in architect that answers conversion, push, chat and review
 * prompts from what the prompt itself shows (so a test proves the prompt carried the right detail).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  db,
  modelsTable,
  diagramsTable,
  entitiesTable,
  attributesTable,
  relationshipsTable,
  targetsTable,
} from "@workspace/db";
import { parseDdl } from "../src/lib/importers/ddl";
import { persistGraph } from "../src/lib/persist";

const AREAS = ["sales", "finance", "inventory", "people", "crm", "logistics", "billing", "support", "marketing", "risk"];
const NOUNS = ["order", "invoice", "shipment", "account", "ledger", "claim", "policy", "ticket", "campaign", "asset", "contract", "payment", "visit", "device", "route"];
const MEASURES = ["amount", "quantity", "rate", "score", "balance", "weight", "duration", "price", "cost", "count"];
const TYPES = ["numeric(18,2)", "integer", "varchar(100)", "date", "timestamp", "boolean", "varchar(20)", "bigint", "numeric(9,4)", "text"];

export type GenTable = { name: string; area: string; definition: string; columns: { name: string; type: string; pk: boolean; nullable: boolean }[]; parent: number | null };

/**
 * A made-up model: `tables` tables of `cols` columns each, in areas of 10 tables, each table after the first in its
 * area pointing at the one before. Fully deterministic: the same arguments always give the same model.
 * Table 500 carries a column no other table has ("rare_lookup_marker"), for lookup tests.
 */
export function generateLargeModel(tables = 1000, cols = 21): GenTable[] {
  const out: GenTable[] = [];
  for (let i = 1; i <= tables; i++) {
    const area = AREAS[Math.floor((i - 1) / 10) % AREAS.length]!;
    const noun = NOUNS[(i * 7) % NOUNS.length]!;
    const name = `${area}_${noun}_${String(i).padStart(4, "0")}`;
    const columns: GenTable["columns"] = [{ name: `${noun}_${i}_id`, type: "integer", pk: true, nullable: false }];
    const parent = (i - 1) % 10 === 0 ? null : i - 2;
    if (parent !== null) {
      const pn = out[parent]!;
      columns.push({ name: pn.columns[0]!.name, type: "integer", pk: false, nullable: false });
    }
    for (let k = 0; columns.length < cols; k++) {
      const m = MEASURES[(i + k) % MEASURES.length]!;
      columns.push({ name: i === 500 && k === 0 ? "rare_lookup_marker" : `${noun}_${m}_${String(k + 1).padStart(2, "0")}`, type: TYPES[(i * 3 + k) % TYPES.length]!, pk: false, nullable: k % 3 !== 0 });
    }
    out.push({ name, area, definition: `Made-up ${noun} records for the ${area} area (table ${i}).`, columns, parent });
  }
  return out;
}

export const TARGET_ID = "test-postgres";

export async function ensureTarget() {
  await db.insert(targetsTable).values({ id: TARGET_ID, name: "Test PostgreSQL", family: "postgres" }).onConflictDoNothing();
  return (await db.select().from(targetsTable)).find((t) => t.id === TARGET_ID)!;
}

/** Seed a model with a logical diagram holding the generated tables, in a few bulk inserts. */
export async function seedLargeLogical(spec: GenTable[]) {
  const [m] = await db.insert(modelsTable).values({ name: `large model ${spec.length}` }).returning();
  const [ld] = await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical" }).returning();
  const ents = await db
    .insert(entitiesTable)
    .values(spec.map((t, i) => ({ diagramId: ld!.id, name: t.name, definition: t.definition, role: "entity", x: (i % 40) * 320, y: Math.floor(i / 40) * 500 })))
    .returning();
  const rows = spec.flatMap((t, i) => t.columns.map((c, k) => ({ entityId: ents[i]!.id, name: c.name, dataType: c.type, isPrimaryKey: c.pk, nullable: c.nullable, ordinal: k })));
  const attrs: (typeof attributesTable.$inferSelect)[] = [];
  for (let i = 0; i < rows.length; i += 2000) attrs.push(...(await db.insert(attributesTable).values(rows.slice(i, i + 2000)).returning()));
  const attrOf = new Map(attrs.map((a) => [`${a.entityId}:${a.name}`, a]));
  const rels = spec.flatMap((t, i) => {
    if (t.parent === null) return [];
    const p = ents[t.parent]!;
    const c = ents[i]!;
    const pk = spec[t.parent]!.columns[0]!.name;
    return [{ diagramId: ld!.id, name: `${p.name}_${c.name}`, parentEntityId: p.id, childEntityId: c.id, cardinality: "zero-or-more", columnPairs: [{ parentAttributeId: attrOf.get(`${p.id}:${pk}`)!.id, childAttributeId: attrOf.get(`${c.id}:${pk}`)!.id }] }];
  });
  for (let i = 0; i < rels.length; i += 2000) await db.insert(relationshipsTable).values(rels.slice(i, i + 2000));
  return { modelId: m!.id, logicalId: ld!.id, entities: ents };
}

/** The WideWorldImporters tables (Microsoft's public sample), as a logical model. */
export async function seedWwiLogical() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const parsed = parseDdl(readFileSync(path.join(here, "wwi", "wwi_tables.sql"), "utf8"));
  const [m] = await db.insert(modelsTable).values({ name: "WideWorldImporters" }).returning();
  const [ld] = await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical" }).returning();
  await persistGraph(ld!.id, parsed.tables, parsed.relationships);
  return { modelId: m!.id, logicalId: ld!.id, tables: parsed.tables.length, fields: parsed.tables.reduce((a, t) => a + t.columns.length, 0) };
}

/** A physical diagram row ready for a conversion. */
export async function physicalRow(modelId: number, logicalId: number, name = "Physical") {
  const [d] = await db
    .insert(diagramsTable)
    .values({ modelId, kind: "physical", targetId: TARGET_ID, sourceDiagramId: logicalId, name, status: "converting", outputFormat: "postgres", architecture: "single" })
    .returning();
  return d!;
}

// ---------------- reading prompts ----------------

export type PromptTable = { name: string; columns: { name: string; type: string; pk: boolean; notNull: boolean }[] };

/** The tables `describeGraph` wrote into a section of a prompt. */
export function tablesIn(text: string): PromptTable[] {
  const out: PromptTable[] = [];
  let cur: PromptTable | null = null;
  for (const line of text.split("\n")) {
    const t = line.match(/^TABLE (\S+) \[/);
    if (t) {
      cur = { name: t[1]!.split(".").pop()!, columns: [] };
      out.push(cur);
      continue;
    }
    const c = line.match(/^ {2}- (\S+) (.+?) ((?:PK |FK |UQ )*)(NULL|NOT NULL)/);
    if (c && cur) cur.columns.push({ name: c[1]!, type: c[2]!, pk: /PK/.test(c[3]!), notNull: c[4] === "NOT NULL" });
  }
  return out;
}

export function section(prompt: string, start: string, end: string): string {
  const i = prompt.indexOf(start);
  if (i < 0) return "";
  const rest = prompt.slice(i + start.length);
  const j = rest.indexOf(end);
  return j < 0 ? rest : rest.slice(0, j);
}

/** The logical tables a conversion step was asked to convert. */
export function conversionNames(prompt: string): string[] {
  const m = prompt.match(/Give tables for EVERY logical table listed in detail \(([^)]*)\)/);
  return m ? m[1]!.split(", ") : [];
}

/** A conversion reply the way the architect writes it: one physical table per logical table, every column kept. */
export function conversionReply(prompt: string, opts: { shared?: boolean } = {}) {
  const names = new Set(conversionNames(prompt));
  const detail = tablesIn(section(prompt, "LOGICAL TABLES TO CONVERT NOW", "\nLOOKUP:")).filter((t) => names.has(t.name));
  const tables = detail.map((t) => ({
    name: t.name.toLowerCase(),
    schema: null,
    role: "entity",
    definition: "",
    source: t.name,
    columns: t.columns.map((c) => [c.name.toLowerCase(), c.type, `${c.pk ? "P" : ""}${c.notNull ? "N" : ""}`, `${t.name}.${c.name}`]),
  }));
  if (opts.shared) tables.push({ name: "shared_calendar", schema: null, role: "dimension", definition: "Shared calendar", source: null as unknown as string, columns: [["calendar_date", "date", "PN", null as unknown as string]] });
  return JSON.stringify({
    approach: "Normalized: the logical model has no facts or dimensions.",
    summary: "Converted as designed.",
    tables,
    relationships: [],
    decisions: [],
    findings: [],
  });
}
