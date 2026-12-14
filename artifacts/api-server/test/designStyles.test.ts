/**
 * Design styles: Star schema (Kimball, the default) and OLTP (normalized). A fixed OLTP design goes through the same
 * apply path the AI takes; the style is stored, shown, reviewed by its own checks and handed to physical conversion.
 * AI prompts are checked for structure only.
 */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, findingsTable, practicesTable } from "@workspace/db";
import { loadDesignInputs, type DesignInputs } from "../src/lib/design/data";
import { applyDesign, startDesign, system, type DesignResult } from "../src/lib/design/run";
import { getDesign } from "../src/lib/design/store";
import { logicalDiagramOf } from "../src/lib/design/problems";
import { createSourcesSample } from "../src/lib/design/sample";
import { DESIGN_STYLES, reviseSpec, styleDef } from "../src/lib/design/styles";
import { loadDiagramGraph, updateEntity, getModelDetail } from "../src/lib/modelStore";
import { seedTargets } from "../src/lib/targetPacks";
import { loadTarget } from "../src/lib/architect";
import { asks } from "../src/lib/conversion";
import { oltpIssues } from "../src/lib/lintStyles";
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

const audit = [
  { name: "created_at", type: "DateTime", nullable: false, from: [] },
  { name: "updated_at", type: "DateTime", nullable: false, from: [] },
];

/** A normalized design of the sample: customers, products with a category reference, orders and lines. */
function oltpDesign(inp: DesignInputs): DesignResult {
  const { T, f } = handles(inp);
  return {
    summary: "Customers, Products and Sales subject areas.",
    subject_areas: [
      { name: "Customers", entities: ["customer"] },
      { name: "Products", entities: ["product", "product_category"] },
      { name: "Sales", entities: ["sales_order", "order_line"] },
    ],
    // star-only parts the OLTP style ignores
    processes: [{ name: "Orders", grain: "one row per order", fact: "sales_order" }],
    tables: [
      {
        name: "customer",
        role: "entity",
        definition: "A customer",
        lineage: { from: [T("customers")] },
        columns: [
          { name: "customer_id", type: "BigInteger", pk: true, from: [f("customers", "cust_no")] },
          { name: "customer_number", type: "String(20)", from: [f("customers", "cust_no")] },
          { name: "email", type: "String(255)", from: [f("customers", "email")] },
          ...audit,
        ],
        keys: [{ columns: ["customer_number"] }],
      },
      {
        name: "product_category",
        role: "reference",
        lineage: { from: [T("product_categories")] },
        columns: [
          { name: "product_category_id", type: "BigInteger", pk: true, from: [f("product_categories", "category_id")] },
          { name: "code", type: "String(20)", unique: true, from: [f("product_categories", "category_id")] },
          { name: "description", type: "String(100)", from: [f("product_categories", "category_name")] },
        ],
      },
      {
        name: "product",
        role: "entity",
        subject_area: "Products",
        lineage: { from: [T("products")] },
        // no audit columns, on purpose
        columns: [
          { name: "product_id", type: "BigInteger", pk: true, from: [f("products", "sku")] },
          { name: "sku", type: "String(20)", from: [f("products", "sku")] },
          { name: "product_category_id", type: "BigInteger", from: [f("products", "category_id")] },
        ],
        keys: [{ name: "ak_product_sku", columns: ["sku"] }],
      },
      {
        name: "sales_order",
        role: "entity",
        lineage: { from: [T("sales_orders")] },
        columns: [
          { name: "sales_order_id", type: "BigInteger", pk: true, from: [f("sales_orders", "order_no")] },
          { name: "order_number", type: "Integer", from: [f("sales_orders", "order_no")] },
          { name: "customer_id", type: "BigInteger", from: [f("sales_orders", "cust_no")] },
          // a copy of the customer's email: a transitive dependency
          { name: "customer_email", type: "String(255)", from: [f("customers", "email")] },
          ...audit,
        ],
        keys: [{ columns: ["order_number"] }],
      },
      {
        name: "order_line",
        role: "entity",
        lineage: { from: [T("order_lines")] },
        // only a surrogate key: nothing stops duplicates
        columns: [
          { name: "order_line_id", type: "BigInteger", pk: true, from: [f("order_lines", "order_no"), f("order_lines", "line_no")] },
          { name: "sales_order_id", type: "BigInteger", from: [f("order_lines", "order_no")] },
          { name: "quantity", type: "Integer", from: [f("order_lines", "quantity")] },
          ...audit,
        ],
      },
    ],
    relationships: [
      { parent: "customer", child: "sales_order", columns: [["customer_id", "customer_id"]], cardinality: "zero-or-more" },
      { parent: "sales_order", child: "order_line", columns: [["sales_order_id", "sales_order_id"]], cardinality: "one-or-more" },
      { parent: "product_category", child: "product", columns: [["product_category_id", "product_category_id"]] },
    ],
  };
}

describe("design styles", () => {
  test("each style has its own logical architect in Settings; Star schema keeps the Kimball architect", async () => {
    assert.deepEqual(DESIGN_STYLES.map((s) => s.id), ["star", "oltp"]);
    assert.equal(styleDef("star").architectId, "kimball");
    assert.equal(styleDef(undefined).id, "star", "no style is Star schema");
    for (const s of DESIGN_STYLES) {
      const t = await loadTarget(s.architectId);
      assert.ok(t, `${s.architectId} is seeded`);
      assert.equal(t!.family, "logical");
      const n = await db.select().from(practicesTable).where(eq(practicesTable.targetId, s.architectId));
      assert.ok(n.length >= 5, `${s.architectId} has practices`);
    }
    const oltp = await system(styleDef("oltp"));
    assert.match(oltp, /third normal form|3NF/i);
    assert.match(oltp, /Associative entities for many-to-many/, "the OLTP practices are in the prompt");
    assert.doesNotMatch(oltp, /Kimball/);
    assert.match(await system(), /Kimball/);
    assert.match(styleDef("oltp").resultSpec, /"subject_areas"/);
    assert.match(styleDef("oltp").resultSpec, /"keys"/);
    assert.doesNotMatch(styleDef("oltp").resultSpec, /"grain"/);
    assert.match(reviseSpec(styleDef("oltp")), /"op":"add_key"/);
    assert.doesNotMatch(reviseSpec(styleDef("star")), /add_key/);
  });

  test("an unknown style is refused", async () => {
    const modelId = await createSourcesSample("Unknown style");
    await assert.rejects(() => startDesign(modelId, { style: "snowflake" }), /Unknown design style/);
  });

  test("an OLTP design: style stored and shown, subject areas, natural keys, no bus matrix, normalization issues", async () => {
    const modelId = await createSourcesSample("OLTP design");
    const inp = await loadDesignInputs(modelId);
    const r = await applyDesign(modelId, oltpDesign(inp), { replace: true, style: "oltp" });
    assert.deepEqual(r.errors, []);
    const v = await getDesign(modelId);
    assert.equal(v.style, "oltp");
    assert.equal(v.styleLabel, styleDef("oltp").label);
    assert.deepEqual(v.styles.map((s) => s.id), ["star", "oltp"]);
    assert.deepEqual(v.processes, [], "OLTP has no business processes");
    assert.deepEqual(v.busMatrix, { rows: [], dimensions: [] });
    assert.deepEqual(v.subjectAreas.map((a) => [a.name, a.entityIds.length]), [["Customers", 1], ["Products", 2], ["Sales", 2]]);
    assert.equal(v.tables.find((t) => t.name === "product")!.subjectArea, "Products");
    assert.ok(v.tables.every((t) => ["entity", "reference", "associative"].includes(t.role)));
    assert.ok(v.tables.every((t) => t.grain === null && t.history === null));

    // natural keys became unique keys
    const g = await loadDiagramGraph(v.diagramId!);
    const keyOf = (name: string) => g.constraints.filter((c) => c.kind === "ak" && c.entityId === g.entities.find((e) => e.name === name)!.id);
    assert.equal(keyOf("customer").length, 1);
    assert.equal(keyOf("product")[0]!.name, "ak_product_sku");
    assert.equal(g.relationships.length, 3);

    // the style's own checks
    const rules = v.styleChecks.map((c) => `${c.ruleId}:${g.entities.find((e) => e.id === c.entityId)?.name}`).sort();
    assert.deepEqual(rules, ["oltp-copied-attribute:sales_order", "oltp-no-audit-columns:product", "oltp-no-natural-key:order_line"]);
    const copied = v.styleChecks.find((c) => c.ruleId === "oltp-copied-attribute")!;
    assert.match(copied.message, /sales_order\.customer_email copies customer\.email/);

    // and they are lint findings on the logical diagram
    const lint = await db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, v.diagramId!), eq(findingsTable.source, "lint")));
    assert.ok(lint.some((x) => x.ruleId === "oltp-no-natural-key"));
    assert.ok(!lint.some((x) => x.ruleId?.startsWith("star-")));

    // the model page shows the style on the logical diagram
    const m = await getModelDetail(modelId);
    assert.equal(m!.diagrams.find((d) => d.kind === "logical")!.designStyle, "oltp");
  });

  test("normalization checks: star roles and repeating groups are flagged", () => {
    const e = (id: number, name: string, role: string) => ({ id, name, role, options: {} }) as never;
    const a = (id: number, entityId: number, name: string, pk = false) => ({ id, entityId, name, isPrimaryKey: pk, isUnique: false }) as never;
    const issues = oltpIssues({
      entities: [e(1, "contact", "entity"), e(2, "fact_sales", "fact")],
      attributes: [a(1, 1, "contact_id", true), a(2, 1, "email", false), a(3, 1, "phone1"), a(4, 1, "phone2"), a(5, 1, "phone3"), a(6, 1, "created_at"), a(7, 2, "x", true)],
      relationships: [],
      constraints: [{ id: 1, entityId: 1, kind: "ak", name: "ak_contact_email", attributeIds: [2] }],
    } as never);
    assert.deepEqual(issues.map((i) => i.ruleId).sort(), ["oltp-repeating-group", "oltp-star-role"]);
  });

  test("a star schema design is checked by star rules only, and keeps facts and grains", async () => {
    const modelId = await createSourcesSample("Star style");
    const inp = await loadDesignInputs(modelId);
    const { T, f } = handles(inp);
    const r = await applyDesign(
      modelId,
      {
        summary: "Sales",
        processes: [{ name: "Orders", grain: "one row per order", fact: "fact_order" }],
        tables: [
          { name: "dim_customer", role: "dimension", lineage: { from: [T("customers")] }, columns: [{ name: "customer_key", type: "BigInteger", pk: true, from: [f("customers", "cust_no")] }] },
          { name: "fact_order", role: "fact", grain: "one row per order", process: "Orders", lineage: { from: [T("sales_orders")] }, columns: [{ name: "order_no", type: "Integer", pk: true, from: [f("sales_orders", "order_no")] }, { name: "customer_key", type: "BigInteger", from: [f("sales_orders", "cust_no")] }] },
        ],
        relationships: [{ parent: "dim_customer", child: "fact_order", columns: [["customer_key", "customer_key"]] }],
      },
      { replace: true },
    );
    assert.deepEqual(r.errors, []);
    let v = await getDesign(modelId);
    assert.equal(v.style, "star", "the default style");
    assert.deepEqual(v.subjectAreas, []);
    assert.equal(v.busMatrix.rows.length, 1);
    assert.deepEqual(v.styleChecks, []);
    // a fact that loses its grain is a star schema issue
    const d = (await logicalDiagramOf(modelId))!;
    const fact = (await loadDiagramGraph(d.id)).entities.find((e) => e.name === "fact_order")!;
    await updateEntity(fact.id, { options: {} }, "user");
    v = await getDesign(modelId);
    assert.deepEqual(v.styleChecks.map((c) => c.ruleId), ["star-fact-no-grain"]);
    // redesigning without a style keeps the stored one
    await applyDesign(modelId, { summary: "again", tables: [] }, { replace: true });
    assert.equal((await getDesign(modelId)).style, "star");
  });

  test("physical conversion is asked to implement the OLTP model as normalized, also in a medallion", async () => {
    const pg = (await loadTarget("postgres"))!;
    const oltp = asks(pg, false, false, "oltp");
    assert.match(oltp, /OLTP logical architect/);
    assert.match(oltp, /unique constraint/);
    assert.doesNotMatch(oltp, /MEDALLION/);
    assert.match(asks(pg, false, true, "oltp"), /silver tables that implement the normalized logical model/);
    assert.match(asks(pg, true, false, "star"), /Kimball logical architect/);
    assert.equal(asks(pg, true, false, "star"), asks(pg, true, false), "star schema asks are unchanged");
  });
});
