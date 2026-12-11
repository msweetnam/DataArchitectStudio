/**
 * A model built only from report PDFs: no source files and no DDL, just three lending reports. The tables are worked
 * out from how the reports use the data, so the same thing must land in one table whichever file names it (the AI
 * guesses table names and is not consistent about plural or case), and the logical model must design from them.
 *
 * The deterministic tests feed a fixed AI reply for each PDF (the JSON the reader asks for) through the same parsing and
 * store path as an upload, then apply a fixed design through the path the architect takes. The AI tests read the real
 * PDFs and run the real architect, and skip when AI is not configured.
 */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { db, modelsTable, diagramsTable } from "@workspace/db";
import { getSources } from "../src/lib/sources/store";
import { Problems } from "../src/lib/sources/types";
import { readDemand } from "../src/lib/demand/read";
import { demandFromAiReply } from "../src/lib/demand/ai-read";
import { addDemand, getDemand, knownFieldNames } from "../src/lib/demand/store";
import { canon } from "../src/lib/demand/match";
import { loadDesignInputs, type DesignInputs } from "../src/lib/design/data";
import { applyDesign, startDesign, type DesignResult } from "../src/lib/design/run";
import { getDesign } from "../src/lib/design/store";
import { loadDiagramGraph } from "../src/lib/modelStore";
import { isConfigured, loadAiSettings } from "../src/lib/ai";
import { resetDb, closeDb } from "./fixtures";

before(resetDb);
after(closeDb);

const dir = path.join(import.meta.dirname, "demand");
const PORTFOLIO = "loan_portfolio_report.pdf";
const ACCOUNTS = "customer_accounts_report.pdf";
const DELINQUENCY = "loan_delinquency_report.pdf";
const PDFS = [PORTFOLIO, ACCOUNTS, DELINQUENCY];

/** A new model the way the app makes one: a logical diagram and nothing else. */
async function newModel(name: string) {
  const [m] = await db.insert(modelsTable).values({ name, description: "", sourceType: "sources" }).returning();
  await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical Model" });
  return m!.id;
}

type Field = { table: string | null; column: string };
type ReplyItem = { kind: string; name: string; aggregation?: string; calculation?: string; role?: string; level?: string; condition?: string; fields: Field[]; place: string };
const f = (table: string | null, column: string): Field => ({ table, column });

/**
 * What the AI replies for each PDF when no sources exist yet. Table names drift between files the way the AI's
 * guesses do: loan / Loans / LOAN, Customers / customer, accounts / Account, branch / Branches.
 */
const REPLIES: Record<string, { summary: string; items: ReplyItem[] }> = {
  [PORTFOLIO]: {
    summary: "Monthly loan portfolio report for 2024: outstanding balance, loan count and interest rate by branch and loan type.",
    items: [
      { kind: "measure", name: "Outstanding Balance", aggregation: "sum", calculation: "SUM(outstanding_balance)", fields: [f("loan", "outstanding_balance")], place: "page 1, KPI card" },
      { kind: "measure", name: "Number of Loans", aggregation: "count", calculation: "COUNT(loan_id)", fields: [f("loan", "loan_id")], place: "page 1, KPI card" },
      { kind: "measure", name: "Average Interest Rate", aggregation: "avg", calculation: "AVG(interest_rate)", fields: [f("loan", "interest_rate")], place: "page 1, KPI card" },
      { kind: "attribute", name: "Branch", role: "slicer", fields: [f("branch", "branch_name")], place: "page 1, slicer" },
      { kind: "attribute", name: "Loan Type", role: "slicer", fields: [f("loan", "loan_type")], place: "page 1, slicer" },
      { kind: "attribute", name: "Month", role: "group", level: "month", fields: [f("loan", "snapshot_date")], place: "Outstanding Balance by Month" },
      { kind: "filter", name: "Loan Status", condition: "Loan Status = Active", fields: [f("loan", "loan_status")], place: "page 1, slicer" },
      { kind: "filter", name: "Year", condition: "Year = 2024", fields: [f("loan", "snapshot_date")], place: "page 1, slicer" },
      { kind: "grain", name: "Monthly", level: "month", fields: [], place: "page 1, subtitle" },
    ],
  },
  [ACCOUNTS]: {
    summary: "Monthly customer account overview: customers, deposits and average balance by segment, branch and account type.",
    items: [
      { kind: "measure", name: "Number of Customers", aggregation: "count_distinct", calculation: "COUNT(DISTINCT customer_id)", fields: [f("Customers", "customer_id")], place: "page 1, KPI card" },
      { kind: "measure", name: "Total Deposits", aggregation: "sum", calculation: "SUM(balance)", fields: [f("accounts", "balance")], place: "page 1, KPI card" },
      { kind: "measure", name: "Average Account Balance", aggregation: "avg", calculation: "AVG(balance)", fields: [f("Account", "balance")], place: "page 1, KPI card" },
      { kind: "attribute", name: "Branch", role: "slicer", fields: [f("Branches", "branch_name")], place: "page 1, slicer" },
      { kind: "attribute", name: "Customer Segment", role: "slicer", fields: [f("customers", "segment")], place: "page 1, slicer" },
      { kind: "attribute", name: "Account Type", role: "slicer", fields: [f("account", "account_type")], place: "page 1, slicer" },
      { kind: "attribute", name: "Month", role: "group", level: "month", fields: [f("account", "balance_date")], place: "Total Deposits by Month and Account Type" },
      { kind: "filter", name: "Account Status", condition: "Account Status = Open", fields: [f("account", "account_status")], place: "page 1, footer" },
      { kind: "grain", name: "Monthly", level: "month", fields: [], place: "page 1, subtitle" },
    ],
  },
  [DELINQUENCY]: {
    summary: "Quarterly view of delinquent loans by branch, loan type and customer segment.",
    items: [
      { kind: "measure", name: "Delinquent Balance", aggregation: "calculated", calculation: "SUM(outstanding_balance) WHERE days_past_due >= 30", fields: [f("Loans", "outstanding_balance")], place: "page 1, KPI card" },
      { kind: "measure", name: "Delinquent Loans", aggregation: "calculated", calculation: "COUNT(loan_id) WHERE days_past_due >= 30", fields: [f("loans", "loan_id")], place: "page 1, KPI card" },
      { kind: "measure", name: "Average Days Past Due", aggregation: "avg", calculation: "AVG(days_past_due)", fields: [f("loan", "days_past_due")], place: "page 1, KPI card" },
      { kind: "kpi", name: "Delinquency Rate", aggregation: "calculated", calculation: "Delinquent Balance / Outstanding Balance", fields: [f("loan", "outstanding_balance"), f("loan", "days_past_due")], place: "page 1, KPI card" },
      { kind: "attribute", name: "Branch", role: "slicer", fields: [f("branch", "branch_name")], place: "page 1, slicer" },
      { kind: "attribute", name: "Loan Type", role: "slicer", fields: [f("LOAN", "loan_type")], place: "page 1, slicer" },
      { kind: "attribute", name: "Customer Segment", role: "slicer", fields: [f("customer", "segment")], place: "page 1, slicer" },
      { kind: "attribute", name: "Month", role: "group", level: "month", fields: [f("loan", "snapshot_date")], place: "Delinquent Balance by Month and Customer Segment" },
      { kind: "filter", name: "Days Past Due", condition: "Days Past Due >= 30", fields: [f("loan", "days_past_due")], place: "page 1, footer" },
      { kind: "grain", name: "Monthly", level: "month", fields: [], place: "page 1, subtitle" },
    ],
  },
};

/** Add a PDF with a fixed AI reply, through the same parsing and store path as an upload. */
async function addPdf(modelId: number, name: string) {
  const bytes = readFileSync(path.join(dir, name)).length;
  const r = demandFromAiReply(JSON.stringify(REPLIES[name]), "report", "PDF", new Problems(), bytes);
  assert.equal(r.items.length, REPLIES[name]!.items.length, `every item in the reply for ${name} is kept`);
  return addDemand(modelId, name, r);
}

/** Every table worked out from demand, and the checks that its names hold together across the files. */
async function demandTables(modelId: number) {
  const s = await getSources(modelId);
  assert.ok(s.files.length > 0, "tables were worked out from the reports");
  assert.ok(s.files.every((x) => x.origin === "demand"), `only sources built from demand (have ${s.files.map((x) => `${x.fileName}:${x.origin}`).join(", ")})`);
  const tables = s.tables;
  // one table per name, however the files spell it
  const byCanon = new Map<string, string[]>();
  for (const t of tables) byCanon.set(canon(t.name), [...(byCanon.get(canon(t.name)) ?? []), t.name]);
  for (const [c, names] of byCanon) assert.equal(names.length, 1, `one table for ${c} (have ${names.join(", ")})`);
  // within a table, one field per name
  for (const t of tables) {
    const seen = new Set<string>();
    for (const x of t.fields) {
      assert.ok(!seen.has(canon(x.name)), `${t.name}.${x.name} appears once`);
      seen.add(canon(x.name));
    }
  }
  const table = (name: string) => {
    const t = tables.find((x) => canon(x.name) === canon(name));
    assert.ok(t, `table ${name} (have ${tables.map((x) => x.name).join(", ")})`);
    return t!;
  };
  return { s, tables, table };
}

/** Handles for the design: source table T<id>, field F<id>, demand item D<id>, found by name. */
function handles(inp: DesignInputs) {
  const t = (name: string) => {
    const x = [...inp.idx.tables.values()].find((y) => y.active && canon(y.name) === canon(name));
    assert.ok(x, `source table ${name}`);
    return x!;
  };
  const F = (table: string, field: string) => {
    const x = inp.idx.fieldsOf(t(table).id).find((y) => y.active && y.name.toLowerCase() === field.toLowerCase());
    assert.ok(x, `field ${table}.${field}`);
    return `F${x!.id}`;
  };
  const D = (kind: string, name: string, table?: string) => {
    const x = inp.items.find((i) => i.kind === kind && i.name.toLowerCase() === name.toLowerCase() && (!table || i.bindings.some((b) => canon(b.tableName) === canon(table))));
    assert.ok(x, `demand item ${kind} ${name} (have ${inp.items.map((i) => `${i.kind} ${i.name}`).join(", ")})`);
    return `D${x!.id}`;
  };
  return { T: (name: string) => `T${t(name).id}`, F, D };
}

/** A fixed Kimball design for the three reports: loan and account balance facts with conformed branch, customer and date. */
function fixedDesign(inp: DesignInputs): DesignResult {
  const { T, F, D } = handles(inp);
  return {
    summary: "Monthly loan and account balance snapshots with conformed branch, customer and date dimensions, worked out from three report PDFs.",
    processes: [
      { name: "Loan balances", grain: "one row per loan per month", fact: "fact_loan_month", description: "Loan portfolio and delinquency reports" },
      { name: "Account balances", grain: "one row per account per month", fact: "fact_account_month", description: "Customer account overview" },
    ],
    tables: [
      {
        name: "dim_branch",
        role: "dimension",
        history: "SCD1",
        definition: "A branch of the bank",
        lineage: { from: [T("branch")], serves: [D("attribute", "Branch")] },
        columns: [
          { name: "branch_key", type: "Integer", pk: true, from: [F("branch", "branch_name")] },
          { name: "branch_name", type: "String(100)", from: [F("branch", "branch_name")], serves: [D("attribute", "Branch")] },
        ],
      },
      {
        name: "dim_customer",
        role: "dimension",
        history: "SCD2",
        definition: "A customer of the bank",
        lineage: { from: [T("customer")], serves: [D("attribute", "Customer Segment")] },
        columns: [
          { name: "customer_key", type: "BigInteger", pk: true, from: [F("customer", "customer_id")] },
          { name: "customer_id", type: "String(50)", from: [F("customer", "customer_id")], serves: [D("measure", "Number of Customers")] },
          { name: "segment", type: "String(50)", from: [F("customer", "segment")], serves: [D("attribute", "Customer Segment")] },
        ],
      },
      {
        name: "dim_date",
        role: "dimension",
        definition: "Calendar months",
        lineage: { from: [T("loan"), T("account")], serves: [D("grain", "month")] },
        columns: [
          { name: "date_key", type: "Integer", pk: true, from: [F("loan", "snapshot_date"), F("account", "balance_date")] },
          { name: "month_start", type: "Date", from: [F("loan", "snapshot_date"), F("account", "balance_date")], serves: [D("attribute", "Month", "loan"), D("attribute", "Month", "account"), D("filter", "Year")] },
        ],
      },
      {
        name: "fact_loan_month",
        role: "fact",
        grain: "one row per loan per month",
        process: "Loan balances",
        lineage: { from: [T("loan")], serves: [D("measure", "Outstanding Balance"), D("measure", "Number of Loans")] },
        columns: [
          { name: "loan_id", type: "String(50)", pk: true, from: [F("loan", "loan_id")], serves: [D("measure", "Number of Loans"), D("measure", "Delinquent Loans")] },
          { name: "date_key", type: "Integer", pk: true, from: [F("loan", "snapshot_date")] },
          { name: "branch_key", type: "Integer", from: [F("branch", "branch_name")] },
          { name: "customer_key", type: "BigInteger", from: [F("customer", "customer_id")] },
          { name: "loan_type", type: "String(50)", from: [F("loan", "loan_type")], serves: [D("attribute", "Loan Type")] },
          { name: "loan_status", type: "String(20)", from: [F("loan", "loan_status")], serves: [D("filter", "Loan Status")] },
          { name: "outstanding_balance", type: "Decimal(18,2)", from: [F("loan", "outstanding_balance")], serves: [D("measure", "Outstanding Balance"), D("measure", "Delinquent Balance")] },
          { name: "interest_rate", type: "Decimal(9,4)", from: [F("loan", "interest_rate")], serves: [D("measure", "Average Interest Rate")] },
          { name: "days_past_due", type: "Integer", from: [F("loan", "days_past_due")], serves: [D("measure", "Average Days Past Due"), D("filter", "Days Past Due")] },
          { name: "delinquency_rate", type: "Decimal(9,4)", expression: `CASE WHEN ${F("loan", "days_past_due")} >= 30 THEN ${F("loan", "outstanding_balance")} ELSE 0 END`, serves: [D("kpi", "Delinquency Rate")] },
        ],
      },
      {
        name: "fact_account_month",
        role: "fact",
        grain: "one row per account per month",
        process: "Account balances",
        lineage: { from: [T("account")], serves: [D("measure", "Total Deposits")] },
        columns: [
          { name: "date_key", type: "Integer", pk: true, from: [F("account", "balance_date")] },
          { name: "branch_key", type: "Integer", from: [F("branch", "branch_name")] },
          { name: "customer_key", type: "BigInteger", pk: true, from: [F("customer", "customer_id")] },
          { name: "account_type", type: "String(50)", pk: true, from: [F("account", "account_type")], serves: [D("attribute", "Account Type")] },
          { name: "account_status", type: "String(20)", from: [F("account", "account_status")], serves: [D("filter", "Account Status")] },
          { name: "balance", type: "Decimal(18,2)", from: [F("account", "balance")], serves: [D("measure", "Total Deposits"), D("measure", "Average Account Balance")] },
        ],
      },
    ],
    relationships: [
      { parent: "dim_branch", child: "fact_loan_month", columns: [["branch_key", "branch_key"]] },
      { parent: "dim_customer", child: "fact_loan_month", columns: [["customer_key", "customer_key"]] },
      { parent: "dim_date", child: "fact_loan_month", columns: [["date_key", "date_key"]] },
      { parent: "dim_branch", child: "fact_account_month", columns: [["branch_key", "branch_key"]] },
      { parent: "dim_customer", child: "fact_account_month", columns: [["customer_key", "customer_key"]] },
      { parent: "dim_date", child: "fact_account_month", columns: [["date_key", "date_key"]] },
    ],
    assumptions: [
      { kind: "interpretation", title: "Loans and accounts are snapshotted monthly", reason: "All three reports show monthly figures", tables: ["fact_loan_month", "fact_account_month"] },
    ],
  };
}

describe("a model built only from report PDFs (fixed AI readings)", () => {
  test("tables worked out from three PDFs use one name per thing across files, and every file is listed on what it uses", async () => {
    const m = await newModel("reports only");
    const created: Record<string, number> = {};
    for (const name of PDFS) created[name] = (await addPdf(m, name)).createdTables;
    assert.equal(created[PORTFOLIO], 2, "loan and branch");
    assert.equal(created[ACCOUNTS], 2, "customer and account; branch is reused");
    assert.equal(created[DELINQUENCY], 0, "loan, branch and customer are all reused");

    const { s, tables, table } = await demandTables(m);
    assert.deepEqual(tables.map((t) => canon(t.name)).sort(), ["account", "branch", "customer", "loan"]);
    // a table keeps the name it was first given; later spellings land in it
    assert.equal(table("loan").name, "loan");
    assert.equal(table("customer").name, "Customers");
    assert.equal(table("account").name, "accounts");
    assert.equal(table("branch").name, "branch");
    assert.equal(s.files.length, 2, "one source built from demand per PDF that added tables");

    const files = (name: string) => table(name).demandFiles.map((d) => d.fileName);
    assert.deepEqual(files("branch"), PDFS, "branch is used by all three reports");
    assert.deepEqual(files("loan"), [PORTFOLIO, DELINQUENCY]);
    assert.deepEqual(files("customer"), [ACCOUNTS, DELINQUENCY]);
    assert.deepEqual(files("account"), [ACCOUNTS]);

    const fieldsOf = (name: string) => table(name).fields.map((x) => x.name);
    assert.deepEqual(fieldsOf("loan").sort(), ["days_past_due", "interest_rate", "loan_id", "loan_status", "loan_type", "outstanding_balance", "snapshot_date"]);
    assert.deepEqual(fieldsOf("account").sort(), ["account_status", "account_type", "balance", "balance_date"]);
    assert.deepEqual(fieldsOf("customer").sort(), ["customer_id", "segment"]);
    assert.deepEqual(fieldsOf("branch"), ["branch_name"]);
    // a field the files share lives in one table and lists each file
    const field = (t: string, x: string) => table(t).fields.find((y) => y.name === x)!;
    assert.deepEqual(field("loan", "outstanding_balance").demandFiles.map((d) => d.fileName), [PORTFOLIO, DELINQUENCY]);
    assert.deepEqual(field("loan", "loan_type").demandFiles.map((d) => d.fileName), [PORTFOLIO, DELINQUENCY]);
    assert.deepEqual(field("customer", "segment").demandFiles.map((d) => d.fileName), [ACCOUNTS, DELINQUENCY]);
    assert.deepEqual(field("branch", "branch_name").demandFiles.map((d) => d.fileName), PDFS);
    // numbers are numbers, dates are dates
    assert.equal(field("loan", "outstanding_balance").logicalType, "Decimal(18,2)");
    assert.equal(field("account", "balance_date").logicalType, "Date");

    // the demand: each thing asked for once, with every file that asks for it, and nothing is a gap
    const v = await getDemand(m);
    assert.deepEqual(v.files.map((x) => [x.fileName, x.readBy, x.format]), PDFS.map((n) => [n, "ai", "PDF"]));
    const item = (kind: string, name: string) => {
      const found = v.items.filter((i) => i.kind === kind && i.name.toLowerCase() === name.toLowerCase());
      assert.equal(found.length, 1, `one ${kind} ${name} (have ${v.items.map((i) => `${i.kind} ${i.name}`).join(", ")})`);
      return found[0]!;
    };
    const askedBy = (i: (typeof v.items)[number]) => [...new Set(i.refs.map((r) => r.fileName))];
    assert.deepEqual(askedBy(item("attribute", "Branch")), PDFS);
    assert.deepEqual(askedBy(item("attribute", "Loan Type")), [PORTFOLIO, DELINQUENCY]);
    assert.deepEqual(askedBy(item("attribute", "Customer Segment")), [ACCOUNTS, DELINQUENCY]);
    assert.deepEqual(askedBy(item("grain", "month")), PDFS);
    const months = v.items.filter((i) => i.kind === "attribute" && i.name === "Month");
    assert.equal(months.length, 2, "the loan month and the account month are different fields");
    assert.deepEqual(askedBy(months.find((i) => i.bindings[0]!.tableName === "loan")!), [PORTFOLIO, DELINQUENCY]);
    assert.equal(item("measure", "Total Deposits").bindings[0]!.sourceFieldId, item("measure", "Average Account Balance").bindings[0]!.sourceFieldId, "accounts.balance and Account.balance are one field");
    for (const i of v.items) for (const b of i.bindings) assert.equal(b.fromDemand, true, `${i.name} is tied to a table built from demand`);
    assert.deepEqual(v.gaps, []);
  });

  test("the logical model designs from the PDFs alone: facts with grain, conformed dimensions, every column traced, every demand item served", async () => {
    const m = await newModel("reports only design");
    for (const name of PDFS) await addPdf(m, name);
    const inp = await loadDesignInputs(m);
    assert.ok([...inp.idx.tables.values()].some((t) => t.active), "there is something to design from, without any source file");

    const r = await applyDesign(m, fixedDesign(inp), { replace: true });
    assert.deepEqual(r.errors, [], "the design applies cleanly");

    const v = await getDesign(m);
    assert.equal(v.status, "ready");
    assert.deepEqual(v.tables.map((t) => t.name).sort(), ["dim_branch", "dim_customer", "dim_date", "fact_account_month", "fact_loan_month"]);
    const facts = v.tables.filter((t) => t.role === "fact");
    assert.equal(facts.length, 2);
    for (const fct of facts) assert.ok(fct.grain, `${fct.name} states its grain`);
    assert.equal(v.busMatrix.rows.length, 2);
    for (const row of v.busMatrix.rows) assert.equal(row.dimensionEntityIds.length, 3, `${row.fact} uses branch, customer and date`);
    assert.deepEqual(v.busMatrix.dimensions.filter((d) => d.conformed).map((d) => d.name).sort(), ["dim_branch", "dim_customer", "dim_date"]);

    // every target table and column traces back to tables worked out from the PDFs
    const demandBuilt = new Set([...inp.idx.tables.values()].filter((t) => t.fromDemand).map((t) => t.id));
    for (const t of v.tables) {
      assert.ok(t.sources.length > 0 && t.sources.every((x) => demandBuilt.has(x.tableId)), `${t.name} comes from tables built from demand`);
      for (const c of t.columns) assert.ok(c.sources.length > 0 || c.expression, `${t.name}.${c.name} is traced`);
    }
    for (const c of v.coverage) assert.equal(c.status, "served", `${c.kind} ${c.name} is served`);
    assert.deepEqual(v.problems, [], "no lineage problems");

    // the logical diagram holds the design
    const g = await loadDiagramGraph(v.diagramId!);
    assert.equal(g.entities.length, 5);
    assert.equal(g.relationships.length, 6);
  });
});

describe("a model built only from report PDFs (real AI)", async () => {
  const configured = isConfigured(await loadAiSettings());

  const waitReady = async (modelId: number, minutes = 20) => {
    const end = Date.now() + minutes * 60_000;
    for (;;) {
      const v = await getDesign(modelId);
      if (!["designing", "revising", "proposing"].includes(v.status)) return v;
      if (Date.now() > end) throw new Error(`still ${v.status}: ${v.statusMessage}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  };

  test("reads three PDFs into tables with consistent names, then designs the logical model", { skip: !configured && "AI is not configured", timeout: 40 * 60_000 }, async () => {
    const m = await newModel("reports only, AI");
    for (const name of PDFS) {
      const r = await readDemand(readFileSync(path.join(dir, name)), name, { knownFields: await knownFieldNames(m) });
      assert.equal(r.readBy, "ai");
      assert.ok(r.items.length > 0, `${name}: the AI found what the report asks for`);
      await addDemand(m, name, r);
    }
    const { tables } = await demandTables(m);
    const summary = tables.map((t) => `${t.name}(${t.fields.map((x) => x.name).join(",")})`).join("; ");

    // the things the reports share land on one field, so one item lists every file that asks for it
    const v = await getDemand(m);
    const askedBy = (kind: string, re: RegExp) => {
      const found = v.items.filter((i) => i.kind === kind && !i.removed && re.test(i.name));
      assert.ok(found.length >= 1, `${kind} ${re} (have ${v.items.map((i) => `${i.kind} ${i.name}`).join(", ")})`);
      return new Set(found.flatMap((i) => i.refs.map((r) => r.fileName)));
    };
    const branchFiles = askedBy("attribute", /branch/i);
    assert.equal(branchFiles.size, 3, `branch asked for by all three reports (${[...branchFiles].join(", ")}); tables: ${summary}`);
    const branchItems = v.items.filter((i) => i.kind === "attribute" && !i.removed && /branch/i.test(i.name));
    assert.equal(new Set(branchItems.flatMap((i) => i.bindings.map((b) => b.sourceFieldId))).size, 1, `every report's branch is the same field; tables: ${summary}`);
    const segmentItems = v.items.filter((i) => i.kind === "attribute" && !i.removed && /segment/i.test(i.name));
    assert.equal(new Set(segmentItems.flatMap((i) => i.bindings.map((b) => b.sourceFieldId))).size, 1, `customer segment is one field in both reports; tables: ${summary}`);
    const loanTypeItems = v.items.filter((i) => i.kind === "attribute" && !i.removed && /loan type/i.test(i.name));
    assert.equal(new Set(loanTypeItems.flatMap((i) => i.bindings.map((b) => b.sourceFieldId))).size, 1, `loan type is one field in both reports; tables: ${summary}`);
    assert.deepEqual(v.gaps, []);

    // the logical model designs from them
    await startDesign(m);
    const d = await waitReady(m);
    assert.equal(d.status, "ready", d.statusMessage ?? "");
    const facts = d.tables.filter((t) => t.role === "fact");
    assert.ok(facts.length >= 1, `at least one fact (tables: ${d.tables.map((t) => `${t.name}:${t.role}`).join(", ")})`);
    for (const fct of facts) assert.ok(fct.grain, `${fct.name} states its grain`);
    assert.ok(d.busMatrix.rows.some((r) => r.dimensionEntityIds.length >= 1), "facts link to dimensions");
    const demandBuilt = new Set([...(await loadDesignInputs(m)).idx.tables.values()].filter((t) => t.fromDemand).map((t) => t.id));
    for (const t of d.tables) assert.ok(t.sources.every((x) => demandBuilt.has(x.tableId)), `${t.name} comes only from tables built from demand`);
    const cols = d.tables.flatMap((t) => t.columns.map((c) => ({ t: t.name, ...c })));
    const untraced = cols.filter((c) => !c.sources.length && !c.expression);
    assert.ok(untraced.length <= Math.ceil(cols.length * 0.1), `columns without sources: ${untraced.map((c) => `${c.t}.${c.name}`).join(", ")}`);
    for (const c of d.coverage) assert.ok(c.status !== "gap", `${c.kind} ${c.name} is served or left out`);
  });
});
