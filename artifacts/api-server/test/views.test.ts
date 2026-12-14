import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, diagramsTable, relationshipsTable, transformationsTable } from "@workspace/db";
import { deleteEntity, undoLast, getFullDiagram } from "../src/lib/modelStore";
import { listViews, listModelViews, getView, createView, updateView, deleteView, expandView, ViewRuleError } from "../src/lib/views";
import { seedPair, resetDb, closeDb } from "./fixtures";

before(resetDb);
after(closeDb);

const t = (name: string) => ({ name, columns: [{ name: "id", type: "Integer", pk: true }] });

async function seed() {
  const s = await seedPair({
    logical: [t("Customer"), t("Order"), t("Product"), t("Supplier")],
    physical: [t("customer_raw"), t("customer"), t("dim_customer"), t("fact_sales")],
  });
  const L = (n: string) => s.L.entity(n).id;
  const P = (n: string) => s.P.entity(n).id;
  return { s, L, P };
}

const memberIds = async (viewId: number) => (await getView(viewId))!.members.map((m) => m.entityId).sort((a, b) => a - b);

describe("views", () => {
  test("a table can be in many views; a view only holds tables of its own model", async () => {
    const { s, L, P } = await seed();
    const a = await createView(s.logicalId, { name: "Sales", entityIds: [L("Customer"), L("Order")] });
    const b = await createView(s.logicalId, { name: "Customers", entityIds: [L("Customer")] });
    assert.deepEqual(await memberIds(a.id), [L("Customer"), L("Order")].sort((x, y) => x - y));
    assert.deepEqual(await memberIds(b.id), [L("Customer")]);

    // tables of the physical model cannot join a logical view, on create or update
    await assert.rejects(createView(s.logicalId, { name: "Mixed", entityIds: [L("Customer"), P("customer")] }), ViewRuleError);
    await assert.rejects(updateView(a.id, { addEntityIds: [P("customer")] }), /one model only/);
    assert.equal((await listViews(s.logicalId)).length, 2, "the rejected view was not created");
    assert.deepEqual(await memberIds(a.id), [L("Customer"), L("Order")].sort((x, y) => x - y));

    // the diagram payload and the model list carry the views
    const full = await getFullDiagram(s.logicalId);
    assert.equal(full!.views.length, 2);
    const mv = await listModelViews(s.modelId);
    assert.deepEqual(mv.map((v) => [v.name, v.diagramId, v.tableCount]), [["Sales", s.logicalId, 2], ["Customers", s.logicalId, 1]]);
  });

  test("nesting organizes only: same-model parents, no loops, children move up on delete", async () => {
    const { s, L } = await seed();
    const top = await createView(s.logicalId, { name: "Top" });
    const child = await createView(s.logicalId, { name: "Child", parentId: top.id, entityIds: [L("Product")] });
    const grand = await createView(s.logicalId, { name: "Grand", parentId: child.id, entityIds: [L("Supplier")] });
    // no membership rules between parent and child
    assert.deepEqual(await memberIds(top.id), []);
    const phys = await createView(s.physicalId, { name: "Physical view" });
    await assert.rejects(updateView(child.id, { parentId: phys.id }), /same model/);
    await assert.rejects(updateView(top.id, { parentId: grand.id }), /inside itself/);
    await updateView(grand.id, { parentId: null, name: "Renamed" });
    assert.equal((await getView(grand.id))!.parentId, null);
    assert.equal((await getView(grand.id))!.name, "Renamed");
    await updateView(grand.id, { parentId: child.id });
    await deleteView(child.id);
    assert.equal((await getView(grand.id))!.parentId, top.id, "nested view moves up to the deleted view's parent");
  });

  test("deleting a table removes it from every view; undo puts it back", async () => {
    const { s, L } = await seed();
    const a = await createView(s.logicalId, { name: "A", entityIds: [L("Customer"), L("Order")] });
    const b = await createView(s.logicalId, { name: "B", entityIds: [L("Customer")] });
    const cust = L("Customer");
    await deleteEntity(cust, "user");
    assert.deepEqual(await memberIds(a.id), [L("Order")]);
    assert.deepEqual(await memberIds(b.id), []);
    await undoLast(s.logicalId);
    assert.ok((await memberIds(a.id)).includes(cust));
    assert.ok((await memberIds(b.id)).includes(cust));
  });

  test("add related tables follows relationships one step", async () => {
    const { s, L } = await seed();
    await db.insert(relationshipsTable).values([
      { diagramId: s.logicalId, parentEntityId: L("Customer"), childEntityId: L("Order") },
      { diagramId: s.logicalId, parentEntityId: L("Product"), childEntityId: L("Order") },
      { diagramId: s.logicalId, parentEntityId: L("Supplier"), childEntityId: L("Product") },
    ]);
    const v = await createView(s.logicalId, { name: "V", entityIds: [L("Customer")] });
    assert.deepEqual(await expandView(v.id, "related"), [L("Order")]);
    const added = await expandView(v.id, "related", [L("Order")]);
    assert.deepEqual(added, [L("Product")]);
    // new tables are placed beside the view's tables, not on top of them
    const m = (await getView(v.id))!.members;
    const order = m.find((x) => x.entityId === L("Order"))!;
    const cust = m.find((x) => x.entityId === L("Customer"))!;
    assert.ok(order.x > cust.x);
  });

  test("add feeder tables walks medallion transformations back through the layers", async () => {
    const { s, P } = await seed();
    await assert.rejects(
      expandView((await createView(s.physicalId, { name: "No layers", entityIds: [P("dim_customer")] })).id, "feeders"),
      /medallion/,
    );
    await db.update(diagramsTable).set({ architecture: "medallion" }).where(eq(diagramsTable.id, s.physicalId));
    await db.insert(transformationsTable).values([
      { diagramId: s.physicalId, name: "land", fromLayer: "source", toLayer: "bronze", targetEntityId: P("customer_raw"), sourceEntityIds: [] },
      { diagramId: s.physicalId, name: "conform", fromLayer: "bronze", toLayer: "silver", targetEntityId: P("customer"), sourceEntityIds: [P("customer_raw")] },
      { diagramId: s.physicalId, name: "dim", fromLayer: "silver", toLayer: "gold", targetEntityId: P("dim_customer"), sourceEntityIds: [P("customer")] },
    ]);
    const v = await createView(s.physicalId, { name: "Customer process", entityIds: [P("dim_customer"), P("fact_sales")] });
    const added = await expandView(v.id, "feeders");
    assert.deepEqual(added, [P("customer"), P("customer_raw")]);
    const m = (await getView(v.id))!.members;
    const x = (n: string) => m.find((e) => e.entityId === P(n))!.x;
    assert.ok(x("customer_raw") < x("customer") && x("customer") < x("dim_customer"), "feeders sit to the left, one column per layer back");
  });
});
