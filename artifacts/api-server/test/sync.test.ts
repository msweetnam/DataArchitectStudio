import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, attributesTable, constraintsTable, entitiesTable, type SyncState } from "@workspace/db";
import {
  createAttribute,
  createConstraint,
  createEntity,
  deleteEntity,
  getDiagramRow,
  loadDiagramGraph,
  updateAttribute,
  updateEntity,
} from "../src/lib/modelStore";
import { CompareError, outOfSyncCount } from "../src/lib/compare";
import { pull, pushApply, undoBatch } from "../src/lib/sync";
import { seedPair, resetDb, closeDb, itemsOf, findItem, real } from "./fixtures";

before(resetDb);
after(closeDb);

const syncState = async (id: number) => ((await getDiagramRow(id))!.syncState ?? {}) as SyncState;
const count = async (id: number) => outOfSyncCount((await getDiagramRow(id))!);
const entityRow = async (id: number) => (await db.select().from(entitiesTable).where(eq(entitiesTable.id, id)))[0];
const attrRow = async (id: number) => (await db.select().from(attributesTable).where(eq(attributesTable.id, id)))[0];

const seed = () =>
  seedPair({
    logical: [
      {
        name: "Customer",
        columns: [
          { name: "CustomerID", type: "INT", pk: true },
          { name: "FirstName", type: "VARCHAR(50)" },
          { name: "Notes", type: "TEXT" },
        ],
      },
      { name: "Product", columns: [{ name: "ProductID", type: "INT", pk: true }] },
    ],
    physical: [
      {
        name: "customer",
        source: "Customer",
        columns: [
          { name: "customer_id", type: "int", pk: true, source: "Customer.CustomerID" },
          { name: "first_name", type: "varchar(50)", source: "Customer.FirstName" },
        ],
      },
      { name: "product", source: "Product", columns: [{ name: "product_id", type: "int", pk: true, source: "Product.ProductID" }] },
    ],
  });

describe("pull", () => {
  test("creates a logical table from a new physical one, links lineage, and undo puts everything back", async () => {
    const s = await seed();
    const { entity } = await createEntity(s.physicalId, { name: "dim_supplier" }, "user");
    const sid = (await createAttribute(entity.id, { name: "supplier_id", dataType: "int", isPrimaryKey: true }, "user"))!.attribute;
    const sname = (await createAttribute(entity.id, { name: "supplier_name", dataType: "varchar(100)" }, "user"))!.attribute;
    const audit = (await createAttribute(entity.id, { name: "created_at", dataType: "timestamp" }, "user"))!.attribute;
    const ak = (await createConstraint(entity.id, { name: "ak_supplier_name", kind: "ak", attributeIds: [sname.id] }, "user"))!.constraint;

    const item = findItem(await itemsOf(s.physicalId), "entity", "only_physical", "dim_supplier");
    assert.deepEqual([item.expected, item.origin], [false, "physical"]);
    const marksBefore = (await syncState(s.physicalId)).marks ?? {};

    const res = await pull(s.physicalId, [item.key]);
    assert.deepEqual(res.errors, []);
    assert.equal(res.diagramId, s.logicalId);

    const L = await loadDiagramGraph(s.logicalId);
    const supplier = L.entities.find((e) => e.name === "Supplier");
    assert.ok(supplier, "logical Supplier created in the logical naming style");
    const cols = L.attributes.filter((a) => a.entityId === supplier.id).sort((a, b) => a.ordinal - b.ordinal);
    // audit columns stay physical; types use the logical model's own spelling
    assert.deepEqual(
      cols.map((a) => [a.name, a.dataType, a.isPrimaryKey]),
      [
        ["SupplierID", "INT", true],
        ["SupplierName", "VARCHAR(100)", false],
      ],
    );
    const lak = L.constraints.find((c) => c.entityId === supplier.id);
    assert.deepEqual([lak?.kind, lak?.attributeIds], ["ak", [cols[1]!.id]]);

    // physical objects now point at what they were pulled into
    assert.equal((await entityRow(entity.id))!.sourceEntityId, supplier.id);
    assert.equal((await attrRow(sid.id))!.sourceAttributeId, cols[0]!.id);
    assert.equal((await attrRow(sname.id))!.sourceAttributeId, cols[1]!.id);
    assert.equal((await attrRow(audit.id))!.sourceAttributeId, null);
    const [pak] = await db.select().from(constraintsTable).where(eq(constraintsTable.id, ak.id));
    assert.equal(pak!.sourceConstraintId, lak!.id);

    // nothing about Supplier is drift any more, and the pull's own edits do not re-flag
    assert.deepEqual(real(await itemsOf(s.physicalId)), []);
    const st = await syncState(s.physicalId);
    assert.equal(st.batches?.length, 1);
    assert.deepEqual(st.batches![0]!.changeIds, res.changes.map((c) => c.id));

    const undo = await undoBatch(s.physicalId, res.changes.map((c) => c.id));
    assert.deepEqual(undo.errors, []);
    assert.equal((await loadDiagramGraph(s.logicalId)).entities.some((e) => e.name === "Supplier"), false);
    assert.equal((await entityRow(entity.id))!.sourceEntityId, null);
    assert.equal((await attrRow(sid.id))!.sourceAttributeId, null);
    const after = await syncState(s.physicalId);
    assert.deepEqual(after.marks ?? {}, marksBefore);
    assert.deepEqual(after.batches ?? [], []);
    const back = findItem(await itemsOf(s.physicalId), "entity", "only_physical", "dim_supplier");
    assert.deepEqual([back.key, back.expected], [item.key, false]);
  });

  test("copies only the changed physical values onto the logical objects", async () => {
    const s = await seed();
    await updateAttribute(s.P.attr("customer.first_name").id, { nullable: false }, "user");
    await updateEntity(s.P.entity("customer").id, { name: "dim_client" }, "user");

    const items = await itemsOf(s.physicalId);
    const attr = findItem(items, "attribute", "changed", "FirstName");
    const ent = findItem(items, "entity", "changed", "Customer");
    assert.deepEqual(real(items).map((i) => i.key).sort(), [attr.key, ent.key].sort());
    // the name difference on the column is by design and must not be copied
    assert.equal(attr.props.find((p) => p.prop === "name")?.expected, true);

    const res = await pull(s.physicalId, [attr.key, ent.key]);
    assert.deepEqual(res.errors, []);
    const la = (await attrRow(s.L.attr("Customer.FirstName").id))!;
    assert.deepEqual([la.name, la.nullable, la.dataType], ["FirstName", false, "VARCHAR(50)"]);
    assert.equal((await entityRow(s.L.entity("Customer").id))!.name, "Client");
    assert.deepEqual(real(await itemsOf(s.physicalId)), []);
    assert.equal(await count(s.physicalId), 0);

    await undoBatch(s.physicalId, res.changes.map((c) => c.id));
    assert.equal((await attrRow(s.L.attr("Customer.FirstName").id))!.nullable, true);
    assert.equal((await entityRow(s.L.entity("Customer").id))!.name, "Customer");
    assert.equal(real(await itemsOf(s.physicalId)).length, 2);
  });

  test("deletes only the selected logical object whose table was dropped", async () => {
    const s = await seed();
    await deleteEntity(s.P.entity("product").id, "user");
    const items = await itemsOf(s.physicalId);
    const product = findItem(items, "entity", "only_logical", "Product");
    assert.deepEqual([product.expected, product.origin], [false, "physical"]);
    // never converted on purpose; must survive
    const notes = findItem(items, "attribute", "only_logical", "Notes");
    assert.equal(notes.expected, true);

    const res = await pull(s.physicalId, [product.key]);
    assert.deepEqual(res.errors, []);
    const L = await loadDiagramGraph(s.logicalId);
    assert.deepEqual(L.entities.map((e) => e.name), ["Customer"]);
    assert.ok(L.attributes.some((a) => a.id === s.L.attr("Customer.Notes").id));
    assert.deepEqual(real(await itemsOf(s.physicalId)), []);

    await undoBatch(s.physicalId, res.changes.map((c) => c.id));
    assert.ok((await entityRow(s.L.entity("Product").id)), "undo restores the logical entity");
    assert.equal(findItem(await itemsOf(s.physicalId), "entity", "only_logical", "Product").expected, false);
  });

  test("refuses keys that no longer exist", async () => {
    const s = await seed();
    await assert.rejects(pull(s.physicalId, ["entity:only_physical:0:999:stale"]), CompareError);
  });

  test("undo stops at later edits and keeps the batch's marks", async () => {
    const s = await seed();
    await updateAttribute(s.P.attr("customer.first_name").id, { nullable: false }, "user");
    const attr = findItem(await itemsOf(s.physicalId), "attribute", "changed", "FirstName");
    const res = await pull(s.physicalId, [attr.key]);
    // an edit on top of the pulled change blocks undoing it
    await updateAttribute(s.L.attr("Customer.FirstName").id, { definition: "later" }, "user");
    const marks = (await syncState(s.physicalId)).marks;
    const undo = await undoBatch(s.physicalId, res.changes.map((c) => c.id));
    assert.equal(undo.errors.length, 1);
    assert.equal((await attrRow(s.L.attr("Customer.FirstName").id))!.nullable, false);
    assert.deepEqual((await syncState(s.physicalId)).marks, marks);
  });
});

describe("pushApply", () => {
  const supplierLogical = async (s: Awaited<ReturnType<typeof seed>>) => {
    const { entity } = await createEntity(s.logicalId, { name: "Supplier" }, "user");
    const id = (await createAttribute(entity.id, { name: "SupplierID", dataType: "INT", isPrimaryKey: true }, "user"))!.attribute;
    const name = (await createAttribute(entity.id, { name: "SupplierName", dataType: "VARCHAR(100)" }, "user"))!.attribute;
    const item = findItem(await itemsOf(s.physicalId), "entity", "only_logical", "Supplier");
    assert.deepEqual([item.expected, item.origin], [false, "logical"]);
    return { entity, id, name, item };
  };

  test("links new physical objects to their logical source and clears the drift; undo brings it back", async () => {
    const s = await seed();
    const sup = await supplierLogical(s);
    assert.equal(await count(s.physicalId), 1);

    const res = await pushApply(s.physicalId, {
      keys: [sup.item.key],
      // no "source" given: lineage must come from matching by name
      operations: [
        {
          op: "add_table",
          table: "supplier",
          columns: [
            { name: "supplier_id", type: "integer", pk: true },
            { name: "supplier_name", type: "varchar(100)" },
            { name: "loaded_at", type: "timestamp" },
          ],
        },
      ],
      decisions: [],
      findings: [],
      reply: "Added supplier.",
    });
    assert.deepEqual(res.errors, []);

    const P = await loadDiagramGraph(s.physicalId);
    const table = P.entities.find((e) => e.name === "supplier")!;
    assert.equal(table.sourceEntityId, sup.entity.id);
    const col = (n: string) => P.attributes.find((a) => a.entityId === table.id && a.name === n)!;
    assert.equal(col("supplier_id").sourceAttributeId, sup.id.id);
    assert.equal(col("supplier_name").sourceAttributeId, sup.name.id);
    assert.equal(col("loaded_at").sourceAttributeId, null);

    assert.deepEqual(real(await itemsOf(s.physicalId)), []);
    assert.equal(await count(s.physicalId), 0);

    const undo = await undoBatch(s.physicalId, res.changes.map((c) => c.id));
    assert.deepEqual(undo.errors, []);
    assert.equal((await loadDiagramGraph(s.physicalId)).entities.some((e) => e.name === "supplier"), false);
    assert.equal(findItem(await itemsOf(s.physicalId), "entity", "only_logical", "Supplier").expected, false);
    assert.equal(await count(s.physicalId), 1);
  });

  test("a partly failed push leaves the selected items flagged", async () => {
    const s = await seed();
    const sup = await supplierLogical(s);
    const res = await pushApply(s.physicalId, {
      keys: [sup.item.key],
      operations: [
        { op: "add_table", table: "supplier", columns: [{ name: "supplier_id", type: "int", pk: true }] },
        { op: "add_column", table: "no_such_table", column: { name: "supplier_name", type: "varchar(100)" } },
      ],
      decisions: [],
      findings: [],
      reply: "",
    });
    assert.equal(res.errors.length, 1);
    // the table exists and is linked, but its missing column is still logical drift
    const P = await loadDiagramGraph(s.physicalId);
    assert.equal(P.entities.find((e) => e.name === "supplier")?.sourceEntityId, sup.entity.id);
    const missing = findItem(await itemsOf(s.physicalId), "attribute", "only_logical", "SupplierName");
    assert.deepEqual([missing.expected, missing.origin], [false, "logical"]);
    assert.ok((await count(s.physicalId))! >= 1);
  });
});
