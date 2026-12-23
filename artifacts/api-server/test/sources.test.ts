import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { createReadStream, createWriteStream, readFileSync, statSync, unlinkSync } from "node:fs";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { db, modelsTable } from "@workspace/db";
import { readSource, chunksOf, rereadName } from "../src/lib/sources/read";
import {
  addSource,
  getSources,
  rereadSource,
  correctField,
  setLinkStatus, deleteUserLink,
  removePreview,
  removeSource,
  restoreSource,
  setKeepSamples,
  type SourcesView,
} from "../src/lib/sources/store";
import { SCAN_BYTES } from "../src/lib/sources/types";
import { resetDb, closeDb } from "./fixtures";

const dir = path.join(import.meta.dirname, "sources");
const file = (name: string) => readFileSync(path.join(dir, name));

async function read(name: string, keepSamples = true, buf = file(name)) {
  return readSource({ fileName: name, chunks: chunksOf(buf), totalBytes: buf.length, keepSamples });
}
async function newModel(name: string) {
  const [m] = await db.insert(modelsTable).values({ name, description: "" }).returning();
  return m!.id;
}
async function add(modelId: number, name: string) {
  return addSource(modelId, name, await read(name));
}
const tableNamed = (v: SourcesView, name: string) => {
  const t = v.tables.find((x) => x.name === name);
  assert.ok(t, `table ${name} is there (have ${v.tables.map((x) => x.name).join(", ")})`);
  return t;
};
const fieldNamed = (v: SourcesView, table: string, field: string) => {
  const f = tableNamed(v, table).fields.find((x) => x.name === field);
  assert.ok(f, `field ${table}.${field} is there`);
  return f;
};
const linkBetween = (v: SourcesView, child: string, field: string, parent: string) => {
  const c = tableNamed(v, child);
  const fid = c.fields.find((f) => f.name === field)!.id;
  return v.links.find((l) => l.childTableId === c.id && l.childFieldIds.includes(fid) && l.parentTableName === parent);
};

before(resetDb);
after(closeDb);

describe("adding sources", () => {
  test("a CSV, a workbook with two data sheets, a DDL script, nested JSON and XML show up together", async () => {
    const m = await newModel("five kinds");
    for (const f of ["customers.csv", "inventory.xlsx", "pg_dump.sql", "orders.json", "products.xml"]) await add(m, f);
    const v = await getSources(m);
    assert.deepEqual(
      v.files.map((f) => [f.fileName, f.kind, f.structure]),
      [
        ["customers.csv", "csv", "inferred"],
        ["inventory.xlsx", "excel", "inferred"],
        ["pg_dump.sql", "ddl", "stated"],
        ["orders.json", "json", "inferred"],
        ["products.xml", "xml", "inferred"],
      ],
    );
    for (const f of v.files) assert.equal(f.bytesRead, f.bytesTotal, `${f.fileName} was read whole`);
    assert.deepEqual(
      v.tables.map((t) => t.name),
      ["customers", "Products", "Stock", "customers", "orders", "orders", "order_lines", "Product", "Product_Tag"],
    );
    // workbook data sheets
    assert.equal(fieldNamed(v, "Products", "unit_price").logicalType, "Decimal(4,2)");
    assert.equal(fieldNamed(v, "Products", "launched_on").logicalType, "Date");
    assert.equal(fieldNamed(v, "Stock", "counted_at").logicalType, "Timestamp");
    assert.equal(fieldNamed(v, "Products", "sku").isKey, true);
    // the bad cell is reported with its place, and the rest of the sheet still came in
    const wb = v.files.find((f) => f.kind === "excel")!;
    assert.deepEqual(wb.problems, [{ place: "sheet Stock, cell C5", message: "The cell holds the error #N/A; it counts as empty" }]);
    assert.equal(tableNamed(v, "Stock").rowCount, 4);
    // nested JSON: orders and order lines, linked
    const orders = v.tables.find((t) => t.name === "orders" && t.structure === "inferred")!;
    const lines = tableNamed(v, "order_lines");
    assert.equal(lines.parentTableId, orders.id);
    assert.equal(lines.rowCount, 6);
    assert.deepEqual(orders.fields.map((f) => f.name), ["order_id", "customer_id", "ordered_at", "ship_to_city", "ship_to_postal_code"]);
    const nested = v.links.find((l) => l.childTableId === lines.id)!;
    assert.equal(nested.origin, "nested");
    assert.equal(nested.status, "confirmed");
    // XML: attributes, nested single elements flattened, repeating elements as a child record type
    const product = tableNamed(v, "Product");
    assert.deepEqual(product.fields.map((f) => f.name), ["sku", "active", "Name", "Price_currency", "Price", "Released", "Supplier_Code", "Supplier_Country"]);
    assert.equal(fieldNamed(v, "Product", "active").logicalType, "Boolean");
    assert.equal(tableNamed(v, "Product_Tag").parentTableId, product.id);
    // every field says how sure the app is, and why
    for (const t of v.tables) for (const f of t.fields) assert.ok(f.confidenceNote.length > 0 && f.confidence > 0);
  });

  test("stated structure: JSON Schema, XSD and a data dictionary", async () => {
    const js = await read("orders.schema.json");
    assert.equal(js.structure, "stated");
    assert.equal(js.format, "JSON Schema");
    assert.deepEqual(js.tables.map((t) => t.name), ["orders", "order_lines"]);
    assert.deepEqual(js.tables[1]!.fields.map((f) => [f.name, f.logicalType, f.nullable]), [
      ["sku", "String(20)", false],
      ["qty", "Integer", false],
      ["price", "Float", true],
    ]);
    const xsd = await read("catalog.xsd");
    assert.equal(xsd.structure, "stated");
    assert.deepEqual(xsd.tables[0]!.fields.map((f) => [f.name, f.logicalType, f.nullable, f.isKey]), [
      ["sku", "String(50)", false, true],
      ["Name", "Text", false, false],
      ["Price", "Decimal(10,2)", false, false],
      ["Released", "Date", true, false],
    ]);
    const dict = await read("dictionary.csv");
    assert.equal(dict.format, "data dictionary");
    assert.deepEqual(dict.tables[0]!.fields.map((f) => [f.name, f.sourceType, f.nullable, f.isKey]), [
      ["supplier_code", "varchar(10)", false, true],
      ["supplier_name", "varchar(100)", false, false],
      ["country", "char(2)", true, false],
    ]);
  });
});

describe("DDL dialects", () => {
  const cases: [string, string, Record<string, [string, string, boolean][]>, Record<string, { primary: string[]; unique: string[][] }>, number][] = [
    [
      "sqlserver_ssms.sql",
      "SQL Server",
      {
        "dbo.Customers": [
          ["CustomerID", "int identity", false],
          ["FullName", "nvarchar(100)", false],
          ["Email", "nvarchar(255)", true],
          ["CreditLimit", "decimal(12,2)", true],
          ["CreatedAt", "datetime2(7)", false],
        ],
        "dbo.Orders": [
          ["OrderID", "int identity", false],
          ["CustomerID", "int", false],
          ["OrderDate", "date", false],
          ["Notes", "nvarchar(max)", true],
          ["Amount", "money", true],
        ],
      },
      { "dbo.Customers": { primary: ["customerid"], unique: [["email"]] }, "dbo.Orders": { primary: ["orderid"], unique: [] } },
      1,
    ],
    [
      "mysqldump.sql",
      "MySQL",
      {
        customers: [
          ["id", "int unsigned identity", false],
          ["email", "varchar(255)", false],
          ["name", "varchar(100)", true],
          ["tier", "enum('gold','silver','bronze')", false],
          ["created_at", "timestamp", false],
        ],
        order_items: [
          ["order_id", "int unsigned", false],
          ["line_no", "smallint", false],
          ["customer_id", "int unsigned", false],
          ["price", "decimal(10,2) unsigned", false],
          ["note", "text", true],
        ],
      },
      { customers: { primary: ["id"], unique: [["email"]] }, order_items: { primary: ["order_id", "line_no"], unique: [] } },
      1,
    ],
    [
      "pg_dump.sql",
      "PostgreSQL",
      {
        "public.customers": [
          ["id", "integer", false],
          ["email", "character varying(255)", false],
          ["full_name", "text", true],
          ["created_at", "timestamp with time zone", false],
          ["updated_at", "timestamp without time zone", true],
        ],
        "public.orders": [
          ["id", "bigint", false],
          ["customer_id", "integer", false],
          ["amount", "numeric(12,2)", true],
          ["placed_on", "date", true],
        ],
      },
      { "public.customers": { primary: ["id"], unique: [["email"]] }, "public.orders": { primary: ["id"], unique: [] } },
      1,
    ],
    [
      "oracle.sql",
      "Oracle",
      {
        "HR.DEPARTMENTS": [
          ["DEPARTMENT_ID", "NUMBER(4,0)", false],
          ["DEPARTMENT_NAME", "VARCHAR2(30 BYTE)", false],
        ],
        "HR.EMPLOYEES": [
          ["EMPLOYEE_ID", "NUMBER(6,0)", false],
          ["FIRST_NAME", "VARCHAR2(20 BYTE)", true],
          ["EMAIL", "VARCHAR2(25 BYTE)", false],
          ["HIRE_DATE", "DATE", false],
          ["SALARY", "NUMBER(8,2)", true],
          ["DEPARTMENT_ID", "NUMBER(4,0)", true],
        ],
      },
      { "HR.DEPARTMENTS": { primary: ["department_id"], unique: [] }, "HR.EMPLOYEES": { primary: ["employee_id"], unique: [["email"]] } },
      1,
    ],
    [
      "snowflake.sql",
      "Snowflake",
      {
        "PUBLIC.CUSTOMERS": [
          ["ID", "NUMBER(38,0) identity", false],
          ["EMAIL", "VARCHAR(16777216)", false],
          ["PROFILE", "VARIANT", true],
          ["LOADED_AT", "TIMESTAMP_NTZ(9)", true],
        ],
        "PUBLIC.ORDERS": [
          ["ORDER_ID", "NUMBER(38,0)", false],
          ["CUSTOMER_ID", "NUMBER(38,0)", false],
          ["AMOUNT", "NUMBER(12,2)", true],
          ["ORDERED_AT", "TIMESTAMP_LTZ(9)", true],
        ],
      },
      { "PUBLIC.CUSTOMERS": { primary: ["id"], unique: [["email"]] }, "PUBLIC.ORDERS": { primary: ["order_id"], unique: [] } },
      1,
    ],
  ];
  for (const [name, dialect, expected, keys, fkCount] of cases) {
    test(`${dialect} (${name}): types without brackets, every key kept, no columns made up`, async () => {
      const r = await read(name);
      assert.equal(r.format, dialect);
      assert.equal(r.structure, "stated");
      assert.deepEqual(r.problems, []);
      const got = Object.fromEntries(r.tables.map((t) => [`${t.schemaName ? `${t.schemaName}.` : ""}${t.name}`, t.fields.map((f) => [f.name, f.sourceType, f.nullable])]));
      assert.deepEqual(got, expected);
      for (const t of r.tables) {
        for (const f of t.fields) {
          assert.doesNotMatch(f.sourceType, /[[\]"`]/, `${t.name}.${f.name} type has no brackets or quotes`);
          assert.equal(f.typeOrigin, "declared");
        }
        const k = keys[`${t.schemaName ? `${t.schemaName}.` : ""}${t.name}`]!;
        assert.deepEqual(t.keys.find((x) => x.kind === "primary")?.fields, k.primary);
        assert.deepEqual(t.keys.filter((x) => x.kind === "unique").map((x) => x.fields), k.unique);
      }
      assert.equal(r.links.length, fkCount);
      assert.equal(r.links[0]!.origin, "declared");
    });
  }
});

describe("CSV types", () => {
  test("a date reads as a date, 00123 stays text, a column with blanks can be empty", async () => {
    const r = await read("customers.csv");
    const f = (n: string) => r.tables[0]!.fields.find((x) => x.name === n)!;
    assert.equal(f("signup_date").logicalType, "Date");
    assert.equal(f("signup_date").samples[0], "2024-01-31");
    assert.match(f("postal_code").logicalType, /^String\(/);
    assert.ok(f("postal_code").samples.includes("00123"));
    assert.equal(f("postal_code").isKey, false, "a postal code is not a key just because it is unique");
    assert.equal(f("segment").nullable, true);
    assert.equal(f("credit_limit").nullable, true);
    assert.equal(f("credit_limit").logicalType, "Decimal(7,2)");
    assert.equal(f("email").nullable, false);
    assert.equal(f("id").isKey, true);
    assert.equal(f("id").stats!.empty, 0);
    assert.equal(f("segment").stats!.empty, 1);
  });

  test("lines that do not fit are reported with their place, the rest still comes in", async () => {
    const r = await read("broken.csv");
    assert.deepEqual(r.problems, [
      { place: "line 3", message: "Found 4 values where the header has 3; the extra values were left out" },
      { place: "line 5", message: "Found 1 values where the header has 3; the missing values count as empty" },
    ]);
    assert.equal(r.tables[0]!.rowCount, 5);
  });

  test("a JSON array with one bad item reports that item and reads the others", async () => {
    const text = '[\n{"id": 1, "name": "a"},\n{"id": 2, "name": },\n{"id": 3, "name": "c"}\n]';
    const r = await read("bad.json", true, Buffer.from(text));
    assert.equal(r.tables[0]!.rowCount, 2);
    assert.equal(r.problems.length, 1);
    assert.equal(r.problems[0]!.place, "line 3");
  });
});

describe("links", () => {
  test("suggested and declared links can be confirmed or rejected but never deleted", async () => {
    for (const origin of ["suggested", "declared"]) {
      const model = await newModel(origin);
      for (const name of origin === "suggested" ? ["customers.csv", "orders.csv"] : ["pg_dump.sql"]) await add(model, name);
      const link = (await getSources(model)).links.find(l => l.origin === origin)!;
      for (const status of ["rejected", "confirmed"] as const) {
        await setLinkStatus(link.id, status);
        await assert.rejects(deleteUserLink(link.id), /Only links you added/);
        assert.equal((await getSources(model)).links.find(l => l.id === link.id)?.status, status);
      }
    }
  });
  test("orders.customer_id gets a suggested link to customers.id, with the evidence", async () => {
    const m = await newModel("links");
    await add(m, "customers.csv");
    await add(m, "orders.csv");
    const v = await getSources(m);
    const l = linkBetween(v, "orders", "customer_id", "customers");
    assert.ok(l, "suggested link is there");
    assert.equal(l.origin, "suggested");
    assert.equal(l.status, "suggested");
    assert.deepEqual(l.parentFieldIds, [fieldNamed(v, "customers", "id").id]);
    assert.ok(l.score >= 0.9, `score ${l.score}`);
    assert.deepEqual(l.evidence, [
      "orders.customer_id is named after customers, whose key is id",
      "Both are Integer",
      "5 of 5 distinct values read in orders.customer_id appear in customers.id",
      "The tables come from different source files",
    ]);
  });

  test("suggestions can stay unconfirmed; later one is confirmed and another rejected, and the decisions stick", async () => {
    const m = await newModel("decide");
    for (const f of ["customers.csv", "inventory.xlsx", "orders.csv"]) await add(m, f);
    let v = await getSources(m);
    const toCustomers = linkBetween(v, "orders", "customer_id", "customers")!;
    const toProducts = linkBetween(v, "Stock", "sku", "Products")!;
    assert.equal(toCustomers.status, "suggested");
    assert.equal(toProducts.status, "suggested");
    // keep working: adding more sources leaves the open suggestions as they are
    await add(m, "products.xml");
    v = await getSources(m);
    assert.equal(linkBetween(v, "orders", "customer_id", "customers")!.id, toCustomers.id);
    assert.equal(linkBetween(v, "orders", "customer_id", "customers")!.status, "suggested");
    // decide later
    await setLinkStatus(toCustomers.id, "confirmed");
    await setLinkStatus(toProducts.id, "rejected");
    await add(m, "orders.json"); // suggestions are worked out again
    v = await getSources(m);
    const c = v.links.find((l) => l.id === toCustomers.id)!;
    const r = v.links.find((l) => l.id === toProducts.id)!;
    assert.deepEqual([c.status, c.decidedBy], ["confirmed", "user"]);
    assert.deepEqual([r.status, r.decidedBy], ["rejected", "user"]);
    // the rejected link is not suggested again
    const stockSku = fieldNamed(v, "Stock", "sku").id;
    assert.equal(v.links.filter((l) => l.childFieldIds.includes(stockSku)).length, 1);
  });
});

describe("large files", () => {
  test("a CSV of several hundred megabytes comes in without stalling", { timeout: 240_000 }, async () => {
    const p = path.join(os.tmpdir(), `big-${process.pid}.csv`);
    const out = createWriteStream(p);
    out.write("id,customer_id,sku,quantity,amount,ordered_on,note\n");
    const target = 320 * 1024 * 1024;
    let written = 0;
    let i = 0;
    while (written < target) {
      let chunk = "";
      for (let k = 0; k < 20000; k++, i++) {
        chunk += `${i},${i % 5000},BK-${String(i % 900).padStart(3, "0")},${(i % 7) + 1},${(i % 10000) / 100},2024-${String((i % 12) + 1).padStart(2, "0")}-15,"order note ${i}, with a comma"\n`;
      }
      written += Buffer.byteLength(chunk);
      if (!out.write(chunk)) await once(out, "drain");
    }
    out.end();
    await once(out, "finish");
    const size = statSync(p).size;
    try {
      const lag = monitorEventLoopDelay({ resolution: 10 });
      lag.enable();
      const started = Date.now();
      const r = await readSource({ fileName: "big.csv", chunks: createReadStream(p, { highWaterMark: 1024 * 1024 }), totalBytes: size, keepSamples: true });
      const took = Date.now() - started;
      lag.disable();
      const maxLagMs = lag.max / 1e6;
      assert.ok(size > 300 * 1024 * 1024, `file is ${size} bytes`);
      assert.equal(r.bytesTotal, size);
      assert.ok(r.bytesRead > 0 && r.bytesRead <= SCAN_BYTES, `read ${r.bytesRead} of ${size}`);
      assert.equal(r.rowsRead, 200_000);
      const t = r.tables[0]!;
      assert.deepEqual(t.fields.map((f) => f.logicalType), ["Integer", "Integer", "String(10)", "Integer", "Decimal(4,2)", "Date", "String(40)"]);
      assert.equal(t.fields[0]!.isKey, true);
      assert.ok(maxLagMs < 500, `longest event-loop stall was ${maxLagMs.toFixed(0)} ms (read took ${took} ms)`);
    } finally {
      unlinkSync(p);
    }
  });
});

describe("corrections, re-read and remove", () => {
  test("a fixed type survives re-reading a newer file that adds a column", async () => {
    const m = await newModel("reread");
    const fileId = await add(m, "orders.csv");
    let v = await getSources(m);
    const amount = fieldNamed(v, "orders", "total_amount");
    const orderIdBefore = fieldNamed(v, "orders", "order_id").id;
    assert.equal(amount.logicalType, "Decimal(5,2)");
    await correctField(amount.id, { logicalType: "Decimal(12,2)" });
    // the newer copy has a different file name; it is read under the source's name, as the route does
    const { diff } = await rereadSource(fileId, "orders_v2.csv", await read(rereadName("orders.csv", "orders_v2.csv"), true, file("orders_v2.csv")));
    assert.deepEqual(diff.changes, [{ kind: "added", table: "orders", field: "channel", detail: "New field, String(5)" }]);
    assert.deepEqual(diff.correctionsKept, ["orders.total_amount: logical type = Decimal(12,2)"]);
    assert.deepEqual(diff.correctionsLost, []);
    v = await getSources(m);
    assert.deepEqual(tableNamed(v, "orders").fields.map((f) => f.name), ["order_id", "customer_id", "order_date", "status", "total_amount", "channel"]);
    const after = fieldNamed(v, "orders", "total_amount");
    assert.equal(after.id, amount.id, "the field keeps its identity");
    assert.equal(after.logicalType, "Decimal(12,2)");
    assert.deepEqual(after.corrected, ["logicalType"]);
    assert.equal(fieldNamed(v, "orders", "order_id").id, orderIdBefore);
    assert.equal(tableNamed(v, "orders").rowCount, 8);
    assert.equal(v.files[0]!.version, 2);
  });

  test("removing a source that another links to shows what goes first, and undo brings it back", async () => {
    const m = await newModel("remove");
    const customers = await add(m, "customers.csv");
    await add(m, "orders.csv");
    let v = await getSources(m);
    const link = linkBetween(v, "orders", "customer_id", "customers")!;
    const preview = await removePreview(customers);
    assert.deepEqual(preview.tables.map((t) => [t.name, t.fieldCount]), [["customers", 7]]);
    assert.deepEqual(preview.links.map((l) => [l.id, l.childTableName, l.parentTableName, l.crossSource]), [[link.id, "orders", "customers", true]]);
    assert.deepEqual(preview.dependents, []);
    await removeSource(customers);
    v = await getSources(m);
    assert.deepEqual(v.files.map((f) => f.fileName), ["orders.csv"]);
    assert.deepEqual(v.tables.map((t) => t.name), ["orders"]);
    assert.deepEqual(v.links, []);
    await restoreSource(customers);
    v = await getSources(m);
    assert.deepEqual(v.files.map((f) => f.fileName), ["customers.csv", "orders.csv"]);
    const back = linkBetween(v, "orders", "customer_id", "customers")!;
    assert.equal(back.id, link.id);
    assert.equal(back.status, "suggested");
  });

  test("turning sample values off clears them, and none are kept for new files", async () => {
    const m = await newModel("samples");
    await add(m, "customers.csv");
    await setKeepSamples(m, false);
    const fileId = await addSource(m, "orders.csv", await read("orders.csv", false));
    void fileId;
    const v = await getSources(m);
    assert.equal(v.keepSampleValues, false);
    for (const t of v.tables)
      for (const f of t.fields) {
        assert.deepEqual(f.samples, [], `${t.name}.${f.name} has no samples`);
        assert.equal(f.stats?.min, undefined);
        assert.equal(f.stats?.max, undefined);
      }
    // the link still comes from the names, and says it could not compare values
    const l = linkBetween(v, "orders", "customer_id", "customers")!;
    assert.ok(l.evidence.includes("No sample values to compare, so this rests on the names alone"));
  });
});
