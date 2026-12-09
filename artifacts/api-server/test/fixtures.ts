/**
 * Seeds a logical diagram and the physical diagram generated from it, written straight to the tables (no change
 * log rows), the way a conversion leaves them. Everything after `seedPair` that goes through modelStore is drift.
 */
import { sql } from "drizzle-orm";
import {
  db,
  pool,
  modelsTable,
  diagramsTable,
  entitiesTable,
  attributesTable,
  constraintsTable,
  targetsTable,
  type EntityRow,
  type AttributeRow,
  type ConstraintRow,
} from "@workspace/db";
import { compareDiagrams, type DiffItem } from "../src/lib/compare";

export type ColSpec = { name: string; type: string; pk?: boolean; nullable?: boolean; source?: string };
export type ConsSpec = { name: string; kind: "ak" | "ie" | "check"; columns?: string[]; expression?: string; source?: string };
export type TableSpec = { name: string; source?: string; role?: string; columns: ColSpec[]; constraints?: ConsSpec[] };

export type Side = {
  diagramId: number;
  entity: (name: string) => EntityRow;
  attr: (ref: string) => AttributeRow;
  cons: (ref: string) => ConstraintRow;
};

export type Seeded = { modelId: number; L: Side; P: Side; physicalId: number; logicalId: number };

export async function resetDb() {
  await db.execute(sql`truncate table models, targets restart identity cascade`);
}

export async function closeDb() {
  await pool.end();
}

async function addTables(diagramId: number, tables: TableSpec[], logical: Side | null): Promise<Side> {
  const ents = new Map<string, EntityRow>();
  const attrs = new Map<string, AttributeRow>();
  const cons = new Map<string, ConstraintRow>();
  for (const t of tables) {
    const [e] = await db
      .insert(entitiesTable)
      .values({ diagramId, name: t.name, role: t.role ?? "entity", sourceEntityId: t.source && logical ? logical.entity(t.source).id : null })
      .returning();
    ents.set(t.name, e!);
    for (const [i, c] of t.columns.entries()) {
      const [a] = await db
        .insert(attributesTable)
        .values({
          entityId: e!.id,
          name: c.name,
          dataType: c.type,
          isPrimaryKey: !!c.pk,
          nullable: c.pk ? false : (c.nullable ?? true),
          ordinal: i,
          sourceAttributeId: c.source && logical ? logical.attr(c.source).id : null,
        })
        .returning();
      attrs.set(`${t.name}.${c.name}`, a!);
    }
    for (const k of t.constraints ?? []) {
      const [row] = await db
        .insert(constraintsTable)
        .values({
          entityId: e!.id,
          name: k.name,
          kind: k.kind,
          attributeIds: (k.columns ?? []).map((cn) => attrs.get(`${t.name}.${cn}`)!.id),
          expression: k.expression ?? null,
          sourceConstraintId: k.source && logical ? logical.cons(k.source).id : null,
        })
        .returning();
      cons.set(`${t.name}.${k.name}`, row!);
    }
  }
  const get = <T>(m: Map<string, T>, what: string) => (k: string) => {
    const v = m.get(k);
    if (!v) throw new Error(`fixture has no ${what} ${k}`);
    return v;
  };
  return { diagramId, entity: get(ents, "entity"), attr: get(attrs, "attribute"), cons: get(cons, "constraint") };
}

export async function seedPair(spec: {
  logical: TableSpec[];
  physical: TableSpec[];
  family?: string;
  outputFormat?: string;
}): Promise<Seeded> {
  const [m] = await db.insert(modelsTable).values({ name: "test model" }).returning();
  let targetId: string | null = null;
  if (spec.family) {
    targetId = `test-${spec.family}-${m!.id}`;
    await db.insert(targetsTable).values({ id: targetId, name: `Test ${spec.family}`, family: spec.family });
  }
  const [ld] = await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical" }).returning();
  const [pd] = await db
    .insert(diagramsTable)
    .values({
      modelId: m!.id,
      kind: "physical",
      name: "Physical",
      sourceDiagramId: ld!.id,
      targetId,
      outputFormat: spec.outputFormat ?? null,
      // the conversion finished in the past; every logged edit from here on is after the baseline
      lastSyncedAt: new Date(Date.now() - 60_000),
    })
    .returning();
  const L = await addTables(ld!.id, spec.logical, null);
  const P = await addTables(pd!.id, spec.physical, L);
  return { modelId: m!.id, L, P, logicalId: ld!.id, physicalId: pd!.id };
}

/** Items that count as real drift (not by design, not ignored). */
export function real(items: DiffItem[]) {
  return items.filter((i) => !i.expected && !i.ignored);
}

export function findItem(items: DiffItem[], kind: DiffItem["kind"], status: DiffItem["status"], name: string): DiffItem {
  const it = items.find((i) => i.kind === kind && i.status === status && (i.logical?.name === name || i.physical?.name === name));
  if (!it)
    throw new Error(
      `no ${status} ${kind} "${name}" in:\n${items.map((i) => `  ${i.kind} ${i.status} ${i.logical?.name ?? "-"} / ${i.physical?.name ?? "-"}`).join("\n")}`,
    );
  return it;
}

export async function itemsOf(physicalId: number) {
  return (await compareDiagrams(physicalId)).items;
}
