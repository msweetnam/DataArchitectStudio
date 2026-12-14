import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import "../src/lib/design/manual";
import { db, manualChangesTable, entitiesTable, demandItemsTable, changesTable, transformationsTable, diagramsTable } from "@workspace/db";
import {
  loadDiagramGraph,
  listSubmodels,
  updateAttribute,
  updateEntity,
  deleteEntity,
  createEntity,
  createAttribute,
  createRelationship,
  createDomain,
  deleteDomain,
  undoLast,
} from "../src/lib/modelStore";
import { createSubmodel } from "../src/lib/submodels";
import { saveVersion, listVersions, restoreVersion, renameVersion, deleteVersion, VersionError } from "../src/lib/versions";
import { itemsOf, real, seedPair, resetDb, closeDb } from "./fixtures";

before(resetDb);
after(closeDb);

/** The diagram's content in a form that compares equal when the same rows are back with the same values. */
async function contentOf(diagramId: number) {
  const g = await loadDiagramGraph(diagramId);
  const subs = await listSubmodels(diagramId);
  const tf = (await db.select().from(transformationsTable).where(eq(transformationsTable.diagramId, diagramId))).map(({ updatedAt: _, ...t }) => t);
  const byId = <T extends { id: number }>(xs: T[]) => [...xs].sort((a, b) => a.id - b.id);
  return JSON.parse(JSON.stringify({ e: byId(g.entities), a: byId(g.attributes), c: byId(g.constraints), r: byId(g.relationships), s: subs, t: byId(tf) }));
}

const seed = () =>
  seedPair({
    logical: [
      { name: "Customer", columns: [{ name: "CustomerID", type: "Integer", pk: true }, { name: "Name", type: "String(100)" }] },
      { name: "Order", columns: [{ name: "OrderID", type: "Integer", pk: true }] },
    ],
    physical: [
      { name: "customer", source: "Customer", columns: [{ name: "customer_id", type: "INT", pk: true, source: "Customer.CustomerID" }, { name: "name", type: "VARCHAR(100)", source: "Customer.Name" }], constraints: [{ name: "ak_customer_name", kind: "ak", columns: ["name"] }] },
      { name: "orders", source: "Order", columns: [{ name: "order_id", type: "INT", pk: true, source: "Order.OrderID" }] },
    ],
  });

describe("diagram versions", () => {
  test("restore brings back tables, columns, keys, relationships, positions and submodels; one undo reverts it all", async () => {
    const s = await seed();
    await createRelationship(s.physicalId, { parentEntityId: s.P.entity("customer").id, childEntityId: s.P.entity("orders").id }, "user");
    await createSubmodel(s.physicalId, { name: "Sales", entityIds: [s.P.entity("orders").id] });
    const saved = await contentOf(s.physicalId);
    const v = await saveVersion(s.physicalId, { name: "baseline", note: "before edits" });
    assert.equal(v.tableCount, 2);
    assert.equal(v.relationshipCount, 1);

    // edit: rename a column, move and delete tables, add a table, drop the submodel's member via delete
    await updateAttribute(s.P.attr("customer.name").id, { name: "full_name", dataType: "VARCHAR(200)" }, "user");
    await updateEntity(s.P.entity("customer").id, { definition: "changed" }, "user");
    await db.update(entitiesTable).set({ x: 999, y: 888 }).where(eq(entitiesTable.id, s.P.entity("customer").id));
    await deleteEntity(s.P.entity("orders").id, "user");
    const extra = await createEntity(s.physicalId, { name: "extra" }, "user");
    await createAttribute(extra.entity.id, { name: "id", dataType: "INT", isPrimaryKey: true }, "user");
    const edited = await contentOf(s.physicalId);
    assert.notDeepEqual(edited, saved);

    const r = await restoreVersion(v.id);
    assert.ok(r.changeCount >= 4, `restore logged its changes (${r.changeCount})`);
    assert.deepEqual(await contentOf(s.physicalId), saved, "the diagram is exactly the saved version again, with the same ids");

    // the restore's edits are drift like any other edit on the physical model
    const changes = await db.select().from(changesTable).where(eq(changesTable.diagramId, s.physicalId));
    assert.ok(changes.some((c) => c.objectType === "entity" && c.action === "create" && c.objectId === s.P.entity("orders").id && c.actor === "user"));
    assert.ok(real(await itemsOf(s.physicalId)).length > 0, "compare sees the restore's changes");

    const undone = await undoLast(s.physicalId);
    assert.ok(undone?.summary.startsWith('Undid: Restored version "baseline"'));
    assert.deepEqual(await contentOf(s.physicalId), edited, "one undo puts the edited state back");
  });

  test("on the logical model the restore counts as the user's own changes, and undoing it drops them", async () => {
    const s = await seed();
    const v = await saveVersion(s.logicalId, { name: "start" });
    await db.update(entitiesTable).set({ definition: "edited outside the change log" }).where(eq(entitiesTable.id, s.L.entity("Order").id));
    await restoreVersion(v.id);
    const mine = await db.select().from(manualChangesTable).where(eq(manualChangesTable.diagramId, s.logicalId));
    assert.ok(mine.some((m) => m.objectType === "entity" && m.objectId === s.L.entity("Order").id && m.status === "active"));
    await undoLast(s.logicalId);
    const after = await db.select().from(manualChangesTable).where(eq(manualChangesTable.diagramId, s.logicalId));
    assert.ok(after.every((m) => m.status === "undone"));
  });

  test("undoing a restore brings back a table and submodel added after the version", async () => {
    const s = await seed();
    const v = await saveVersion(s.physicalId, { name: "before new area" });
    const added = await createEntity(s.physicalId, { name: "returns" }, "user");
    await createSubmodel(s.physicalId, { name: "Returns", entityIds: [added.entity.id, s.P.entity("orders").id] });
    const edited = await contentOf(s.physicalId);
    await restoreVersion(v.id);
    assert.equal((await listSubmodels(s.physicalId)).length, 0);
    await undoLast(s.physicalId);
    assert.deepEqual(await contentOf(s.physicalId), edited, "table, submodel and its members are back");
  });

  test("restoring a version that already matches changes nothing", async () => {
    const s = await seed();
    const v = await saveVersion(s.physicalId, { name: "same" });
    const r = await restoreVersion(v.id);
    assert.equal(r.changeCount, 0);
  });

  test("a physical version whose logical tables are gone can't be restored and says why", async () => {
    const s = await seed();
    const v = await saveVersion(s.physicalId, { name: "with orders" });
    await db.delete(entitiesTable).where(eq(entitiesTable.id, s.L.entity("Order").id));
    const [lv] = await listVersions(s.physicalId);
    assert.equal(lv!.valid, false);
    assert.match(lv!.problems.join(" "), /logical table Order/);
    await assert.rejects(restoreVersion(v.id), (e: unknown) => e instanceof VersionError && e.status === 409);
  });

  test("a version that uses a deleted domain is invalid", async () => {
    const s = await seed();
    const dom = await createDomain(s.modelId, { name: "Money", dataType: "Decimal(12,2)" }, "user");
    await updateAttribute(s.P.attr("customer.name").id, { domainId: dom.id }, "user");
    await saveVersion(s.physicalId, { name: "uses money" });
    assert.equal((await listVersions(s.physicalId))[0]!.valid, true);
    await deleteDomain(dom.id, "user");
    const [lv] = await listVersions(s.physicalId);
    assert.equal(lv!.valid, false);
    assert.match(lv!.problems.join(" "), /domain Money/);
  });

  test("a logical version whose demand items were removed is invalid", async () => {
    const s = await seed();
    const [item] = await db.insert(demandItemsTable).values({ modelId: s.modelId, kind: "measure", name: "Revenue", matchKey: "m:revenue" }).returning();
    await db
      .update(entitiesTable)
      .set({ lineage: { sourceTableIds: [], joins: [], filters: [], notes: "", demandItemIds: [item!.id] } })
      .where(eq(entitiesTable.id, s.L.entity("Customer").id));
    await saveVersion(s.logicalId, { name: "with demand" });
    assert.equal((await listVersions(s.logicalId))[0]!.valid, true);
    await db.update(demandItemsTable).set({ removedAt: new Date() }).where(eq(demandItemsTable.id, item!.id));
    const [lv] = await listVersions(s.logicalId);
    assert.equal(lv!.valid, false);
    assert.match(lv!.problems.join(" "), /demand item Revenue/);
  });

  test("versions can be renamed and deleted; a busy diagram can't be restored", async () => {
    const s = await seed();
    const v = await saveVersion(s.physicalId, { name: "one" });
    const renamed = await renameVersion(v.id, { name: "renamed", note: "a note" });
    assert.equal(renamed.name, "renamed");
    assert.equal(renamed.note, "a note");
    await db.update(diagramsTable).set({ status: "updating" }).where(eq(diagramsTable.id, s.physicalId));
    await assert.rejects(restoreVersion(v.id), (e: unknown) => e instanceof VersionError && e.status === 409);
    await db.update(diagramsTable).set({ status: "ready" }).where(eq(diagramsTable.id, s.physicalId));
    await deleteVersion(v.id);
    assert.equal((await listVersions(s.physicalId)).length, 0);
  });
});
