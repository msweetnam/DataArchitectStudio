import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { db, modelsTable } from "@workspace/db";
import { readSource, chunksOf } from "../src/lib/sources/read";
import { addSource, getSources, removePreview, removeSource, restoreSource } from "../src/lib/sources/store";
import { readDemand } from "../src/lib/demand/read";
import {
  addDemand,
  getDemand,
  removeDemandFile,
  restoreDemandFile,
  updateItem,
  mergeItems,
  splitItem,
  setBinding,
  setTakeover,
  demandScript,
  knownFieldNames,
  type DemandView,
} from "../src/lib/demand/store";
import { isConfigured, loadAiSettings } from "../src/lib/ai";
import { resetDb, closeDb } from "./fixtures";

const dir = path.join(import.meta.dirname, "demand");
const file = (name: string) => readFileSync(path.join(dir, name));

async function newModel(name: string) {
  const [m] = await db.insert(modelsTable).values({ name, description: "" }).returning();
  return m!.id;
}
async function source(modelId: number, name: string) {
  const buf = file(name);
  return addSource(modelId, name, await readSource({ fileName: name, chunks: chunksOf(buf), totalBytes: buf.length, keepSamples: true }));
}
async function demand(modelId: number, name: string) {
  const r = await readDemand(file(name), name, { knownFields: await knownFieldNames(modelId) });
  return addDemand(modelId, name, r);
}
const items = (v: DemandView, kind: string, name?: string) => v.items.filter((i) => i.kind === kind && !i.removed && (!name || i.name.toLowerCase() === name.toLowerCase()));
const one = (v: DemandView, kind: string, name: string) => {
  const found = items(v, kind, name);
  assert.equal(found.length, 1, `one ${kind} ${name} (have ${v.items.map((i) => `${i.kind} ${i.name}`).join(", ")})`);
  return found[0]!;
};
const fieldOf = (i: DemandView["items"][number]) => i.bindings.map((b) => `${b.tableName}.${b.fieldName}`);

before(resetDb);
after(closeDb);

describe("reading demand files", () => {
  test("SUM(sales_amount) ... GROUP BY region, month: summed measure, region and month attributes, monthly grain, each linked to its source field", async () => {
    const m = await newModel("monthly sales");
    await source(m, "sales.csv");
    const r = await demand(m, "monthly_sales.sql");
    assert.equal(r.createdTables, 0, "nothing is built from demand: sales.csv has it all");
    const v = await getDemand(m);
    assert.equal(v.files.length, 1);
    assert.equal(v.files[0]!.readBy, "parsed");

    const measure = one(v, "measure", "total_sales");
    assert.equal(measure.aggregation, "sum");
    assert.deepEqual(fieldOf(measure), ["sales.sales_amount"]);
    assert.equal(measure.bindings[0]!.sourceFileName, "sales.csv");

    const region = one(v, "attribute", "region");
    assert.deepEqual(fieldOf(region), ["sales.region"]);
    const month = one(v, "attribute", "month");
    assert.equal(month.level, "month");
    assert.deepEqual(fieldOf(month), ["sales.sale_date"]);

    const grain = one(v, "grain", "month");
    assert.equal(grain.level, "month");
    assert.deepEqual(fieldOf(grain), ["sales.sale_date"]);

    // the filter on sale_date is read too, with its line
    const filter = items(v, "filter")[0]!;
    assert.match(filter.refs[0]!.detail, /sale_date >= '2024-01-01'/);
    assert.match(filter.refs[0]!.place, /line \d+/);
    assert.deepEqual(v.gaps, []);
  });

  test("names that differ a little (schema prefix, case) match, and are listed as assumptions that can be changed", async () => {
    const m = await newModel("close names");
    await source(m, "sales.csv");
    await demand(m, "monthly_sales.sql"); // FROM analytics.Sales
    let v = await getDemand(m);
    const measure = one(v, "measure", "total_sales");
    assert.equal(measure.bindings[0]!.match, "close");
    assert.equal(measure.bindings[0]!.asNamed, "analytics.Sales.sales_amount");
    const a = v.assumptions.find((x) => x.kind === "match" && x.what.startsWith("analytics.Sales.sale_date"));
    assert.ok(a, "the match on sale_date is an assumption");
    assert.ok(a.affects.length >= 2, "one assumption covers every item that uses analytics.Sales.sale_date");
    assert.equal(a.bindingIds.length, a.affects.length);
    // the user points sale_date somewhere else (here: channel, to prove the change sticks), then confirms the others
    const channel = (await getSources(m)).tables[0]!.fields.find((f) => f.name === "channel")!;
    await setBinding(a.bindingIds[0]!, { sourceFieldId: channel.id });
    for (const x of v.assumptions.filter((x) => x.kind === "match" && !x.what.startsWith("analytics.Sales.sale_date"))) for (const b of x.bindingIds) await setBinding(b, { accept: true });
    v = await getDemand(m);
    const changed = v.items.flatMap((i) => i.bindings).find((b) => b.id === a.bindingIds[0])!;
    assert.equal(changed.fieldName, "channel");
    assert.equal(changed.match, "user");
    assert.ok(!v.assumptions.some((x) => x.what.startsWith("analytics.Sales.sales_amount")), "confirmed matches are no longer assumptions");

    // plurals: "sale" table name in demand matches "sales"
    const plural = await readDemand(Buffer.from("SELECT SUM(Sale.Quantity) AS units FROM Sale"), "units.sql", { knownFields: [] });
    await addDemand(m, "units.sql", plural);
    v = await getDemand(m);
    const units = one(v, "measure", "units");
    assert.deepEqual(fieldOf(units), ["sales.quantity"]);
    assert.equal(units.bindings[0]!.match, "close");
    assert.match(units.bindings[0]!.note, /plural/);
  });

  test("a Tableau workbook gives its measure, attribute and monthly grain", async () => {
    const r = await readDemand(file("sales_dashboard.twb"), "sales_dashboard.twb", { knownFields: [] });
    assert.equal(r.format, "Tableau workbook");
    const kinds = r.items.map((i) => `${i.kind}:${i.name}:${i.aggregation ?? i.level ?? ""}`);
    assert.ok(kinds.includes("measure:Sales Amount:sum"), kinds.join(" "));
    assert.ok(kinds.includes("attribute:Region:"), kinds.join(" "));
    assert.ok(kinds.includes("grain:month:month"), kinds.join(" "));
  });

  test("the same measure asked for in three files appears once, with three references, most used first", async () => {
    const m = await newModel("three files");
    await source(m, "sales.csv");
    for (const f of ["monthly_sales.sql", "region_ranking.sql", "sales_dashboard.twb"]) await demand(m, f);
    const v = await getDemand(m);
    const sums = v.items.filter((i) => i.kind === "measure" && i.bindings.some((b) => b.fieldName === "sales_amount"));
    assert.equal(sums.length, 1, "one measure for SUM(sales_amount)");
    assert.equal(sums[0]!.refs.length, 3);
    assert.deepEqual(sums[0]!.files.map((f) => f.fileName).sort(), ["monthly_sales.sql", "region_ranking.sql", "sales_dashboard.twb"]);
    assert.deepEqual(new Set(sums[0]!.refs.map((r) => r.text.replace(/\s+/g, ""))).size, 3, "each file's own words are kept");
    // region is asked for by all three too; the items asked for by most files come first
    assert.equal(one(v, "attribute", "region").fileCount, 3);
    assert.equal(v.items[0]!.fileCount, 3);
    assert.ok(v.items.every((it, i) => i === 0 || v.items[i - 1]!.fileCount >= it.fileCount));
  });

  test("source data that no demand uses is shown", async () => {
    const m = await newModel("unused");
    await source(m, "sales.csv");
    await demand(m, "region_ranking.sql");
    const v = await getDemand(m);
    assert.equal(v.unused.length, 1);
    assert.deepEqual(v.unused[0]!.fields.map((f) => f.name), ["sale_id", "sale_date", "product_id", "customer_id", "quantity", "channel"]);
  });
});

describe("sources built from demand", () => {
  test("finance.cost_ledger.unit_cost, which no source has, becomes a source named after the SQL file; no gaps", async () => {
    const m = await newModel("cost ledger");
    await source(m, "sales.csv");
    const r = await demand(m, "unit_cost.sql");
    assert.equal(r.createdTables, 1);
    const s = await getSources(m);
    const built = s.files.find((f) => f.origin === "demand")!;
    assert.ok(built, "a source built from demand shows with the other sources");
    assert.match(built.fileName, /^unit_cost/);
    assert.equal(built.format, "Built from demand");
    assert.equal(built.demandFileName, "unit_cost.sql");
    assert.deepEqual(s.files.map((f) => f.fileName), ["sales.csv", built.fileName]);
    const ledger = s.tables.find((t) => t.name === "cost_ledger")!;
    assert.equal(ledger.sourceFileId, built.id);
    assert.equal(ledger.schemaName, "finance");
    assert.deepEqual(ledger.demandFiles.map((d) => d.fileName), ["unit_cost.sql"]);
    const unitCost = ledger.fields.find((f) => f.name === "unit_cost")!;
    assert.equal(unitCost.logicalType, "Decimal(18,2)", "averaged, so a number");
    assert.match(unitCost.confidenceNote, /unit_cost\.sql/);
    assert.deepEqual(unitCost.demandFiles.map((d) => d.fileName), ["unit_cost.sql"]);
    // the join becomes a link, and the join key takes the type of the field it joins to
    const productId = ledger.fields.find((f) => f.name === "product_id")!;
    assert.equal(productId.logicalType, "Integer");
    const link = s.links.find((l) => l.origin === "demand")!;
    assert.ok(link, "the join is a link");
    assert.deepEqual([link.childTableName, link.parentTableName].sort(), ["cost_ledger", "sales"]);
    assert.match(link.evidence[0]!, /unit_cost\.sql/);

    const v = await getDemand(m);
    assert.deepEqual(v.gaps, [], "nothing shows as a gap");
    const avg = one(v, "measure", "avg_unit_cost");
    assert.equal(avg.bindings[0]!.match, "demand");
    assert.equal(avg.bindings[0]!.fromDemand, true);

    // the generated DDL script
    const script = await demandScript(built.id);
    assert.match(script, /CREATE TABLE finance\.cost_ledger \(/);
    assert.match(script, /unit_cost DECIMAL\(18,2\)/);
    assert.match(script, /Used by: unit_cost\.sql/);
  });

  test("a second SQL file adds its cost_ledger column to the same table, which lists both files", async () => {
    const m = await newModel("two cost files");
    await source(m, "sales.csv");
    await demand(m, "unit_cost.sql");
    const r = await demand(m, "supplier_cost.sql");
    assert.equal(r.createdTables, 0, "no second copy of cost_ledger");
    const s = await getSources(m);
    const ledgers = s.tables.filter((t) => t.name === "cost_ledger");
    assert.equal(ledgers.length, 1);
    const ledger = ledgers[0]!;
    assert.deepEqual(ledger.demandFiles.map((d) => d.fileName), ["unit_cost.sql", "supplier_cost.sql"]);
    assert.deepEqual(ledger.fields.map((f) => f.name), ["unit_cost", "product_id", "supplier_code", "posted_on"]);
    assert.deepEqual(ledger.fields.find((f) => f.name === "unit_cost")!.demandFiles.map((d) => d.fileName), ["unit_cost.sql", "supplier_cost.sql"]);
    assert.equal(ledger.fields.find((f) => f.name === "posted_on")!.logicalType, "Date");
    assert.equal(s.files.filter((f) => f.origin === "demand").length, 1, "one source built from demand");

    // removing a demand file takes away what only it used; undo brings it back
    const supplierFile = (await getDemand(m)).files.find((f) => f.fileName === "supplier_cost.sql")!;
    await removeDemandFile(supplierFile.id);
    let after = (await getSources(m)).tables.find((t) => t.name === "cost_ledger")!;
    assert.deepEqual(after.fields.map((f) => f.name), ["unit_cost", "product_id"]);
    assert.deepEqual(after.demandFiles.map((d) => d.fileName), ["unit_cost.sql"]);
    await restoreDemandFile(supplierFile.id);
    after = (await getSources(m)).tables.find((t) => t.name === "cost_ledger")!;
    assert.equal(after.fields.length, 4);
  });

  test("adding the real cost ledger export takes over the table, and the match can be reversed", async () => {
    const m = await newModel("takeover");
    await source(m, "sales.csv");
    await demand(m, "unit_cost.sql");
    await demand(m, "supplier_cost.sql");
    await source(m, "cost_ledger.csv");

    let s = await getSources(m);
    const ledgers = s.tables.filter((t) => t.name === "cost_ledger");
    assert.equal(ledgers.length, 1, "only the real cost_ledger shows");
    assert.equal(s.files.find((f) => f.fileName === ledgers[0]!.sourceFileId.toString()), undefined);
    assert.equal(s.files.find((f) => f.id === ledgers[0]!.sourceFileId)!.fileName, "cost_ledger.csv");
    assert.ok(!s.files.some((f) => f.origin === "demand"), "the source built from demand has nothing left to show");
    // the join link moved to the real table
    const link = s.links.find((l) => l.origin === "demand")!;
    assert.ok(link.childFieldIds.concat(link.parentFieldIds).every((id) => s.tables.some((t) => t.fields.some((f) => f.id === id))));

    let v = await getDemand(m);
    for (const it of v.items) for (const b of it.bindings) if (b.asNamed.startsWith("finance.cost_ledger")) {
      assert.equal(b.sourceFileName, "cost_ledger.csv", `${it.name} uses the real file`);
      assert.equal(b.movedFromDemand, true);
    }
    const takeover = v.assumptions.find((a) => a.kind === "takeover")!;
    assert.ok(takeover, "the match is listed as an assumption");
    assert.match(takeover.what, /cost_ledger in cost_ledger\.csv/);
    assert.ok(takeover.affects.some((a) => a.includes("avg_unit_cost")));
    assert.deepEqual(v.gaps, []);

    // removing the real file shows what depends on it, and the table built from demand comes back
    const real = s.files.find((f) => f.fileName === "cost_ledger.csv")!;
    const preview = await removePreview(real.id);
    assert.ok(preview.dependents.some((d) => d.name === "avg_unit_cost"));
    await removeSource(real.id);
    v = await getDemand(m);
    assert.equal(one(v, "measure", "avg_unit_cost").bindings[0]!.sourceFileName.startsWith("unit_cost"), true);
    assert.deepEqual(v.gaps, []);
    await restoreSource(real.id);

    // reverse the match: the demand-built table is kept apart, the items go back to it
    await setTakeover(takeover.tableId!, false);
    s = await getSources(m);
    assert.equal(s.tables.filter((t) => t.name === "cost_ledger").length, 2);
    const kept = s.tables.find((t) => t.name === "cost_ledger" && t.keptApartFrom)!;
    assert.match(kept.keptApartFrom!, /cost_ledger\.csv/);
    v = await getDemand(m);
    assert.ok(one(v, "measure", "avg_unit_cost").bindings[0]!.fromDemand);
    assert.match(v.assumptions.find((a) => a.kind === "takeover")!.what, /kept apart/);
    // and apply it again
    await setTakeover(takeover.tableId!, true);
    v = await getDemand(m);
    assert.equal(one(v, "measure", "avg_unit_cost").bindings[0]!.sourceFileName, "cost_ledger.csv");
  });
});

describe("corrections", () => {
  test("rename, mark as important, remove, merge and split", async () => {
    const m = await newModel("corrections");
    await source(m, "sales.csv");
    await demand(m, "monthly_sales.sql");
    await demand(m, "region_ranking.sql");
    let v = await getDemand(m);
    const sum = v.items.find((i) => i.kind === "measure")!;
    await updateItem(sum.id, { name: "Net sales", important: true });
    v = await getDemand(m);
    assert.equal(v.items[0]!.name, "Net sales", "important items come first");
    assert.equal(v.items[0]!.important, true);

    // split: the ranking's mention becomes its own item
    const rankRef = v.items[0]!.refs.find((r) => r.fileName === "region_ranking.sql")!;
    const { newItemId } = await splitItem(sum.id, [rankRef.id], "Revenue");
    v = await getDemand(m);
    assert.equal(v.items.find((i) => i.id === sum.id)!.refs.length, 1);
    assert.equal(v.items.find((i) => i.id === newItemId)!.name, "Revenue");

    // merge them back; a later file asking for either lands on the merged item
    await mergeItems(sum.id, [sum.id, newItemId]);
    await demand(m, "sales_dashboard.twb");
    v = await getDemand(m);
    const merged = v.items.find((i) => i.id === sum.id)!;
    assert.equal(merged.refs.length, 3);
    assert.ok(!v.items.some((i) => i.id === newItemId));

    // remove something wrong; it is no longer in the demand, and can be put back
    const grain = items(v, "grain")[0]!;
    await updateItem(grain.id, { removed: true });
    v = await getDemand(m);
    assert.equal(items(v, "grain").length, 0);
    await updateItem(grain.id, { removed: false });
    assert.equal(items(await getDemand(m), "grain").length, 1);
  });
});

describe("reading reports with the AI", async () => {
  const configured = isConfigured(await loadAiSettings());
  for (const name of ["sales_report.png", "sales_report.pdf"]) {
    test(`${name}: measures, slicers and filters`, { skip: configured ? false : "AI is not configured", timeout: 240_000 }, async () => {
      const m = await newModel(`report ${name}`);
      await source(m, "sales.csv");
      await demand(m, name);
      const v = await getDemand(m);
      assert.equal(v.files[0]!.readBy, "ai");
      const names = (kind: string) => items(v, kind).map((i) => i.name.toLowerCase());
      for (const want of ["total sales", "order count"]) assert.ok(names("measure").some((n) => n.includes(want)), `measure ${want} in ${names("measure")}`);
      const slicers = items(v, "attribute").filter((i) => i.refs.some((r) => r.role === "slicer")).map((i) => i.name.toLowerCase());
      for (const want of ["region", "sales channel"]) assert.ok(slicers.some((n) => n.includes(want)), `slicer ${want} in ${slicers}`);
      const filters = items(v, "filter").flatMap((i) => i.refs.map((r) => r.detail.toLowerCase()));
      assert.ok(filters.some((f) => f.includes("west")), `region filter in ${filters}`);
      assert.ok(filters.some((f) => f.includes("2024")), `year filter in ${filters}`);
      // Total Sales ties to sales.sales_amount
      const total = items(v, "measure").find((i) => i.name.toLowerCase().includes("total sales"))!;
      assert.deepEqual(fieldOf(total), ["sales.sales_amount"]);
      assert.deepEqual(v.gaps, []);
    });
  }
});
