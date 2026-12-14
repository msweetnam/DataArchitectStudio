/**
 * Design styles Time series, Document and Key-value: their architects, a fixed design of each through the same apply
 * path the AI takes, the style checks, the Design page view and the logical description they export instead of DDL.
 * AI prompts are checked for structure only.
 */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, findingsTable } from "@workspace/db";
import { loadDesignInputs, type DesignInputs } from "../src/lib/design/data";
import { applyDesign, system, type DesignResult } from "../src/lib/design/run";
import { getDesign } from "../src/lib/design/store";
import { logicalDiagramOf } from "../src/lib/design/problems";
import { createSourcesSample } from "../src/lib/design/sample";
import { reviseSpec, styleDef } from "../src/lib/design/styles";
import { loadDiagramGraph } from "../src/lib/modelStore";
import { seedTargets } from "../src/lib/targetPacks";
import { loadTarget } from "../src/lib/architect";
import { asks } from "../src/lib/conversion";
import { generate } from "../src/lib/generators";
import { documentIssues, keyPlaceholders, keyvalueIssues, timeseriesIssues } from "../src/lib/lintStyles";
import { jsonSchemaType } from "../src/lib/nosqlOutput";
import { resetDb, closeDb } from "./fixtures";

before(async () => {
  await resetDb();
  await seedTargets();
});
after(closeDb);

function handles(inp: DesignInputs) {
  const t = (name: string) => {
    const x = [...inp.idx.tables.values()].find((y) => y.active && y.name.toLowerCase() === name.toLowerCase());
    assert.ok(x, `source table ${name}`);
    return x!;
  };
  const f = (table: string, field: string) => {
    const x = inp.idx.fieldsOf(t(table).id).find((y) => y.name.toLowerCase() === field.toLowerCase());
    assert.ok(x, `field ${table}.${field}`);
    return `F${x!.id}`;
  };
  return { T: (name: string) => `T${t(name).id}`, f };
}

/** Order sales as a measurement by channel over time, a daily rollup, and a series table; one rollup is incomplete. */
function timeseriesDesign(inp: DesignInputs): DesignResult {
  const { T, f } = handles(inp);
  return {
    summary: "Order sales per channel over time.",
    tables: [
      {
        name: "order_sales", kind: "measurement", role: "fact", time_column: "ts", series_key: ["channel"], tags: "channel, status", fields: "quantity, amount",
        retention: "90 days", downsampling: "after 7 days to 1h sums", interval: "irregular (one point per order line)",
        lineage: { from: [T("sales_orders"), T("order_lines")] },
        columns: [
          { name: "ts", type: "DateTime", pk: true, nullable: false, from: [f("sales_orders", "order_date")] },
          { name: "channel", type: "String(20)", pk: true, nullable: false, from: [f("sales_orders", "channel")] },
          { name: "status", type: "String(20)", from: [f("sales_orders", "status")] },
          { name: "quantity", type: "Integer", from: [f("order_lines", "quantity")] },
          { name: "amount", type: "Decimal(12,2)", from: [f("order_lines", "unit_price")] },
        ],
      },
      {
        // a role the style does not use: the kind decides
        name: "order_sales_1d", kind: "rollup", role: "dimension", time_column: "ts", series_key: "channel", tags: "channel", fields: "quantity_sum, amount_sum",
        rollup_of: "order_sales", interval: "1d",
        lineage: { from: [T("sales_orders")] },
        columns: [
          { name: "ts", type: "Date", pk: true, from: [f("sales_orders", "order_date")] },
          { name: "channel", type: "String(20)", pk: true, from: [f("sales_orders", "channel")] },
          { name: "quantity_sum", type: "BigInteger", from: [f("order_lines", "quantity")], expression: `sum(${f("order_lines", "quantity")})` },
          { name: "amount_sum", type: "Decimal(14,2)", from: [f("order_lines", "unit_price")] },
        ],
      },
      {
        // no retention and a tag that is a measured value
        name: "price_points", kind: "measurement", time_column: "ts", series_key: "sku, list_price", fields: "price",
        lineage: { from: [T("products")] },
        columns: [
          { name: "ts", type: "DateTime", pk: true, from: [] },
          { name: "sku", type: "String(20)", pk: true, from: [f("products", "sku")] },
          { name: "list_price", type: "Decimal(10,2)", from: [f("products", "list_price")] },
          { name: "price", type: "Decimal(10,2)", from: [f("products", "list_price")] },
        ],
      },
      {
        name: "channel", kind: "series", role: "reference",
        lineage: { from: [T("sales_orders")] },
        columns: [{ name: "channel", type: "String(20)", pk: true, from: [f("sales_orders", "channel")] }],
      },
    ],
  };
}

/** Orders embedding their customer summary and lines; products referenced; one member without its parent. */
function documentDesign(inp: DesignInputs): DesignResult {
  const { T, f } = handles(inp);
  return {
    summary: "Orders with embedded lines; products referenced.",
    tables: [
      {
        name: "orders", role: "entity", access_patterns: ["get an order with its lines", "list a customer's orders"], embedding: "lines embedded (read with the order, bounded); products referenced (shared)",
        lineage: { from: [T("sales_orders"), T("order_lines"), T("customers")] },
        columns: [
          { name: "_id", type: "Integer", pk: true, from: [f("sales_orders", "order_no")] },
          { name: "order_date", type: "Date", nullable: false, from: [f("sales_orders", "order_date")] },
          { name: "customer", type: "Object", nullable: false, from: [f("customers", "cust_no")] },
          { name: "customer.cust_no", type: "Integer", nullable: false, from: [f("customers", "cust_no")] },
          { name: "customer.email", type: "String(255)", from: [f("customers", "email")] },
          { name: "lines", type: "Array<Object>", nullable: false, from: [f("order_lines", "line_no")] },
          { name: "lines.line_no", type: "Integer", nullable: false, from: [f("order_lines", "line_no")] },
          { name: "lines.sku", type: "String(20)", nullable: false, from: [f("order_lines", "sku")] },
          { name: "lines.quantity", type: "Integer", nullable: false, from: [f("order_lines", "quantity")] },
          { name: "shipping.city", type: "String(100)", from: [f("customers", "billing_city")] },
        ],
      },
      {
        // no access patterns stated
        name: "products", role: "entity",
        lineage: { from: [T("products")] },
        columns: [
          { name: "_id", type: "String(20)", pk: true, from: [f("products", "sku")] },
          { name: "product_name", type: "String(200)", from: [f("products", "product_name")] },
          { name: "tags", type: "Array<String>", from: [f("products", "product_name")] },
        ],
      },
    ],
    relationships: [{ parent: "products", child: "orders", columns: [["_id", "lines.sku"]] }],
  };
}

/** Orders as items under their customer, plus an order-by-status item on a hot partition key. */
function keyvalueDesign(inp: DesignInputs): DesignResult {
  const { T, f } = handles(inp);
  return {
    summary: "One table, orders under their customer.",
    tables: [
      {
        name: "customer_order", role: "entity", kv_table: "shop", partition_key: "CUSTOMER#<cust_no>", sort_key: "ORDER#<order_date>#<order_no>",
        key_format: "Orders of a customer sorted by date", access_patterns: "list a customer's orders newest first; get one order of a customer", secondary_indexes: ["gsi1: ORDER#<order_no> / ORDER"],
        lineage: { from: [T("sales_orders")] },
        columns: [
          { name: "pk", type: "String(40)", pk: true, from: [f("sales_orders", "cust_no")], expression: `'CUSTOMER#' || ${f("sales_orders", "cust_no")}` },
          { name: "sk", type: "String(60)", pk: true, from: [f("sales_orders", "order_date"), f("sales_orders", "order_no")] },
          { name: "gsi1pk", type: "String(40)", from: [f("sales_orders", "order_no")] },
          { name: "cust_no", type: "Integer", from: [f("sales_orders", "cust_no")] },
          { name: "order_date", type: "Date", from: [f("sales_orders", "order_date")] },
          { name: "order_no", type: "Integer", from: [f("sales_orders", "order_no")] },
        ],
      },
      {
        // hot partition, a key part that is not an attribute, no access patterns, no table
        name: "order_by_status", role: "entity", partition_key: "STATUS#<status>", sort_key: "<order_ts>",
        lineage: { from: [T("sales_orders")] },
        columns: [
          { name: "pk", type: "String(40)", pk: true, from: [f("sales_orders", "status")] },
          { name: "status", type: "String(20)", from: [f("sales_orders", "status")] },
        ],
      },
    ],
  };
}

const rulesOf = (v: Awaited<ReturnType<typeof getDesign>>) => {
  const name = (id: number) => v.tables.find((t) => t.entityId === id)!.name;
  return v.styleChecks.map((c) => `${c.ruleId}:${c.entityId ? name(c.entityId) : ""}`).sort();
};

async function graphOf(modelId: number) {
  const d = (await logicalDiagramOf(modelId))!;
  return loadDiagramGraph(d.id);
}

describe("Time series, Document and Key-value design styles", () => {
  test("each has its own architect with practices, and design and revision instructions for its shape", async () => {
    for (const id of ["timeseries", "document", "keyvalue"] as const) {
      const s = styleDef(id);
      assert.equal(s.id, id);
      const t = await loadTarget(s.architectId);
      assert.ok(t, `${id} architect is seeded`);
      assert.equal(t!.family, "logical");
      const prompt = await system(s);
      assert.doesNotMatch(prompt, /Kimball/);
    }
    const ts = await system(styleDef("timeseries"));
    assert.match(ts, /Tags versus fields/, "the Time series practices are in the prompt");
    assert.match(styleDef("timeseries").resultSpec, /"series_key"/);
    assert.match(styleDef("timeseries").resultSpec, /"retention"/);
    assert.match(styleDef("timeseries").resultSpec, /"rollup_of"/);
    const doc = await system(styleDef("document"));
    assert.match(doc, /Embed what is read together and bounded/);
    assert.match(styleDef("document").resultSpec, /Array<Object>/);
    assert.match(reviseSpec(styleDef("document")), /dotted member columns/);
    const kv = await system(styleDef("keyvalue"));
    assert.match(kv, /Composite key formats/);
    assert.match(styleDef("keyvalue").resultSpec, /"partition_key"/);
    assert.match(reviseSpec(styleDef("keyvalue")), /options\.partitionKey/);
    assert.doesNotMatch(reviseSpec(styleDef("keyvalue")), /add_key/);
  });

  test("a Time series design: measurements, rollups and series with their options, checks and JSON description", async () => {
    const modelId = await createSourcesSample("Time series design");
    const inp = await loadDesignInputs(modelId);
    const r = await applyDesign(modelId, timeseriesDesign(inp), { replace: true, style: "timeseries" });
    assert.deepEqual(r.errors, []);
    const v = await getDesign(modelId);
    assert.equal(v.style, "timeseries");
    assert.deepEqual(v.busMatrix, { rows: [], dimensions: [] });
    assert.deepEqual(v.zones, []);
    const sales = v.tables.find((t) => t.name === "order_sales")!;
    assert.equal(sales.role, "fact");
    assert.deepEqual(sales.styleOptions.map((o) => [o.key, o.value]), [
      ["tsKind", "measurement"], ["timeColumn", "ts"], ["seriesKey", "channel"], ["tags", "channel, status"], ["fields", "quantity, amount"],
      ["retention", "90 days"], ["downsampling", "after 7 days to 1h sums"], ["interval", "irregular (one point per order line)"],
    ]);
    assert.equal(sales.styleOptions[1]!.label, "Time column");
    assert.equal(v.tables.find((t) => t.name === "order_sales_1d")!.role, "fact", "a rollup with an unusable role is a fact");
    assert.equal(v.tables.find((t) => t.name === "channel")!.role, "reference");
    assert.deepEqual(rulesOf(v), [
      "ts-no-downsampling:price_points",
      "ts-no-retention:price_points",
      "ts-rollup-no-demand:order_sales_1d",
      "ts-tag-high-cardinality:price_points",
    ]);
    const lint = await db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, v.diagramId!), eq(findingsTable.source, "lint")));
    assert.ok(lint.some((x) => x.ruleId === "ts-no-retention"), "style checks are findings on the logical diagram");
    assert.ok(!lint.some((x) => x.ruleId?.startsWith("star-")));

    const out = generate("timeseries-json", await graphOf(modelId), "Sales");
    assert.equal(out.ext, "json");
    const j = JSON.parse(out.content);
    assert.equal(j.style, "timeseries");
    const m = j.measurements.find((x: { name: string }) => x.name === "order_sales");
    assert.equal(m.timeColumn, "ts");
    assert.deepEqual(m.seriesKey, ["channel"]);
    assert.deepEqual(m.tags.map((x: { name: string }) => x.name), ["channel", "status"]);
    assert.deepEqual(m.fields.map((x: { name: string; type: string }) => [x.name, x.type]), [["quantity", "Integer"], ["amount", "Decimal(12,2)"]]);
    assert.equal(m.retention, "90 days");
    assert.deepEqual(m.rollups, ["order_sales_1d"]);
    assert.equal(j.rollups[0].rollupOf, "order_sales");
    assert.equal(j.rollups[0].interval, "1d");
    assert.deepEqual(j.series.map((x: { name: string; key: string[] }) => [x.name, x.key]), [["channel", ["channel"]]]);
  });

  test("a Document design: embedded objects and arrays as dotted paths, embedding checks and a JSON Schema per collection", async () => {
    const modelId = await createSourcesSample("Document design");
    const inp = await loadDesignInputs(modelId);
    const r = await applyDesign(modelId, documentDesign(inp), { replace: true, style: "document" });
    assert.deepEqual(r.errors, []);
    const v = await getDesign(modelId);
    assert.equal(v.style, "document");
    const orders = v.tables.find((t) => t.name === "orders")!;
    assert.deepEqual(orders.columns.map((c) => c.name).slice(0, 6), ["_id", "order_date", "customer", "customer.cust_no", "customer.email", "lines"], "members follow their parent");
    assert.equal(orders.styleOptions.find((o) => o.key === "accessPatterns")!.value, "get an order with its lines, list a customer's orders");
    assert.deepEqual(rulesOf(v), ["doc-no-access-patterns:products", "doc-no-embedding-rationale:products", "doc-orphan-member:orders"]);

    const j = JSON.parse(generate("document-json-schema", await graphOf(modelId), "Shop").content);
    assert.equal(j.$schema, "https://json-schema.org/draft/2020-12/schema");
    const o = j.$defs.orders;
    assert.equal(o.type, "object");
    assert.deepEqual(o.properties._id, { type: "integer" });
    assert.equal(o.properties.customer.type, "object");
    assert.deepEqual(Object.keys(o.properties.customer.properties), ["cust_no", "email"]);
    assert.deepEqual(o.properties.customer.required, ["cust_no"]);
    assert.equal(o.properties.lines.type, "array");
    assert.deepEqual(Object.keys(o.properties.lines.items.properties), ["line_no", "sku", "quantity"]);
    assert.deepEqual(o.properties.lines.items.properties.sku, { type: "string", maxLength: 20 });
    assert.ok(o.required.includes("lines") && o.required.includes("customer"));
    assert.deepEqual(o.properties.customer.properties.email.type, ["string", "null"], "nullable members allow null");
    assert.deepEqual(o["x-accessPatterns"], ["get an order with its lines, list a customer's orders"]);
    assert.deepEqual(j.$defs.products.properties.tags.type, ["array", "null"]);
    assert.deepEqual(j.$defs.products.properties.tags.items, { type: "string" });
    assert.deepEqual(j["x-references"], [{ from: "orders.lines.sku", to: "products._id" }]);
  });

  test("a Key-value design: key formats, access patterns, indexes, hot partitions and the access model", async () => {
    const modelId = await createSourcesSample("Key-value design");
    const inp = await loadDesignInputs(modelId);
    const r = await applyDesign(modelId, keyvalueDesign(inp), { replace: true, style: "keyvalue" });
    assert.deepEqual(r.errors, []);
    const v = await getDesign(modelId);
    assert.equal(v.style, "keyvalue");
    const item = v.tables.find((t) => t.name === "customer_order")!;
    assert.deepEqual(item.styleOptions.map((o) => o.key), ["kvTable", "partitionKey", "sortKey", "keyFormat", "accessPatterns", "secondaryIndexes"]);
    assert.equal(item.styleOptions.find((o) => o.key === "partitionKey")!.value, "CUSTOMER#<cust_no>");
    assert.deepEqual(rulesOf(v), [
      "kv-hot-partition:order_by_status",
      "kv-key-attribute-missing:order_by_status",
      "kv-no-access-patterns:order_by_status",
      "kv-no-table:order_by_status",
    ]);

    const j = JSON.parse(generate("keyvalue-json", await graphOf(modelId), "Shop").content);
    assert.deepEqual(j.tables.map((t: { name: string }) => t.name), ["shop", "(no table stated)"]);
    const shop = j.tables.find((t: { name: string }) => t.name === "shop");
    const it = shop.itemTypes[0];
    assert.equal(it.partitionKey, "CUSTOMER#<cust_no>");
    assert.equal(it.sortKey, "ORDER#<order_date>#<order_no>");
    assert.deepEqual(it.secondaryIndexes, ["gsi1: ORDER#<order_no> / ORDER"]);
    assert.deepEqual(it.attributes.filter((a: { key: string | null }) => a.key).map((a: { name: string; key: string }) => [a.name, a.key]), [["pk", "partition"], ["sk", "sort"], ["gsi1pk", "index-partition"]]);
    assert.deepEqual(j.accessPatterns, [
      { pattern: "list a customer's orders newest first", itemType: "customer_order" },
      { pattern: "get one order of a customer", itemType: "customer_order" },
    ]);
  });

  test("style checks on their own", () => {
    const e = (id: number, name: string, options: Record<string, string>) => ({ id, name, role: "entity", options, lineage: null }) as never;
    const a = (id: number, entityId: number, name: string, dataType = "String(20)", pk = false) => ({ id, entityId, name, dataType, isPrimaryKey: pk, nullable: true, lineage: null }) as never;
    const ts = { entities: [e(1, "m", {}), e(2, "r", { tsKind: "rollup", timeColumn: "time", seriesKey: "host" })], attributes: [a(1, 2, "host")], relationships: [] } as never;
    assert.deepEqual(timeseriesIssues(ts).map((i) => i.ruleId).sort(), ["ts-no-fields", "ts-no-kind", "ts-rollup-no-demand", "ts-rollup-no-interval", "ts-rollup-no-source", "ts-time-column-missing"]);
    const doc = {
      entities: [e(1, "customers", { accessPatterns: "x" }), e(2, "orders", { accessPatterns: "y" })],
      attributes: [a(1, 1, "_id", "UUID", true), a(2, 1, "orders", "Array<Object>"), a(3, 1, "orders.no", "Integer"), a(4, 1, "address", "String(10)"), a(5, 1, "address.city"), a(6, 2, "meta", "Object")],
      relationships: [],
    } as never;
    assert.deepEqual(documentIssues(doc).map((i) => i.ruleId).sort(), ["doc-array-also-collection", "doc-empty-structure", "doc-no-embedding-rationale", "doc-no-embedding-rationale", "doc-parent-not-structure"]);
    const kv = { entities: [e(1, "config", { partitionKey: "CONFIG", accessPatterns: "get config", kvTable: "app" })], attributes: [a(1, 1, "pk", "String(10)", true)], relationships: [] } as never;
    assert.deepEqual(keyvalueIssues(kv).map((i) => i.ruleId), ["kv-constant-partition-key"]);
    assert.deepEqual(keyPlaceholders("CUSTOMER#<customer_id>#{order_date}"), ["customer_id", "order_date"]);
    assert.deepEqual(jsonSchemaType("Decimal(10,2)"), { type: "number" });
    assert.deepEqual(jsonSchemaType("DateTime"), { type: "string", format: "date-time" });
    assert.deepEqual(jsonSchemaType("Array<UUID>"), { type: "array", items: { type: "string", format: "uuid" } });
  });

  test("physical conversion is told how to implement each style, not to build a star schema", async () => {
    const pg = (await loadTarget("postgres"))!;
    const ts = asks(pg, true, false, "timeseries");
    assert.match(ts, /Time series logical architect/);
    assert.match(ts, /retention/);
    assert.doesNotMatch(ts, /MEDALLION/);
    assert.match(asks(pg, true, true, "timeseries"), /gold tables that implement the rollups/);
    assert.match(asks(pg, false, false, "document"), /embedded array either as the platform's array\/JSON type or as a child table/);
    assert.match(asks(pg, false, false, "keyvalue"), /partition and sort key formats/);
    for (const s of ["timeseries", "document", "keyvalue"]) assert.match(asks(pg, true, false, s), /Kimball implementation practices do not apply/);
  });
});
