/**
 * A model designed from demand only gets the real file later: the guessed table is replaced and the logical model's
 * lineage moves over to the real fields, as one flagged update with a review of what moved. Ending the takeover moves
 * it back (undo, or swap back when later edits block the undo). Fixed design, no AI.
 */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { db, modelsTable, designProposalsTable, type SourceSwap } from "@workspace/db";
import { eq } from "drizzle-orm";
import { readSource, chunksOf } from "../src/lib/sources/read";
import { addSource, getSources, removeSource, restoreSource } from "../src/lib/sources/store";
import { readDemand } from "../src/lib/demand/read";
import { addDemand, knownFieldNames, setTakeover } from "../src/lib/demand/store";
import { loadDesignInputs, dataBlock } from "../src/lib/design/data";
import { applyDesign, proposeForChanges } from "../src/lib/design/run";
import { getDesign } from "../src/lib/design/store";
import { undoUpdate } from "../src/lib/design/updates";
import { clearSwapBlocks, setSwapTypes, widenType } from "../src/lib/design/swap";
import { logicalDiagramOf, lineageProblems } from "../src/lib/design/problems";
import { loadDiagramGraph, updateAttribute } from "../src/lib/modelStore";
import { resetDb, closeDb } from "./fixtures";

before(resetDb);
after(closeDb);

const dir = path.join(import.meta.dirname, "demand");
const file = (name: string) => readFileSync(path.join(dir, name));

async function source(modelId: number, name: string) {
  const buf = file(name);
  return addSource(modelId, name, await readSource({ fileName: name, chunks: chunksOf(buf), totalBytes: buf.length, keepSamples: true }));
}
async function demand(modelId: number, name: string) {
  const r = await readDemand(file(name), name, { knownFields: await knownFieldNames(modelId) });
  return addDemand(modelId, name, r);
}

/** sales.csv plus two SQL files that use finance.cost_ledger, which no source has; designed with a fixed design. */
async function designedFromDemand(name: string, opts: { fHandleFilter?: boolean; postingDim?: boolean } = {}) {
  const [m] = await db.insert(modelsTable).values({ name, description: "" }).returning();
  const modelId = m!.id;
  await source(modelId, "sales.csv");
  await demand(modelId, "unit_cost.sql");
  await demand(modelId, "supplier_cost.sql");
  const inp = await loadDesignInputs(modelId);
  const t = (n: string) => [...inp.idx.tables.values()].find((x) => x.active && x.name === n)!;
  const ledger = t("cost_ledger");
  assert.ok(ledger.fromDemand, "cost_ledger is built from demand");
  const sales = t("sales");
  const f = (tb: typeof ledger, n: string) => inp.idx.fieldsOf(tb.id).find((x) => x.name === n)!;
  const F = (tb: typeof ledger, n: string) => `F${f(tb, n).id}`;
  await applyDesign(
    modelId,
    {
      summary: "Product cost",
      tables: [
        {
          name: "fact_product_cost",
          role: "fact",
          grain: "one row per cost posting",
          lineage: {
            from: [`T${ledger.id}`, `T${sales.id}`],
            joins: [{ left: [F(ledger, "product_id")], right: [F(sales, "product_id")], kind: "inner", note: "cost of what was sold" }],
            filters: [opts.fHandleFilter ? `${F(ledger, "posted_on")} >= '2024-01-01'` : `T${ledger.id}.posted_on >= '2024-01-01'`],
          },
          columns: [
            { name: "product_id", type: f(ledger, "product_id").logicalType, from: [F(ledger, "product_id")] },
            { name: "supplier_code", type: f(ledger, "supplier_code").logicalType, from: [F(ledger, "supplier_code")] },
            { name: "unit_cost", type: f(ledger, "unit_cost").logicalType, from: [F(ledger, "unit_cost")] },
            { name: "cost_x2", type: "Decimal(18,2)", expression: `${F(ledger, "unit_cost")} * 2` },
            { name: "sales_amount", type: "Decimal(18,2)", from: [F(sales, "sales_amount")] },
          ],
        },
        ...(opts.postingDim
          ? [{ name: "dim_posting_date", role: "dimension", lineage: { from: [`T${ledger.id}`] }, columns: [{ name: "posted_on", type: "Date", pk: true, from: [F(ledger, "posted_on")] }] }]
          : []),
      ],
    },
    { replace: true },
  );
  const d = (await logicalDiagramOf(modelId))!;
  return { modelId, diagramId: d.id, ledgerId: ledger.id, guessedUnitCost: f(ledger, "unit_cost").logicalType };
}

async function swapRow(modelId: number, pred: (s: SourceSwap) => boolean) {
  const rows = await db.select().from(designProposalsTable).where(eq(designProposalsTable.modelId, modelId));
  return rows.filter((r) => r.swap && pred(r.swap));
}

async function fact(diagramId: number) {
  const g = await loadDiagramGraph(diagramId);
  const e = g.entities.find((x) => x.name === "fact_product_cost")!;
  const col = (n: string) => g.attributes.find((a) => a.entityId === e.id && a.name === n)!;
  return { g, e, col };
}

describe("a real file takes over a table worked out from demand", () => {
  test("the logical model's lineage moves to the real file, flagged with a review; reversing the takeover moves it back", async () => {
    const { modelId, diagramId, ledgerId, guessedUnitCost } = await designedFromDemand("Swap");
    const realFileId = await source(modelId, "cost_ledger.csv");
    const r = await proposeForChanges(modelId, { ai: false });
    assert.equal(r.updates, 1, "one update moves the lineage");

    const inp = await loadDesignInputs(modelId);
    const real = [...inp.idx.tables.values()].find((t) => t.active && !t.fromDemand && t.name === "cost_ledger")!;
    const realF = (n: string) => inp.idx.fieldsOf(real.id).find((x) => x.name === n)!.id;
    let x = await fact(diagramId);
    assert.ok(x.e.lineage!.sourceTableIds.includes(real.id), "the table is built from the real file");
    assert.ok(!x.e.lineage!.sourceTableIds.includes(ledgerId), "and no longer from the guessed table");
    assert.deepEqual(x.e.lineage!.joins[0]!.leftFieldIds, [realF("product_id")]);
    assert.match(x.e.lineage!.filters[0]!.expression, new RegExp(`^T${real.id}\\.posted_on`));
    assert.deepEqual(x.e.lineage!.filters[0]!.fieldIds, [realF("posted_on")]);
    assert.deepEqual(x.col("unit_cost").lineage!.fieldIds, [realF("unit_cost")]);
    assert.deepEqual(x.col("supplier_code").lineage!.fieldIds, [realF("supplier_code")]);
    assert.equal(x.col("cost_x2").lineage!.expression, `F${realF("unit_cost")} * 2`);
    assert.equal(x.col("sales_amount").lineage!.fieldIds.length, 1, "untouched column keeps its lineage");
    assert.ok(!x.g.attributes.some((a) => a.name === "ledger_id"), "real fields nothing used are not added blindly");
    assert.deepEqual((await lineageProblems(modelId)).problems, []);

    // the review
    const v = await getDesign(modelId);
    const p = v.proposals.find((q) => q.swap?.direction === "to_real")!;
    assert.ok(p, "the update carries a swap review");
    assert.equal(p.status, "auto");
    assert.match(p.title, /cost_ledger\.csv.*cost_ledger/);
    assert.deepEqual(p.tables, ["fact_product_cost"]);
    assert.deepEqual(p.swap!.fields.map((f) => f.demandName).sort(), ["posted_on", "product_id", "supplier_code", "unit_cost"]);
    assert.deepEqual(p.swap!.notUsed, ["ledger_id"]);
    assert.deepEqual(p.swap!.stillFromDemand, []);
    assert.ok(p.swap!.targets.includes("fact_product_cost") && p.swap!.targets.includes("fact_product_cost.unit_cost"));
    const realUnit = inp.idx.fields.get(realF("unit_cost"))!.logicalType;
    assert.notEqual(realUnit, guessedUnitCost, "the file's type differs from the guess");
    assert.equal(x.col("unit_cost").dataType, realUnit, "the guessed type is replaced by the real one");
    assert.ok(p.swap!.retyped.some((t) => t.column === "fact_product_cost.unit_cost" && t.from === guessedUnitCost && t.to === realUnit));
    assert.equal(x.col("product_id").dataType, "Integer", "a type the guess got right stays");
    // the architect now sees the real table only
    const block = dataBlock(inp);
    assert.ok(!block.includes("BUILT-FROM-DEMAND"), "the guessed table is not offered to the architect any more");
    assert.ok(!v.sourceTables.some((t) => t.tableId === ledgerId));
    // nothing more to do; ledger_id waits for the architect
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 0);
    assert.ok(v.pending.fields >= 1);

    // keep the tables apart: the move is undone and the lineage is back on the guessed table
    await setTakeover(ledgerId, false);
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);
    x = await fact(diagramId);
    assert.ok(x.e.lineage!.sourceTableIds.includes(ledgerId));
    assert.ok(!x.e.lineage!.sourceTableIds.includes(real.id));
    assert.equal(x.col("unit_cost").dataType, guessedUnitCost);
    const first = (await swapRow(modelId, (s) => s.direction === "to_real"))[0]!;
    assert.equal(first.status, "undone");
    assert.equal(first.swap!.reversal, "undone");
    assert.deepEqual((await lineageProblems(modelId)).problems, []);

    // use the real file again: moved over again
    await setTakeover(ledgerId, true);
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);
    x = await fact(diagramId);
    assert.ok(x.e.lineage!.sourceTableIds.includes(real.id));
    let open = (await swapRow(modelId, (s) => s.direction === "to_real" && !s.reversal)).find((q) => q.status === "auto")!;
    assert.ok(open);

    // the user undoes the move: it is not redone on its own...
    await undoUpdate(open.id);
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 0);
    x = await fact(diagramId);
    assert.ok(x.e.lineage!.sourceTableIds.includes(ledgerId), "the user's undo stands");
    assert.deepEqual((await lineageProblems(modelId)).problems, [], "the guessed fields still resolve to the real file");
    // ...until they ask for the real file again
    await clearSwapBlocks(ledgerId);
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);
    x = await fact(diagramId);
    assert.ok(x.e.lineage!.sourceTableIds.includes(real.id));

    // a later edit blocks a plain undo: removing the real file swaps the lineage back instead
    open = (await swapRow(modelId, (s) => s.direction === "to_real" && !s.reversal)).find((q) => q.status === "auto")!;
    await new Promise((res) => setTimeout(res, 5));
    await updateAttribute(x.col("unit_cost").id, { definition: "Cost per unit, my words" }, "user");
    await removeSource(realFileId);
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);
    x = await fact(diagramId);
    assert.ok(x.e.lineage!.sourceTableIds.includes(ledgerId), "lineage is back on the guessed table");
    assert.ok(!x.e.lineage!.sourceTableIds.includes(real.id));
    assert.equal(x.col("unit_cost").definition, "Cost per unit, my words", "the user's edit stays");
    const ledgerFields = new Set(inp.idx.fieldsOf(ledgerId).map((f) => f.id));
    assert.ok(x.col("unit_cost").lineage!.fieldIds.every((id) => ledgerFields.has(id)));
    assert.deepEqual((await lineageProblems(modelId)).problems, []);
    const orig = (await db.select().from(designProposalsTable).where(eq(designProposalsTable.id, open.id)))[0]!;
    assert.equal(orig.swap!.reversal, "swapped_back");
    const back = (await swapRow(modelId, (s) => s.direction === "to_demand"))[0]!;
    assert.ok(back, "the move back is its own update with a review");
    assert.match(back.title, /built from demand/);

    // restoring the real file moves it over once more
    await restoreSource(realFileId);
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);
    x = await fact(diagramId);
    assert.ok(x.e.lineage!.sourceTableIds.includes(real.id));
    assert.equal((await getSources(modelId)).tables.filter((t) => t.name === "cost_ledger").length, 1);
  });
});

describe("a real file that holds only some of the guessed fields", () => {
  test("only what moved is traced to the real file; the rest stays on the guessed table; nothing is rewritten twice", async () => {
    const { modelId, diagramId, ledgerId } = await designedFromDemand("Partial swap", { fHandleFilter: true, postingDim: true });
    // the real export has no posted_on column
    const csv = file("cost_ledger.csv").toString().trim().split("\n").map((l) => l.split(",").slice(0, 4).join(",")).join("\n") + "\n";
    const buf = Buffer.from(csv);
    await addSource(modelId, "cost_ledger.csv", await readSource({ fileName: "cost_ledger.csv", chunks: chunksOf(buf), totalBytes: buf.length, keepSamples: true }));
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);

    const inp = await loadDesignInputs(modelId);
    const real = [...inp.idx.tables.values()].find((t) => t.active && !t.fromDemand && t.name === "cost_ledger")!;
    const postedOn = inp.idx.fieldsOf(ledgerId).find((f) => f.name === "posted_on")!.id;
    const x = await fact(diagramId);
    // the fact moved its columns and join but its filter still uses the guessed posted_on (an F handle)
    assert.ok(x.e.lineage!.sourceTableIds.includes(real.id));
    assert.ok(x.e.lineage!.sourceTableIds.includes(ledgerId), "the guessed table stays a source while the filter uses it");
    assert.deepEqual(x.e.lineage!.filters[0]!.fieldIds, [postedOn]);
    // a table that only uses the field the real file lacks is not touched
    const dim = x.g.entities.find((e) => e.name === "dim_posting_date")!;
    assert.deepEqual(dim.lineage!.sourceTableIds, [ledgerId]);
    const p = (await getDesign(modelId)).proposals.find((q) => q.swap?.direction === "to_real")!;
    assert.deepEqual(p.swap!.stillFromDemand, ["posted_on"]);
    assert.ok(!p.swap!.targets.some((t) => t.startsWith("dim_posting_date")));
    assert.deepEqual((await lineageProblems(modelId)).problems, []);
    // a second pass finds nothing to move
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 0);
    assert.equal((await swapRow(modelId, (s) => s.direction === "to_real")).length, 1);
  });
});

describe("choosing the column types when a real file takes over", () => {
  test("widening sizes sample types up to a standard size and never below the guess", () => {
    assert.equal(widenType("Decimal(4,2)", "Decimal(18,2)"), "Decimal(18,2)");
    assert.equal(widenType("Decimal(4,2)", "Decimal(20,4)"), "Decimal(20,4)");
    assert.equal(widenType("Decimal(5,3)", "String(50)"), "Decimal(18,3)");
    assert.equal(widenType("String(20)", "String(50)"), "String(255)");
    assert.equal(widenType("String(20)", "Text"), "Text");
    assert.equal(widenType("Integer", "BigInt"), "BigInt");
    assert.equal(widenType("Integer", "String(10)"), null);
    assert.equal(widenType("Date", "Timestamp"), null);
    assert.equal(widenType("Decimal(20,2)", "Decimal(10,2)"), null, "already wide enough");
  });

  test("keep the guessed types, widen them, or take the file's; undo puts the guesses back", async () => {
    const { modelId, diagramId, guessedUnitCost } = await designedFromDemand("Swap types");
    await source(modelId, "cost_ledger.csv");
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);
    let p = (await getDesign(modelId)).proposals.find((q) => q.swap?.direction === "to_real")!;
    const r = p.swap!.retyped.find((t) => t.column === "fact_product_cost.unit_cost")!;
    assert.equal(p.swap!.typeChoice, "real", "the file's types are used by default");
    assert.equal(r.from, guessedUnitCost);
    assert.equal(r.to, r.real);
    assert.equal(r.rows, 4, "the file's type came from 4 values");
    assert.equal(r.real, "Decimal(4,2)");
    assert.equal(r.widened, widenType(r.real, guessedUnitCost));
    assert.ok(r.widened, "a sample-sized decimal can be widened");

    // keep the guess
    let res = await setSwapTypes(p.id, "guessed");
    assert.equal(res.changed, p.swap!.retyped.length);
    assert.equal((await fact(diagramId)).col("unit_cost").dataType, guessedUnitCost);
    p = (await getDesign(modelId)).proposals.find((q) => q.id === p.id)!;
    assert.equal(p.swap!.typeChoice, "guessed");
    assert.equal(p.swap!.retyped.find((t) => t.column === r.column)!.to, guessedUnitCost);
    let x = await fact(diagramId);
    assert.ok(x.col("unit_cost").lineage!.fieldIds.length === 1, "lineage stays on the real field");

    // widen
    res = await setSwapTypes(p.id, "widen");
    assert.equal((await fact(diagramId)).col("unit_cost").dataType, r.widened);
    // back to the file's types
    await setSwapTypes(p.id, "real");
    assert.equal((await fact(diagramId)).col("unit_cost").dataType, r.real);

    // a type the user changed since is left alone
    await new Promise((res) => setTimeout(res, 5));
    x = await fact(diagramId);
    await updateAttribute(x.col("unit_cost").id, { dataType: "Decimal(12,4)" }, "user");
    res = await setSwapTypes(p.id, "guessed");
    assert.deepEqual(res.skipped, ["fact_product_cost.unit_cost"]);
    assert.equal((await fact(diagramId)).col("unit_cost").dataType, "Decimal(12,4)");
  });

  test("undoing the update after a type choice puts the guessed types and lineage back", async () => {
    const { modelId, diagramId, ledgerId, guessedUnitCost } = await designedFromDemand("Swap types undo");
    await source(modelId, "cost_ledger.csv");
    assert.equal((await proposeForChanges(modelId, { ai: false })).updates, 1);
    const p = (await getDesign(modelId)).proposals.find((q) => q.swap?.direction === "to_real")!;
    await setSwapTypes(p.id, "widen");
    await undoUpdate(p.id);
    const x = await fact(diagramId);
    assert.equal(x.col("unit_cost").dataType, guessedUnitCost);
    assert.ok(x.e.lineage!.sourceTableIds.includes(ledgerId));
    await assert.rejects(setSwapTypes(p.id, "real"), /no longer in the model/);
  });
});
