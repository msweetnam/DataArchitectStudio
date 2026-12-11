/**
 * Part 3: the architect designs the target. Deterministic tests use a fixed design (the same format the AI returns)
 * on the shipped sample; the AI tests run the real architect on the sample and skip when AI is not configured.
 */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { and, eq } from "drizzle-orm";
import { db, findingsTable, designAssumptionsTable, designProposalsTable } from "@workspace/db";
import { readSource, chunksOf } from "../src/lib/sources/read";
import { addSource, getSources, removePreview, removeSource, restoreSource, rereadSource, setLinkStatus } from "../src/lib/sources/store";
import { loadDesignInputs, type DesignInputs } from "../src/lib/design/data";
import { acceptUpdate, undoUpdate, applyUpdate } from "../src/lib/design/updates";
import { listManual, keepMine, useSource, setManualLocked, setManualLockedMany } from "../src/lib/design/manual";
import { convertLogicalModelToSource } from "../src/lib/design/convert";
import { applyDesign, applyProposal, proposeForChanges, startDesign, reviseAssumption, type DesignResult } from "../src/lib/design/run";
import { getDesign, setTableLineage, traceAttribute } from "../src/lib/design/store";
import { syncLineageFindings, logicalDiagramOf } from "../src/lib/design/problems";
import { createSourcesSample } from "../src/lib/design/sample";
import { SAMPLE_SOURCES } from "../src/lib/design/sampleFiles";
import { loadDiagramGraph, updateAttribute, updateEntity, revertChange, deleteAttribute, updateRelationship, createConstraint, updateConstraint } from "../src/lib/modelStore";
import { generate } from "../src/lib/generators";
import { isConfigured, loadAiSettings } from "../src/lib/ai";
import { getDemand } from "../src/lib/demand/store";
import { resetDb, closeDb } from "./fixtures";

before(resetDb);
after(closeDb);

/** Handles for the sample: table by name, field as F<id>, demand item as D<id>. */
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
  const d = (pred: (i: DesignInputs["items"][number]) => boolean, what: string) => {
    const x = inp.items.find(pred);
    assert.ok(x, `demand item ${what} (have ${inp.items.map((i) => `${i.kind} ${i.name}`).join(", ")})`);
    return `D${x!.id}`;
  };
  return { t, T: (name: string) => `T${t(name).id}`, f, d };
}

/** A fixed design for the sample: two facts, conformed customer/product/date dimensions, a merged customer. */
function fixedDesign(inp: DesignInputs): DesignResult {
  const { T, f, d } = handles(inp);
  const measure = (re: RegExp) => d((i) => i.kind === "measure" && re.test(i.name), String(re));
  const net = measure(/net/i);
  const gross = measure(/^revenue$|gross/i);
  const qty = d((i) => /quantity/i.test(i.name), "quantity");
  const tier = d((i) => /loyalty/i.test(i.name), "loyalty tier");
  return {
    summary: "Sales lines fact at order line grain; customer merged from CRM and ERP.",
    processes: [
      { name: "Order lines", grain: "one row per order line", fact: "fact_sales_line", description: "ERP order lines" },
      { name: "Web orders", grain: "one row per web order item", fact: "fact_web_order_item", description: "web shop feed" },
    ],
    tables: [
      {
        name: "dim_customer",
        role: "dimension",
        history: "SCD2",
        definition: "A customer, combined from CRM and ERP by email",
        lineage: { from: [T("crm_customers"), T("customers")], joins: [{ left: [f("crm_customers", "email")], right: [f("customers", "email")], kind: "full", note: "same person" }], serves: [tier] },
        columns: [
          { name: "customer_key", type: "BigInteger", pk: true, from: [f("customers", "cust_no"), f("crm_customers", "customer_id")] },
          { name: "email", type: "String(255)", from: [f("crm_customers", "email"), f("customers", "email")] },
          { name: "full_name", type: "String(200)", from: [f("crm_customers", "full_name"), f("customers", "legal_name")], expression: `COALESCE(${f("crm_customers", "full_name")}, ${f("customers", "legal_name")})` },
          { name: "segment", type: "String(50)", from: [f("crm_customers", "segment")] },
          { name: "loyalty_tier", type: "String(20)", from: [f("crm_customers", "loyalty_tier")], serves: [tier] },
          { name: "country_code", type: "String(2)", from: [f("customers", "country_code")] },
        ],
      },
      {
        name: "dim_product",
        role: "dimension",
        history: "SCD1",
        lineage: { from: [T("products"), T("product_categories")], joins: [{ left: [f("products", "category_id")], right: [f("product_categories", "category_id")], kind: "left" }] },
        columns: [
          { name: "product_key", type: "BigInteger", pk: true, from: [f("products", "sku")] },
          { name: "sku", type: "String(20)", from: [f("products", "sku")] },
          { name: "category_name", type: "String(100)", from: [f("product_categories", "category_name")] },
          { name: "list_price", type: "Decimal(10,2)", from: [f("products", "list_price")] },
        ],
      },
      {
        name: "dim_date",
        role: "dimension",
        lineage: { from: [T("sales_orders")] },
        columns: [{ name: "date_key", type: "Integer", pk: true, from: [f("sales_orders", "order_date")] }],
      },
      {
        name: "fact_sales_line",
        role: "fact",
        grain: "one row per order line",
        process: "Order lines",
        lineage: {
          from: [T("order_lines"), T("sales_orders")],
          joins: [{ left: [f("order_lines", "order_no")], right: [f("sales_orders", "order_no")], kind: "inner" }],
          filters: [`${T("sales_orders")}.status <> 'cancelled'`],
          serves: [net, gross],
        },
        columns: [
          { name: "order_no", type: "Integer", pk: true, from: [f("order_lines", "order_no")] },
          { name: "line_no", type: "Integer", pk: true, from: [f("order_lines", "line_no")] },
          { name: "date_key", type: "Integer", from: [f("sales_orders", "order_date")] },
          { name: "customer_key", type: "BigInteger", from: [f("sales_orders", "cust_no")] },
          { name: "product_key", type: "BigInteger", from: [f("order_lines", "sku")] },
          { name: "quantity", type: "Integer", from: [f("order_lines", "quantity")], serves: [qty] },
          { name: "net_amount", type: "Decimal(14,2)", expression: `${f("order_lines", "quantity")} * ${f("order_lines", "unit_price")} * (1 - ${f("order_lines", "discount_pct")})`, serves: [net] },
          { name: "gross_amount", type: "Decimal(14,2)", expression: `${f("order_lines", "quantity")} * ${f("products", "list_price")}`, serves: [gross] },
        ],
      },
      {
        name: "fact_web_order_item",
        role: "fact",
        grain: "one row per web order item",
        process: "Web orders",
        lineage: { from: [T("web_orders")] },
        columns: [
          { name: "web_order_id", type: "String(20)", pk: true, from: [f("web_orders", "web_order_id")] },
          { name: "date_key", type: "Integer", from: [f("web_orders", "ordered_at")] },
          { name: "customer_key", type: "BigInteger", from: [f("web_orders", "customer_email")] },
        ],
      },
    ],
    relationships: [
      { parent: "dim_customer", child: "fact_sales_line", columns: [["customer_key", "customer_key"]] },
      { parent: "dim_product", child: "fact_sales_line", columns: [["product_key", "product_key"]] },
      { parent: "dim_date", child: "fact_sales_line", columns: [["date_key", "date_key"]] },
      { parent: "dim_customer", child: "fact_web_order_item", columns: [["customer_key", "customer_key"]] },
      { parent: "dim_date", child: "fact_web_order_item", columns: [["date_key", "date_key"]] },
    ],
    assumptions: [
      { kind: "merge", title: "CRM and ERP customers are the same people, matched by email", reason: "Both hold customers with an email", tables: ["dim_customer"], sources: [T("crm_customers"), T("customers")] },
      { kind: "interpretation", title: "Revenue is shown both net and gross", reason: "The two reports calculate it differently", columns: ["fact_sales_line.net_amount", "fact_sales_line.gross_amount"], items: [net, gross] },
    ],
  };
}

async function sampleWithDesign(name: string) {
  const modelId = await createSourcesSample(name);
  const inp = await loadDesignInputs(modelId);
  const r = await applyDesign(modelId, fixedDesign(inp), { replace: true });
  assert.deepEqual(r.errors, [], "the fixed design applies cleanly");
  return { modelId, inp };
}

const lineageFindings = async (modelId: number) => {
  const d = await logicalDiagramOf(modelId);
  return db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, d!.id), eq(findingsTable.source, "lineage")));
};

describe("sample model", () => {
  test("ships sources of different kinds (two hold customers) and demand files", async () => {
    const modelId = await createSourcesSample("Sample check");
    const s = await getSources(modelId);
    const kinds = new Set(s.files.map((f) => f.kind));
    assert.ok(kinds.size >= 3, `kinds: ${[...kinds].join(", ")}`);
    const customerTables = s.tables.filter((t) => /customer/i.test(t.name) && t.fields.some((x) => /email/i.test(x.name)));
    assert.ok(customerTables.length >= 2, "two sources hold customers");
    const dm = await getDemand(modelId);
    assert.equal(dm.files.length, 3);
    assert.ok(dm.items.length >= 5);
  });
});

describe("design (fixed design through the same path the AI takes)", () => {
  test("facts with grain, conformed dimensions, bus matrix; every column traced; every demand item served or left out", async () => {
    const { modelId } = await sampleWithDesign("Design view");
    const v = await getDesign(modelId);
    assert.equal(v.status, "ready");
    assert.deepEqual(v.processes.map((p) => p.grain).sort(), ["one row per order line", "one row per web order item"]);
    assert.ok(v.processes.every((p) => p.factEntityId));
    const facts = v.tables.filter((t) => t.role === "fact");
    assert.ok(facts.every((t) => t.grain), "every fact states its grain");
    assert.equal(v.busMatrix.rows.length, 2);
    const conformed = v.busMatrix.dimensions.filter((d) => d.conformed).map((d) => d.name).sort();
    assert.deepEqual(conformed, ["dim_customer", "dim_date"]);
    for (const t of v.tables) for (const c of t.columns) assert.ok(c.sources.length, `${t.name}.${c.name} has sources`);
    const net = v.tables.find((t) => t.name === "fact_sales_line")!.columns.find((c) => c.name === "net_amount")!;
    assert.match(net.expression, /order_lines\.quantity \* order_lines\.unit_price/);
    const fsl = v.tables.find((t) => t.name === "fact_sales_line")!;
    assert.equal(fsl.joins.length, 1);
    assert.ok(fsl.joins[0]!.linkId, "the join found the declared link");
    assert.match(fsl.filters[0]!.expression, /sales_orders\.status/);
    for (const c of v.coverage) assert.ok(c.status === "served" || c.status === "left_out", `${c.kind} ${c.name}: ${c.status}`);
    assert.ok(v.coverage.some((c) => c.status === "left_out"), "items nothing serves are listed as left out");
    assert.ok(v.coverage.some((c) => c.status === "served" && c.servedBy.length));
    const merge = v.assumptions.find((a) => a.kind === "merge")!;
    assert.deepEqual(merge.tables.map((t) => t.name), ["dim_customer"]);
    assert.equal(merge.sources.length, 2);
    assert.deepEqual(v.problems, []);
  });

  test("a physical column traces back to its source fields", async () => {
    const { modelId } = await sampleWithDesign("Trace");
    const d = await logicalDiagramOf(modelId);
    const g = await loadDiagramGraph(d!.id);
    const a = g.attributes.find((x) => x.name === "loyalty_tier")!;
    // a physical copy keeps lineage to the logical column, as a conversion leaves it
    const { diagramsTable, entitiesTable, attributesTable } = await import("@workspace/db");
    const [p] = await db.insert(diagramsTable).values({ modelId, kind: "physical", name: "Phys" }).returning();
    const [pe] = await db.insert(entitiesTable).values({ diagramId: p!.id, name: "dim_customer" }).returning();
    const [pa] = await db.insert(attributesTable).values({ entityId: pe!.id, name: "loyalty_tier", dataType: "varchar(20)", sourceAttributeId: a.id }).returning();
    const tr = await traceAttribute(pa!.id);
    assert.equal(tr.logical?.name, "dim_customer.loyalty_tier");
    assert.deepEqual(tr.fields.map((f) => f.label), ["crm_customers.loyalty_tier"]);
    assert.equal(tr.fields[0]!.fileName, "crm_customers.csv");
  });

  test("removing a source a target table joins on: shown before, marked after, cleared by fixing the join or by undo", async () => {
    const { modelId, inp } = await sampleWithDesign("Remove source");
    const s = await getSources(modelId);
    const crm = s.files.find((f) => f.fileName === "crm_customers.csv")!;
    const preview = await removePreview(crm.id);
    const dep = preview.dependents.find((x) => x.name === "dim_customer");
    assert.ok(dep, `preview names dim_customer (have ${preview.dependents.map((x) => x.name).join(", ")})`);
    assert.match(dep!.kind, /target/);
    assert.match(dep!.problem, /joins on crm_customers\.email = customers\.email/);

    await removeSource(crm.id);
    await syncLineageFindings(modelId);
    let v = await getDesign(modelId);
    const dim = v.tables.find((t) => t.name === "dim_customer")!;
    assert.match(dim.joins[0]!.problem ?? "", /crm_customers\.csv was removed/);
    assert.ok(dim.problems.length >= 2, "table and join are marked");
    let marks = await lineageFindings(modelId);
    assert.ok(marks.some((m) => m.ruleId?.startsWith("lineage:join:") && m.entityId === dim.entityId));
    assert.ok(marks.some((m) => m.ruleId?.startsWith("lineage:source:") && m.entityId === dim.entityId));

    // fixing the join (the user joins only ERP data now) clears the join mark
    const { f, t } = handles(inp);
    const erp = t("customers").id;
    await setTableLineage(dim.entityId, { sourceTableIds: [erp], joins: [{ leftFieldIds: [Number(f("customers", "cust_no").slice(1))], rightFieldIds: [Number(f("sales_orders", "cust_no").slice(1))] }], filters: [], demandItemIds: [] });
    v = await getDesign(modelId);
    assert.equal(v.tables.find((x) => x.name === "dim_customer")!.joins[0]!.problem, null);
    marks = await lineageFindings(modelId);
    assert.ok(!marks.some((m) => m.ruleId?.startsWith("lineage:join:") && m.entityId === dim.entityId), "join mark cleared");
    assert.ok(!marks.some((m) => m.ruleId?.startsWith("lineage:source:") && m.entityId === dim.entityId), "table mark cleared");
  });

  test("undoing the removal clears the marks", async () => {
    const { modelId } = await sampleWithDesign("Undo removal");
    const crm = (await getSources(modelId)).files.find((f) => f.fileName === "crm_customers.csv")!;
    await removeSource(crm.id);
    await syncLineageFindings(modelId);
    assert.ok((await lineageFindings(modelId)).length > 0);
    await restoreSource(crm.id);
    await syncLineageFindings(modelId);
    assert.equal((await lineageFindings(modelId)).length, 0);
    assert.deepEqual((await getDesign(modelId)).problems, []);
  });

  test("rejecting a link a target join relied on marks the join", async () => {
    const { modelId } = await sampleWithDesign("Reject link");
    let v = await getDesign(modelId);
    const fsl = v.tables.find((t) => t.name === "fact_sales_line")!;
    const linkId = fsl.joins[0]!.linkId!;
    await setLinkStatus(linkId, "rejected");
    await syncLineageFindings(modelId);
    v = await getDesign(modelId);
    assert.match(v.tables.find((t) => t.name === "fact_sales_line")!.joins[0]!.problem ?? "", /you rejected/);
    const marks = await lineageFindings(modelId);
    assert.ok(marks.some((m) => m.entityId === fsl.entityId && /you rejected/.test(m.message)));
    await setLinkStatus(linkId, "confirmed");
    await syncLineageFindings(modelId);
    assert.equal((await lineageFindings(modelId)).length, 0);
  });

  test("a re-read source with a new column updates the model at once, flagged; undo and accept work; the user's edits stay", async () => {
    const { modelId } = await sampleWithDesign("Reread");
    const d = await logicalDiagramOf(modelId);
    let g = await loadDiagramGraph(d!.id);
    const dim = g.entities.find((e) => e.name === "dim_customer")!;
    const seg = g.attributes.find((a) => a.entityId === dim.id && a.name === "segment")!;
    await updateAttribute(seg.id, { name: "customer_segment", definition: "Edited by me" }, "user");
    await updateEntity(dim.id, { definition: "My own definition" }, "user");

    const crm = (await getSources(modelId)).files.find((f) => f.fileName === "crm_customers.csv")!;
    const orig = SAMPLE_SOURCES.find((x) => x.fileName === "crm_customers.csv")!.content;
    const lines = orig.trim().split("\n");
    const grown = [`${lines[0]},birth_date`, ...lines.slice(1).map((l, i) => `${l},19${70 + i}-01-0${i + 1}`)].join("\n") + "\n";
    const buf = Buffer.from(grown);
    await rereadSource(crm.id, "crm_customers.csv", await readSource({ fileName: "crm_customers.csv", chunks: chunksOf(buf), totalBytes: buf.length, keepSamples: true }));
    const r = await proposeForChanges(modelId, { ai: false });
    assert.equal(r.updates, 1);

    // applied at once and flagged
    g = await loadDiagramGraph(d!.id);
    const bd = g.attributes.find((a) => a.entityId === dim.id && a.name === "birth_date");
    assert.ok(bd, "column added");
    assert.equal(bd!.lineage?.fieldIds.length, 1);
    const cols = g.attributes.filter((a) => a.entityId === dim.id);
    assert.ok(cols.some((a) => a.name === "customer_segment" && a.definition === "Edited by me"), "user rename kept");
    assert.equal(g.entities.find((e) => e.id === dim.id)!.definition, "My own definition");
    let v = await getDesign(modelId);
    const p = v.proposals.find((x) => x.status === "auto")!;
    assert.match(p.title, /birth_date.*dim_customer/);
    assert.deepEqual(p.tables, ["dim_customer"]);
    const flags = () => db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, d!.id), eq(findingsTable.source, "update"), eq(findingsTable.status, "open")));
    assert.equal((await flags()).filter((f) => f.attributeId === bd!.id).length, 1);

    // undo reverts exactly that change; the user's edits stay
    await undoUpdate(p.id);
    g = await loadDiagramGraph(d!.id);
    assert.ok(!g.attributes.some((a) => a.entityId === dim.id && a.name === "birth_date"), "undo removed the column");
    assert.ok(g.attributes.some((a) => a.entityId === dim.id && a.name === "customer_segment"), "user rename kept after undo");
    assert.equal((await flags()).length, 0);
    v = await getDesign(modelId);
    assert.equal(v.proposals.find((x) => x.id === p.id)!.status, "undone");
    // a second check changes nothing: the field is known now
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 0);

    // another new field: accept keeps it and clears the flag
    const grown2 = [`${lines[0]},birth_date,loyalty_tier`, ...lines.slice(1).map((l, i) => `${l},19${70 + i}-01-0${i + 1},gold`)].join("\n") + "\n";
    const buf2 = Buffer.from(grown2);
    await rereadSource(crm.id, "crm_customers.csv", await readSource({ fileName: "crm_customers.csv", chunks: chunksOf(buf2), totalBytes: buf2.length, keepSamples: true }));
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);
    const p2 = (await getDesign(modelId)).proposals.find((x) => x.status === "auto")!;
    assert.match(p2.title, /loyalty_tier/);
    await acceptUpdate(p2.id);
    assert.equal((await flags()).length, 0);
    g = await loadDiagramGraph(d!.id);
    assert.ok(g.attributes.some((a) => a.entityId === dim.id && a.name === "loyalty_tier"));
    await assert.rejects(() => acceptUpdate(p2.id));
  });

  test("undo of an update is refused when a later edit touched the same column", async () => {
    const { modelId } = await sampleWithDesign("UndoConflict");
    const d = await logicalDiagramOf(modelId);
    const crm = (await getSources(modelId)).files.find((f) => f.fileName === "crm_customers.csv")!;
    const lines = SAMPLE_SOURCES.find((x) => x.fileName === "crm_customers.csv")!.content.trim().split("\n");
    const buf = Buffer.from([`${lines[0]},birth_date`, ...lines.slice(1).map((l) => `${l},1980-01-01`)].join("\n") + "\n");
    await rereadSource(crm.id, "crm_customers.csv", await readSource({ fileName: "crm_customers.csv", chunks: chunksOf(buf), totalBytes: buf.length, keepSamples: true }));
    await proposeForChanges(modelId, { ai: false });
    const p = (await getDesign(modelId)).proposals.find((x) => x.status === "auto")!;
    const g = await loadDiagramGraph(d!.id);
    const bd = g.attributes.find((a) => a.name === "birth_date")!;
    await updateAttribute(bd.id, { definition: "Mine" }, "user");
    await assert.rejects(() => undoUpdate(p.id), /Later edits changed/);
  });

  test("a logical model made the old way becomes a source the model is traced to", async () => {
    const { modelsTable, diagramsTable } = await import("@workspace/db");
    const { persistGraph } = await import("../src/lib/persist");
    const { parseDdl } = await import("../src/lib/importers/ddl");
    const parsed = parseDdl(`CREATE TABLE "Customer Account" (id INT PRIMARY KEY, "Full Name" VARCHAR(80) NOT NULL);\nCREATE TABLE orders (id INT PRIMARY KEY, cust_id INT REFERENCES "Customer Account"(id), total DECIMAL(10,2));\nCOMMENT ON COLUMN orders.total IS 'Order total';`);
    const [m] = await db.insert(modelsTable).values({ name: "Old way", sourceType: "ddl" }).returning();
    const [dg] = await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical Model" }).returning();
    await persistGraph(dg!.id, parsed.tables, parsed.relationships);
    const fileId = await convertLogicalModelToSource(m!.id);
    assert.ok(fileId);
    const src = await getSources(m!.id);
    assert.equal(src.files.length, 1);
    assert.equal(src.files[0]!.structure, "stated");
    const g = await loadDiagramGraph(dg!.id);
    assert.equal(g.entities.length, 2);
    for (const e of g.entities) assert.equal(e.lineage?.sourceTableIds.length, 1, `${e.name} traced`);
    for (const a of g.attributes) assert.equal(a.lineage?.fieldIds.length, 1, `${a.name} traced`);
    const v = await getDesign(m!.id);
    assert.equal(v.status, "ready");
    assert.equal(v.problems.length, 0);
    // idempotent, and nothing counts as new
    assert.equal(await convertLogicalModelToSource(m!.id), null);
    assert.equal((await proposeForChanges(m!.id, { ai: false })).updates, 0);
  });

  test("file text is data only: hostile names never become extra statements in generated DDL", async () => {
    const modelId = await createSourcesSample("Injection");
    const evil = `x"); DROP TABLE models; --`;
    const csv = Buffer.from(`id,"${evil.replace(/"/g, '""')}"\n1,a\n`);
    await addSource(modelId, "evil'; DROP TABLE x; --.csv", await readSource({ fileName: "evil'; DROP TABLE x; --.csv", chunks: chunksOf(csv), totalBytes: csv.length, keepSamples: true }));
    const inp = await loadDesignInputs(modelId);
    const t = [...inp.idx.tables.values()].find((x) => x.file.fileName.startsWith("evil"))!;
    const bad = inp.idx.fieldsOf(t.id).find((f) => f.name.includes("DROP"))!;
    assert.ok(bad, "the hostile field was read as a name");
    await applyDesign(
      modelId,
      {
        tables: [
          {
            name: evil,
            role: "entity",
            definition: `*/ DROP TABLE models; /* ${evil}`,
            lineage: { from: [`T${t.id}`] },
            columns: [
              { name: "id", type: "integer", pk: true, from: [`T${t.id}.id`] },
              { name: bad.name, type: "varchar(50)", definition: "'); DROP TABLE models; --", from: [`F${bad.id}`] },
            ],
          },
        ],
      },
      { replace: true },
    );
    const d = await logicalDiagramOf(modelId);
    const g = await loadDiagramGraph(d!.id);
    const sql = generate("postgres-ddl", g, "Injection").content;
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE SCHEMA design_injection; SET LOCAL search_path TO design_injection");
      await client.query(sql);
      const r = await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'design_injection'");
      assert.deepEqual(r.rows.map((x) => x.table_name), [evil]);
      const c = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'design_injection' ORDER BY ordinal_position");
      assert.deepEqual(c.rows.map((x) => x.column_name), ["id", bad.name]);
      const m = await client.query("SELECT to_regclass('public.models') AS t");
      assert.ok(m.rows[0].t, "models table still there");
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  });
});


describe("manual changes (the user's own edits win over sources while locked)", () => {
  const setup = async (name: string) => {
    const { modelId } = await sampleWithDesign(name);
    const d = (await logicalDiagramOf(modelId))!;
    const g = await loadDiagramGraph(d.id);
    const dim = g.entities.find((e) => e.name === "dim_customer")!;
    const seg = g.attributes.find((a) => a.entityId === dim.id && a.name === "segment")!;
    const attr = async () => (await loadDiagramGraph(d.id)).attributes.find((a) => a.id === seg.id);
    const sourceSays = (definition: string) =>
      applyUpdate(modelId, d.id, { title: "Sources say", reason: "test", operations: [{ op: "update_column", table: "dim_customer", column: "segment", set: { definition } }], trigger: { fieldIds: [], itemIds: [] } });
    const manualFlags = () => db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, d.id), eq(findingsTable.source, "manual"), eq(findingsTable.status, "open")));
    return { modelId, d, dim, seg, attr, sourceSays, manualFlags };
  };

  test("a user edit is recorded locked; the architect's own design is not; undoing the edit drops it", async () => {
    const { modelId, seg } = await setup("Manual record");
    assert.equal((await listManual(modelId)).entries.length, 0, "the design itself is not a manual change");
    const r = await updateAttribute(seg.id, { definition: "Mine" }, "user");
    let m = await listManual(modelId);
    assert.equal(m.entries.length, 1);
    assert.equal(m.entries[0]!.locked, true);
    assert.equal(m.entries[0]!.label, "dim_customer.segment");
    await revertChange(r!.change!);
    m = await listManual(modelId);
    assert.equal(m.entries.length, 0);
  });

  test("a locked change wins over an automatic update; keep mine clears the flag", async () => {
    const { modelId, seg, attr, sourceSays, manualFlags } = await setup("Manual conflict");
    await updateAttribute(seg.id, { definition: "Mine" }, "user");
    const row = await sourceSays("From the source");
    assert.equal(row, null, "nothing else changed, so no update to review");
    assert.equal((await attr())!.definition, "Mine");
    let m = await listManual(modelId);
    assert.equal(m.conflicts.length, 1);
    const c = m.conflicts[0]!;
    assert.equal(c.status, "open");
    assert.equal(c.mine, "Mine");
    assert.equal(c.theirs, "From the source");
    assert.equal((await manualFlags()).length, 1);
    await keepMine(c.id);
    m = await listManual(modelId);
    assert.equal(m.conflicts[0]!.status, "kept");
    assert.equal((await manualFlags()).length, 0);
    assert.equal((await attr())!.definition, "Mine");
  });

  test("use source applies the sources' value; locking again restores mine", async () => {
    const { modelId, seg, attr, sourceSays } = await setup("Manual use source");
    await updateAttribute(seg.id, { definition: "Mine" }, "user");
    await sourceSays("From the source");
    const c = (await listManual(modelId)).conflicts[0]!;
    await useSource(c.id);
    assert.equal((await attr())!.definition, "From the source");
    let m = await listManual(modelId);
    assert.equal(m.entries[0]!.locked, false);
    assert.equal(m.entries[0]!.status, "replaced");
    assert.equal(m.conflicts.length, 0);
    const v = await getDesign(modelId);
    assert.ok(v.proposals.some((p) => p.status === "auto" && /Sources decide/.test(p.title)), "the switch is an automatic update");
    await setManualLocked(m.entries[0]!.id, true);
    assert.equal((await attr())!.definition, "Mine");
    m = await listManual(modelId);
    assert.equal(m.entries[0]!.locked, true);
    assert.equal(m.entries[0]!.status, "active");
  });

  test("an unlocked change lets the sources win (and is marked replaced); unlock all / lock all per table", async () => {
    const { modelId, dim, seg, attr, sourceSays } = await setup("Manual unlocked");
    await updateAttribute(seg.id, { definition: "Mine" }, "user");
    await setManualLockedMany(modelId, false, dim.id);
    assert.equal((await listManual(modelId)).entries[0]!.locked, false);
    const row = await sourceSays("From the source");
    assert.ok(row, "flagged as an automatic update");
    assert.equal((await attr())!.definition, "From the source");
    assert.equal((await listManual(modelId)).entries[0]!.status, "replaced");
    await setManualLockedMany(modelId, true, null);
    assert.equal((await attr())!.definition, "Mine", "locking again restores mine");
    assert.equal((await listManual(modelId)).entries[0]!.status, "active");
  });

  test("locked changes are re-applied after a full redesign", async () => {
    const { modelId, inp } = await sampleWithDesign("Manual replay");
    const d = (await logicalDiagramOf(modelId))!;
    let g = await loadDiagramGraph(d.id);
    const dim = g.entities.find((e) => e.name === "dim_customer")!;
    const seg = g.attributes.find((a) => a.entityId === dim.id && a.name === "segment")!;
    await updateAttribute(seg.id, { name: "customer_segment", definition: "Mine" }, "user");
    await applyDesign(modelId, fixedDesign(inp), { replace: true });
    g = await loadDiagramGraph(d.id);
    const dim2 = g.entities.find((e) => e.name === "dim_customer")!;
    const col = g.attributes.find((a) => a.entityId === dim2.id && a.name === "customer_segment");
    assert.ok(col, "rename re-applied");
    assert.equal(col!.definition, "Mine");
    assert.ok(!g.attributes.some((a) => a.entityId === dim2.id && a.name === "segment"));
    assert.equal((await listManual(modelId)).entries.length, 1, "the replay itself is not a new manual change");
  });
});

describe("locked manual changes survive every way the architect edits the model", () => {
  const setup = async (name: string) => {
    const { modelId } = await sampleWithDesign(name);
    const d = (await logicalDiagramOf(modelId))!;
    const g = await loadDiagramGraph(d.id);
    const dim = g.entities.find((e) => e.name === "dim_customer")!;
    const seg = g.attributes.find((a) => a.entityId === dim.id && a.name === "segment")!;
    const graph = () => loadDiagramGraph(d.id);
    const update = (title: string, operations: Parameters<typeof applyUpdate>[2]["operations"]) =>
      applyUpdate(modelId, d.id, { title, reason: "test", operations, trigger: { fieldIds: [], itemIds: [] } });
    const manualFlags = () => db.select().from(findingsTable).where(and(eq(findingsTable.diagramId, d.id), eq(findingsTable.source, "manual"), eq(findingsTable.status, "open")));
    const openConflicts = async () => (await listManual(modelId)).conflicts.filter((c) => c.status === "open");
    return { modelId, d, g, dim, seg, graph, update, manualFlags, openConflicts };
  };

  test("revising an assumption: the user's value stays and a conflict is recorded; the rest of the revision applies", async () => {
    const { modelId, dim, seg, graph, manualFlags, openConflicts } = await setup("Locked revision");
    await updateAttribute(seg.id, { definition: "Mine" }, "user");
    const merge = (await getDesign(modelId)).assumptions.find((a) => a.kind === "merge")!;
    const r = await reviseAssumption(merge.id, "Use the CRM customers only");
    await r.apply({
      reply: "Changed the customer dimension.",
      operations: [
        { op: "update_column", table: "dim_customer", column: "segment", set: { definition: "From the revision" } },
        { op: "add_column", table: "dim_customer", column: { name: "crm_flag", type: "Boolean" } },
      ],
    });
    const g = await graph();
    assert.equal(g.attributes.find((a) => a.id === seg.id)!.definition, "Mine");
    assert.ok(g.attributes.some((a) => a.entityId === dim.id && a.name === "crm_flag"), "the rest of the revision applied");
    const cs = await openConflicts();
    assert.equal(cs.length, 1);
    assert.equal(cs[0]!.kind, "property");
    assert.equal(cs[0]!.mine, "Mine");
    assert.equal(cs[0]!.theirs, "From the revision");
    assert.match(cs[0]!.title, /^Assume instead: /);
    assert.equal((await manualFlags()).length, 1);
    const [a] = await db.select().from(designAssumptionsTable).where(eq(designAssumptionsTable.id, merge.id));
    assert.equal(a!.status, "replaced");
    assert.equal((await getDesign(modelId)).status, "ready");
  });

  test("applying an old pending proposal: the user's value stays and a conflict is recorded", async () => {
    const { modelId, d, seg, graph, manualFlags, openConflicts } = await setup("Locked old proposal");
    await updateAttribute(seg.id, { definition: "Mine" }, "user");
    const [p] = await db
      .insert(designProposalsTable)
      .values({ modelId, diagramId: d.id, title: "Old proposal", reason: "made before updates were automatic", status: "pending", operations: [{ op: "update_column", table: "dim_customer", column: "segment", set: { definition: "From the proposal" } }] })
      .returning();
    await applyProposal(p!.id);
    assert.equal((await graph()).attributes.find((a) => a.id === seg.id)!.definition, "Mine");
    const cs = await openConflicts();
    assert.equal(cs.length, 1);
    assert.equal(cs[0]!.theirs, "From the proposal");
    assert.equal(cs[0]!.title, "Old proposal");
    assert.equal((await manualFlags()).length, 1);
    const [after] = await db.select().from(designProposalsTable).where(eq(designProposalsTable.id, p!.id));
    assert.equal(after!.status, "applied");
  });

  test("deleting a table or column the user edited: it stays (with its columns and links) and a conflict is recorded", async () => {
    const { g: before, dim, seg, graph, update, manualFlags, openConflicts } = await setup("Locked delete");
    await updateAttribute(seg.id, { definition: "Mine" }, "user");
    const cols = before.attributes.filter((a) => a.entityId === dim.id).map((a) => a.name).sort();
    const rels = before.relationships.filter((r) => r.parentEntityId === dim.id).length;
    assert.ok(rels >= 2);

    assert.equal(await update("Drop the column", [{ op: "drop_column", table: "dim_customer", column: "segment" }]), null);
    let g = await graph();
    assert.equal(g.attributes.find((a) => a.entityId === dim.id && a.name === "segment")?.definition, "Mine");
    let cs = await openConflicts();
    assert.equal(cs.length, 1);
    assert.equal(cs[0]!.kind, "removed");
    assert.equal(cs[0]!.label, "dim_customer.segment");

    assert.equal(await update("Drop the table", [{ op: "drop_table", table: "dim_customer" }]), null);
    g = await graph();
    const dim2 = g.entities.find((e) => e.name === "dim_customer");
    assert.ok(dim2, "the table the user edited stays");
    assert.deepEqual(g.attributes.filter((a) => a.entityId === dim2!.id).map((a) => a.name).sort(), cols);
    assert.equal(g.attributes.find((a) => a.entityId === dim2!.id && a.name === "segment")!.definition, "Mine");
    assert.equal(g.relationships.filter((r) => r.parentEntityId === dim2!.id).length, rels, "its relationships come back too");
    cs = await openConflicts();
    assert.equal(cs.length, 2);
    const t = cs.find((c) => c.label === "dim_customer")!;
    assert.equal(t.kind, "removed");
    assert.equal(t.title, "Drop the table");
    assert.equal((await manualFlags()).length, 2);
  });

  test("re-adding a column the user deleted: it stays out and a conflict is recorded; use source adds it", async () => {
    const { dim, seg, graph, update, manualFlags, openConflicts } = await setup("Locked re-add");
    await deleteAttribute(seg.id, "user");
    const row = await update("Bring segment back", [{ op: "add_column", table: "dim_customer", column: { name: "segment", type: "String(50)", definition: "From the source" } }]);
    assert.equal(row, null, "nothing else changed, so no update to review");
    assert.ok(!(await graph()).attributes.some((a) => a.entityId === dim.id && a.name === "segment"), "stays deleted");
    const cs = await openConflicts();
    assert.equal(cs.length, 1);
    assert.equal(cs[0]!.kind, "added");
    assert.equal(cs[0]!.label, "dim_customer.segment");
    assert.equal(cs[0]!.mine, "leave it out");
    assert.equal((await manualFlags()).length, 1);
    await useSource(cs[0]!.id);
    const back = (await graph()).attributes.find((a) => a.entityId === dim.id && a.name === "segment");
    assert.equal(back?.definition, "From the source");
    assert.equal((await manualFlags()).length, 0);
  });

  test("relationship edits: the user's cardinality stays against an update, and the relationship stays against a drop", async () => {
    const { g: before, dim, graph, update, manualFlags, openConflicts } = await setup("Locked relationship");
    const fsl = before.entities.find((e) => e.name === "fact_sales_line")!;
    const rel = before.relationships.find((r) => r.parentEntityId === dim.id && r.childEntityId === fsl.id)!;
    await updateRelationship(rel.id, { cardinality: "one-or-more" }, "user");

    assert.equal(await update("Change cardinality", [{ op: "update_relationship", parent: "dim_customer", child: "fact_sales_line", set: { cardinality: "zero-or-one" } }]), null);
    let r = (await graph()).relationships.find((x) => x.id === rel.id);
    assert.equal(r?.cardinality, "one-or-more");
    let cs = await openConflicts();
    assert.equal(cs.length, 1);
    assert.equal(cs[0]!.kind, "property");
    assert.equal(cs[0]!.property, "cardinality");
    assert.equal(cs[0]!.mine, "one-or-more");
    assert.equal(cs[0]!.theirs, "zero-or-one");
    assert.equal(cs[0]!.entityId, fsl.id);

    assert.equal(await update("Drop the link", [{ op: "drop_relationship", parent: "dim_customer", child: "fact_sales_line" }]), null);
    r = (await graph()).relationships.find((x) => x.parentEntityId === dim.id && x.childEntityId === fsl.id);
    assert.ok(r, "the relationship stays");
    assert.equal(r!.cardinality, "one-or-more");
    cs = await openConflicts();
    assert.equal(cs.length, 2);
    assert.ok(cs.some((c) => (c.kind as string) === "removed" && c.title === "Drop the link"));
    assert.equal((await manualFlags()).length, 2);
  });

  test("constraint edits: a key the user added and renamed stays against a drop, and a conflict is recorded", async () => {
    const { g, dim, graph, update, manualFlags, openConflicts } = await setup("Locked constraint");
    const email = g.attributes.find((a) => a.entityId === dim.id && a.name === "email")!;
    const k = await createConstraint(dim.id, { kind: "ak", name: "ak_email", attributeIds: [email.id] }, "user");
    await updateConstraint(k!.constraint.id, { name: "ak_customer_email" }, "user");

    assert.equal(await update("Drop the key", [{ op: "drop_constraint", table: "dim_customer", name: "ak_customer_email" }]), null);
    const c = ((await graph()).constraints ?? []).find((x) => x.entityId === dim.id && x.name === "ak_customer_email");
    assert.ok(c, "the key stays");
    assert.deepEqual(c!.attributeIds, [email.id]);
    const cs = await openConflicts();
    assert.equal(cs.length, 1);
    assert.equal(cs[0]!.kind, "removed");
    assert.equal(cs[0]!.title, "Drop the key");
    assert.equal(cs[0]!.entityId, dim.id);
    assert.equal((await manualFlags()).length, 1);
  });
});

describe("design with the real architect", async () => {
  const configured = isConfigured(await loadAiSettings());

  const waitReady = async (modelId: number, minutes = 15) => {
    const end = Date.now() + minutes * 60_000;
    for (;;) {
      const v = await getDesign(modelId);
      if (!["designing", "revising", "proposing"].includes(v.status)) return v;
      if (Date.now() > end) throw new Error(`still ${v.status}: ${v.statusMessage}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  };

  test("designs the sample: facts with grain, conformed dimensions, bus matrix, traced columns, demand covered; merges the customers as an assumption; reversing it changes the target", { skip: !configured && "AI is not configured", timeout: 40 * 60_000 }, async () => {
    const modelId = await createSourcesSample("AI design");
    await startDesign(modelId);
    let v = await waitReady(modelId);
    assert.equal(v.status, "ready", v.statusMessage ?? "");
    const facts = v.tables.filter((t) => t.role === "fact");
    assert.ok(facts.length >= 1, "at least one fact");
    for (const fct of facts) assert.ok(fct.grain, `${fct.name} states its grain`);
    assert.ok(v.busMatrix.rows.length >= 1 && v.busMatrix.rows.some((r) => r.dimensionEntityIds.length >= 2), "bus matrix links facts to dimensions");
    assert.ok(v.busMatrix.dimensions.length >= 2);
    if (v.busMatrix.rows.length >= 2) assert.ok(v.busMatrix.dimensions.some((d) => d.conformed), "a dimension shared by facts is conformed");
    const cols = v.tables.flatMap((t) => t.columns.map((c) => ({ t: t.name, ...c })));
    const untraced = cols.filter((c) => !c.sources.length && !c.expression);
    assert.ok(untraced.length <= Math.ceil(cols.length * 0.1), `columns without sources: ${untraced.map((c) => `${c.t}.${c.name}`).join(", ")}`);
    for (const c of v.coverage) assert.ok(c.status !== "gap", `${c.kind} ${c.name} is served or left out`);

    // the two customer sources were combined without asking, and that is an assumption
    const inp = await loadDesignInputs(modelId);
    const crm = [...inp.idx.tables.values()].find((x) => x.name === "crm_customers")!.id;
    const erp = [...inp.idx.tables.values()].find((x) => x.name === "customers")!.id;
    const both = (t: (typeof v.tables)[number]) => t.role !== "fact" && t.sources.some((s) => s.tableId === crm) && t.sources.some((s) => s.tableId === erp);
    const merged = v.tables.filter(both);
    assert.ok(merged.length >= 1, `a customer table built from both sources (tables: ${v.tables.map((t) => `${t.name}<-${t.sources.map((s) => s.name).join("+")}`).join("; ")})`);
    const merge = v.assumptions.find((a) => a.status === "active" && (a.kind === "merge" || /customer/i.test(a.title)) && (a.tables.some((t) => merged.some((m) => m.entityId === t.entityId)) || /customer/i.test(a.title)));
    assert.ok(merge, `merge listed as an assumption (have: ${v.assumptions.map((a) => `${a.kind}: ${a.title}`).join(" | ")})`);

    // the user reverses it: the target keeps the two customer sources apart
    const r = await reviseAssumption(merge!.id, null);
    await r.run();
    v = await waitReady(modelId);
    const [after] = await db.select().from(designAssumptionsTable).where(eq(designAssumptionsTable.id, merge!.id));
    assert.equal(after!.status, "reversed");
    assert.equal(v.tables.filter(both).length, 0, `no table combines both customer sources now (tables: ${v.tables.map((t) => `${t.name}<-${t.sources.map((s) => s.name).join("+")}`).join("; ")})`);
    assert.ok(v.tables.some((t) => t.sources.some((s) => s.tableId === crm)) && v.tables.some((t) => t.sources.some((s) => s.tableId === erp)), "both customer sources still feed the target");
  });
});
