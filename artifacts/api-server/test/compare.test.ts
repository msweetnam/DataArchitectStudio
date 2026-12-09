import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { createAttribute, createConstraint, createEntity, deleteEntity, updateAttribute } from "../src/lib/modelStore";
import { loadCompareContext, matchGraphs, setPair, setIgnored, setMarks, markKey, outOfSyncCount } from "../src/lib/compare";
import { getDiagramRow } from "../src/lib/modelStore";
import { seedPair, resetDb, closeDb, itemsOf, findItem, real } from "./fixtures";

before(resetDb);
after(closeDb);

const count = async (physicalId: number) => outOfSyncCount((await getDiagramRow(physicalId))!);

describe("matching", () => {
  test("lineage, name and column-set matches", async () => {
    const s = await seedPair({
      logical: [
        {
          name: "Customer",
          columns: [
            { name: "CustomerID", type: "INT", pk: true },
            { name: "FirstName", type: "VARCHAR(50)" },
            { name: "Email", type: "VARCHAR(100)" },
          ],
          constraints: [{ name: "AK_Customer_Email", kind: "ak", columns: ["Email"] }],
        },
        { name: "Product", columns: [{ name: "ProductID", type: "INT", pk: true }] },
      ],
      physical: [
        {
          // renamed on purpose; only lineage links it to Customer
          name: "party",
          source: "Customer",
          columns: [
            { name: "customer_id", type: "int", pk: true, source: "Customer.CustomerID" },
            { name: "first_name", type: "varchar(50)" },
            { name: "email", type: "varchar(100)", source: "Customer.Email" },
          ],
          constraints: [{ name: "uq_party_mail", kind: "ak", columns: ["email"] }],
        },
        { name: "dim_products", columns: [{ name: "product_id", type: "int", pk: true }] },
      ],
    });
    const mt = matchGraphs(await loadCompareContext(s.physicalId));
    const by = (list: typeof mt.entities, l: number) => list.find((m) => m.L === l);

    assert.deepEqual(by(mt.entities, s.L.entity("Customer").id), { L: s.L.entity("Customer").id, P: s.P.entity("party").id, by: "lineage" });
    assert.deepEqual(by(mt.entities, s.L.entity("Product").id), { L: s.L.entity("Product").id, P: s.P.entity("dim_products").id, by: "name" });
    assert.equal(by(mt.attributes, s.L.attr("Customer.CustomerID").id)?.by, "lineage");
    assert.equal(by(mt.attributes, s.L.attr("Customer.FirstName").id)?.P, s.P.attr("party.first_name").id);
    assert.equal(by(mt.attributes, s.L.attr("Customer.FirstName").id)?.by, "name");
    // different names, same columns
    assert.deepEqual(by(mt.constraints, s.L.cons("Customer.AK_Customer_Email").id), {
      L: s.L.cons("Customer.AK_Customer_Email").id,
      P: s.P.cons("party.uq_party_mail").id,
      by: "columns",
    });
    assert.equal(mt.restEntitiesL.length + mt.restEntitiesP.length, 0);
  });

  test("manual pairs win over names, and unpairing breaks lineage", async () => {
    const s = await seedPair({
      logical: [{ name: "Customer", columns: [{ name: "CustomerID", type: "INT", pk: true }] }],
      physical: [
        { name: "customer", source: "Customer", columns: [{ name: "customer_id", type: "int", pk: true }] },
        { name: "client", columns: [{ name: "client_id", type: "int", pk: true }] },
      ],
    });
    const lid = s.L.entity("Customer").id;
    const entityMatch = async () => matchGraphs(await loadCompareContext(s.physicalId)).entities.find((m) => m.L === lid);

    assert.deepEqual(await entityMatch(), { L: lid, P: s.P.entity("customer").id, by: "lineage" });

    await setPair(s.physicalId, { kind: "entity", logicalId: lid, physicalId: s.P.entity("client").id, action: "pair" });
    assert.deepEqual(await entityMatch(), { L: lid, P: s.P.entity("client").id, by: "pair" });

    await setPair(s.physicalId, { kind: "entity", logicalId: lid, physicalId: s.P.entity("client").id, action: "reset" });
    await setPair(s.physicalId, { kind: "entity", logicalId: lid, physicalId: s.P.entity("customer").id, action: "unpair" });
    // lineage and name both point at "customer", but it was unpaired; nothing else matches either
    assert.equal(await entityMatch(), undefined);

    await setPair(s.physicalId, { kind: "entity", logicalId: lid, physicalId: s.P.entity("customer").id, action: "reset" });
    assert.equal((await entityMatch())?.by, "lineage");
  });
});

describe("by-design vs real drift", () => {
  const spec = () =>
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
            { name: "customer_id", type: "bigint", pk: true, source: "Customer.CustomerID" },
            { name: "first_name", type: "varchar(50)", nullable: false, source: "Customer.FirstName" },
            { name: "created_at", type: "timestamp", nullable: false },
          ],
          constraints: [{ name: "ix_customer_first_name", kind: "ie", columns: ["first_name"] }],
        },
        { name: "product", source: "Product", columns: [{ name: "product_id", type: "int", pk: true, source: "Product.ProductID" }] },
      ],
    });

  test("differences nobody touched since the baseline are the architect's choice", async () => {
    const s = await spec();
    const items = await itemsOf(s.physicalId);
    assert.deepEqual(real(items), []);

    const firstName = findItem(items, "attribute", "changed", "FirstName");
    assert.equal(firstName.expected, true);
    assert.match(firstName.expectedReason!, /Unchanged since the last conversion/);
    assert.deepEqual(
      firstName.props.map((p) => [p.prop, p.changedOn, p.expected]),
      [
        ["name", "none", true],
        ["nullable", "none", true],
      ],
    );

    assert.match(findItem(items, "attribute", "only_physical", "created_at").expectedReason!, /Audit/);
    assert.match(findItem(items, "constraint", "only_physical", "ix_customer_first_name").expectedReason!, /index/);
    assert.match(findItem(items, "attribute", "only_logical", "Notes").expectedReason!, /Folded or dropped/);
    assert.equal(await count(s.physicalId), 0);
  });

  test("naming and compatible type differences stay by design even after an edit", async () => {
    const s = await spec();
    await updateAttribute(s.L.attr("Customer.CustomerID").id, { dataType: "INTEGER" }, "user");
    const it = findItem(await itemsOf(s.physicalId), "attribute", "changed", "CustomerID");
    assert.equal(it.props.find((p) => p.prop === "dataType")?.changedOn, "logical");
    assert.equal(it.expected, true);
    assert.equal(it.expectedReason, "Only naming-convention or type-mapping differences");
  });

  test("logical edits become real drift and count as out of sync", async () => {
    const s = await spec();
    await updateAttribute(s.L.attr("Customer.FirstName").id, { dataType: "VARCHAR(100)" }, "user");
    await createEntity(s.logicalId, { name: "Supplier" }, "user");

    const items = await itemsOf(s.physicalId);
    const firstName = findItem(items, "attribute", "changed", "FirstName");
    assert.equal(firstName.expected, false);
    assert.equal(firstName.origin, "logical");
    const type = firstName.props.find((p) => p.prop === "dataType")!;
    assert.deepEqual([type.logical, type.physical, type.expected], ["VARCHAR(100)", "varchar(50)", false]);
    // the untouched nullable difference is still by design
    assert.equal(firstName.props.find((p) => p.prop === "nullable")?.expected, true);

    const supplier = findItem(items, "entity", "only_logical", "Supplier");
    assert.deepEqual([supplier.expected, supplier.origin], [false, "logical"]);
    assert.equal(await count(s.physicalId), 2);
  });

  test("physical-side edits are drift but do not count as out of sync", async () => {
    const s = await spec();
    await createAttribute(s.P.entity("customer").id, { name: "loyalty_tier", dataType: "varchar(10)" }, "user");
    await createEntity(s.physicalId, { name: "dim_date" }, "user");
    await deleteEntity(s.P.entity("product").id, "user");

    const items = await itemsOf(s.physicalId);
    const tier = findItem(items, "attribute", "only_physical", "loyalty_tier");
    assert.deepEqual([tier.expected, tier.origin], [false, "physical"]);
    assert.match(findItem(items, "entity", "only_physical", "dim_date").expectedReason!, /Date dimension/);
    assert.equal(findItem(items, "entity", "only_physical", "dim_date").expected, true);
    const product = findItem(items, "entity", "only_logical", "Product");
    assert.deepEqual([product.expected, product.origin], [false, "physical"]);
    assert.equal(await count(s.physicalId), 0);
  });

  test("a physical table whose logical source was deleted is real drift from the logical side", async () => {
    const s = await spec();
    await deleteEntity(s.L.entity("Product").id, "user");
    const it = findItem(await itemsOf(s.physicalId), "entity", "only_physical", "product");
    assert.deepEqual([it.expected, it.origin], [false, "logical"]);
    assert.equal(await count(s.physicalId), 1);
  });

  test("import and system edits are not drift", async () => {
    const s = await spec();
    await updateAttribute(s.L.attr("Customer.FirstName").id, { dataType: "VARCHAR(100)" }, "system");
    await updateAttribute(s.L.attr("Customer.CustomerID").id, { definition: "imported" }, "import");
    assert.deepEqual(real(await itemsOf(s.physicalId)), []);
  });

  test("a sync mark newer than the edit makes it by design again", async () => {
    const s = await spec();
    await updateAttribute(s.L.attr("Customer.FirstName").id, { dataType: "VARCHAR(100)" }, "user");
    assert.equal(await count(s.physicalId), 1);
    await setMarks(s.physicalId, [markKey("L", "attribute", s.L.attr("Customer.FirstName").id)]);
    assert.equal(findItem(await itemsOf(s.physicalId), "attribute", "changed", "FirstName").expected, true);
    // a later edit is drift again (marks have millisecond resolution)
    await new Promise((r) => setTimeout(r, 5));
    await updateAttribute(s.L.attr("Customer.FirstName").id, { dataType: "VARCHAR(120)" }, "user");
    assert.equal(await count(s.physicalId), 1);
  });

  test("Fabric Warehouse platform limits are by design", async () => {
    const make = (family?: string) =>
      seedPair({
        family,
        outputFormat: family ? "fabric-warehouse" : undefined,
        logical: [{ name: "Customer", columns: [{ name: "CustomerID", type: "INT", pk: true }, { name: "Email", type: "VARCHAR(100)" }] }],
        physical: [
          {
            name: "customer",
            source: "Customer",
            columns: [
              { name: "customer_id", type: "int", pk: true, source: "Customer.CustomerID" },
              { name: "email", type: "varchar(100)", source: "Customer.Email" },
            ],
          },
        ],
      });
    for (const family of ["fabric", undefined]) {
      const s = await make(family);
      await createConstraint(s.L.entity("Customer").id, { name: "IE_Customer_Email", kind: "ie", attributeIds: [s.L.attr("Customer.Email").id] }, "user");
      const it = findItem(await itemsOf(s.physicalId), "constraint", "only_logical", "IE_Customer_Email");
      if (family) assert.deepEqual([it.expected, it.expectedReason], [true, "Fabric has no user-defined indexes"]);
      else assert.deepEqual([it.expected, it.origin], [false, "logical"]);
    }
  });
});

describe("ignored differences", () => {
  test("an ignore lapses as soon as the values change again", async () => {
    const s = await seedPair({
      logical: [{ name: "Customer", columns: [{ name: "CustomerID", type: "INT", pk: true }, { name: "FirstName", type: "VARCHAR(50)" }] }],
      physical: [
        {
          name: "customer",
          source: "Customer",
          columns: [
            { name: "customer_id", type: "int", pk: true, source: "Customer.CustomerID" },
            { name: "first_name", type: "varchar(50)", source: "Customer.FirstName" },
          ],
        },
      ],
    });
    const aid = s.L.attr("Customer.FirstName").id;
    await updateAttribute(aid, { definition: "Given name" }, "user");
    const first = findItem(await itemsOf(s.physicalId), "attribute", "changed", "FirstName");
    assert.equal(first.ignored, false);

    await setIgnored(s.physicalId, [first.key], true);
    const ignored = findItem(await itemsOf(s.physicalId), "attribute", "changed", "FirstName");
    assert.deepEqual([ignored.key, ignored.ignored], [first.key, true]);
    assert.equal(await count(s.physicalId), 0);

    await updateAttribute(aid, { definition: "Given name of the customer" }, "user");
    const again = findItem(await itemsOf(s.physicalId), "attribute", "changed", "FirstName");
    assert.notEqual(again.key, first.key);
    assert.equal(again.ignored, false);
    assert.equal(await count(s.physicalId), 1);

    await setIgnored(s.physicalId, [again.key], true);
    await setIgnored(s.physicalId, [again.key], false);
    assert.equal(findItem(await itemsOf(s.physicalId), "attribute", "changed", "FirstName").ignored, false);
  });
});
