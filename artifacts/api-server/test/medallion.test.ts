import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, diagramsTable, entitiesTable } from "@workspace/db";
import { getDiagramRow, loadDiagramGraph, listSubmodels } from "../src/lib/modelStore";
import { outOfSyncCount } from "../src/lib/compare";
import { applyOperations } from "../src/lib/architect";
import { createLayerSubmodels, listTransformations } from "../src/lib/medallion";
import { computeIssues } from "../src/lib/lint";
import { seedPair, resetDb, closeDb, itemsOf, real } from "./fixtures";

before(resetDb);
after(closeDb);

/** A logical Customer with a medallion physical model: bronze raw feed, silver entity, gold dimension. */
async function seedMedallion() {
  const s = await seedPair({
    family: "fabric",
    logical: [{ name: "Customer", columns: [{ name: "CustomerID", type: "Integer", pk: true }, { name: "Name", type: "String(100)" }] }],
    physical: [
      { name: "customer_raw", source: "Customer", role: "staging", columns: [{ name: "customer_id", type: "STRING", source: "Customer.CustomerID" }, { name: "_ingested_at", type: "TIMESTAMP" }] },
      { name: "customer", source: "Customer", columns: [{ name: "customer_id", type: "INT", pk: true, source: "Customer.CustomerID" }, { name: "name", type: "STRING", source: "Customer.Name" }] },
      { name: "dim_customer", source: "Customer", role: "dimension", columns: [{ name: "customer_key", type: "BIGINT", pk: true }, { name: "customer_id", type: "INT", source: "Customer.CustomerID" }] },
    ],
  });
  await db.update(diagramsTable).set({ architecture: "medallion" }).where(eq(diagramsTable.id, s.physicalId));
  const layers: [string, string][] = [["customer_raw", "bronze"], ["customer", "silver"], ["dim_customer", "gold"]];
  for (const [name, layer] of layers)
    await db.update(entitiesTable).set({ schemaName: layer, options: { layer } }).where(eq(entitiesTable.id, s.P.entity(name).id));
  const g = await loadDiagramGraph(s.physicalId);
  await createLayerSubmodels(s.physicalId, g.entities, new Map());
  return s;
}

describe("medallion", () => {
  test("compare uses the silver layer only, so bronze and gold copies are not drift", async () => {
    const s = await seedMedallion();
    const items = await itemsOf(s.physicalId);
    assert.ok(!items.some((i) => i.physical?.name === "customer_raw" || i.physical?.name === "dim_customer"), "bronze/gold tables are not compared");
    assert.equal(real(items).length, 0);
    assert.equal(await outOfSyncCount((await getDiagramRow(s.physicalId))!), 0);
  });

  test("architect ops add tables to their layer submodel and edit transformations", async () => {
    const s = await seedMedallion();
    const { errors, notes } = await applyOperations(s.physicalId, [
      { op: "add_table", table: "dim_date", schema: "gold", role: "dimension", columns: [{ name: "date_key", type: "INT", pk: true }] },
      {
        op: "add_transformation",
        name: "Conform customer",
        from: "bronze",
        to: "silver",
        target: "silver.customer",
        sources: ["bronze.customer_raw"],
        loadPattern: "merge",
        logic: "dedupe on customer_id",
        columns: [{ column: "customer_id", expression: "CAST(customer_id AS INT)" }],
      },
      { op: "update_transformation", name: "conform customer", set: { loadPattern: "scd2" } },
    ]);
    assert.deepEqual(errors, []);
    assert.equal(notes.length, 2);

    const g = await loadDiagramGraph(s.physicalId);
    const dimDate = g.entities.find((e) => e.name === "dim_date")!;
    assert.equal(dimDate.options.layer, "gold");
    const gold = (await listSubmodels(s.physicalId)).find((x) => x.layer === "gold")!;
    assert.ok(gold.members.some((m) => m.entityId === dimDate.id), "new gold table joins the Gold submodel");

    const [t] = await listTransformations(s.physicalId);
    assert.equal(t!.targetEntityId, s.P.entity("customer").id);
    assert.deepEqual(t!.sourceEntityIds, [s.P.entity("customer_raw").id]);
    assert.equal(t!.loadPattern, "scd2");
    assert.equal(t!.columnMappings.length, 1);

    const r = await applyOperations(s.physicalId, [{ op: "drop_transformation", name: "Conform customer" }]);
    assert.deepEqual(r.errors, []);
    assert.equal((await listTransformations(s.physicalId)).length, 0);
  });

  test("lint flags layer changes that the transformations do not carry downstream", async () => {
    const s = await seedMedallion();
    const issuesOf = async () =>
      (await computeIssues((await getDiagramRow(s.physicalId))!, "fabric")).filter((i) => i.ruleId.startsWith("medallion-"));
    // no transformations yet: every layered table is reported
    assert.equal((await issuesOf()).filter((i) => i.ruleId === "medallion-no-transformation").length, 3);

    const t = (o: object) => ({ op: "add_transformation" as const, ...o });
    const r = await applyOperations(s.physicalId, [
      t({ name: "Ingest customers", from: "source", to: "bronze", target: "customer_raw", sourceSystem: "crm", columns: [{ column: "customer_id", expression: "CustomerId" }, { column: "_ingested_at", expression: "current_timestamp()" }] }),
      t({ name: "Conform customer", from: "bronze", to: "silver", target: "customer", sources: ["customer_raw"], columns: [{ column: "customer_id", expression: "CAST(customer_id AS INT)" }, { column: "name", expression: "NULL" }] }),
      t({ name: "Build dim_customer", from: "silver", to: "gold", target: "dim_customer", sources: ["customer"], columns: [{ column: "customer_key", expression: "xxhash64(customer_id)" }, { column: "customer_id", expression: "customer_id" }] }),
    ]);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(await issuesOf(), []);

    // a new bronze column is neither ingested nor carried into silver
    await applyOperations(s.physicalId, [{ op: "add_column", table: "customer_raw", column: { name: "segment", type: "STRING", nullable: true } }], { actor: "user" });
    const rules = (await issuesOf()).map((i) => i.ruleId).sort();
    assert.deepEqual(rules, ["medallion-not-carried", "medallion-unmapped-column"]);

    // a renamed silver column leaves a stale mapping and an unmapped column
    await applyOperations(s.physicalId, [{ op: "update_column", table: "customer", column: "name", set: { name: "full_name" } }], { actor: "user" });
    const after = (await issuesOf()).filter((i) => i.entityId === s.P.entity("customer").id).map((i) => i.ruleId).sort();
    assert.deepEqual(after, ["medallion-stale-mapping", "medallion-unmapped-column"]);
  });

  test("transformation ops are rejected on single-model diagrams", async () => {
    const s = await seedPair({ logical: [{ name: "A", columns: [{ name: "id", type: "Integer", pk: true }] }], physical: [] });
    const { errors } = await applyOperations(s.physicalId, [{ op: "add_transformation", name: "x", to: "silver" }]);
    assert.equal(errors.length, 1);
  });
});
