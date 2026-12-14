import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import type { EntityRow, AttributeRow, RelationshipRow, ConstraintRow } from "@workspace/db";
import { generate, sparkStatementsFor, fitName, type Graph, exportFileName, redshiftOptions, subsetGraph, toRedshiftType } from "../src/lib/generators";
import { graphIssues } from "../src/lib/lint";
import { parseDdl } from "../src/lib/importers/ddl";
import { SAMPLE_DDL } from "../src/lib/seed";
import { SEED_TARGETS, formatsForFamily } from "../src/lib/targetPacks";

/** In-memory graph builder: the generators and graphIssues only need rows, not a database. */
function builder() {
  let next = 1;
  const g: Required<Graph> = { entities: [], attributes: [], relationships: [], constraints: [] };
  type Col = { name: string; type: string; pk?: boolean; nullable?: boolean; unique?: boolean; definition?: string };
  const table = (name: string, cols: Col[], opts: { schema?: string; options?: Record<string, string>; definition?: string } = {}) => {
    const e = { id: next++, diagramId: 1, name, schemaName: opts.schema ?? null, definition: opts.definition ?? "", role: "entity", options: opts.options ?? {}, x: 0, y: 0 } as unknown as EntityRow;
    g.entities.push(e);
    const byName: Record<string, AttributeRow> = {};
    cols.forEach((c, i) => {
      const a = {
        id: next++, entityId: e.id, name: c.name, dataType: c.type, nullable: c.nullable ?? !c.pk, isPrimaryKey: !!c.pk, isForeignKey: false,
        isUnique: !!c.unique, defaultValue: null, definition: c.definition ?? "", ordinal: i + 1, allowedValues: [], checkExpression: null, domainId: null,
      } as unknown as AttributeRow;
      g.attributes.push(a);
      byName[c.name] = a;
    });
    return { e, c: byName };
  };
  const rel = (parent: ReturnType<typeof table>, child: ReturnType<typeof table>, pairs: [string, string][], parentOptional = false) => {
    g.relationships.push({
      id: next++, diagramId: 1, name: "", parentEntityId: parent.e.id, childEntityId: child.e.id, identifying: false, cardinality: "zero-or-more", parentOptional,
      columnPairs: pairs.map(([p, c]) => ({ parentAttributeId: parent.c[p]!.id, childAttributeId: child.c[c]!.id })),
    } as RelationshipRow);
  };
  const key = (t: ReturnType<typeof table>, name: string, kind: "ak" | "ie", cols: string[]) => {
    g.constraints.push({ id: next++, entityId: t.e.id, name, kind, attributeIds: cols.map((c) => t.c[c]!.id), expression: null, sourceConstraintId: null } as ConstraintRow);
  };
  return { g, table, rel, key };
}

const TRICKY = "Calendar day;\nFormat: pattern \\d{5}, a \"\"\" run, it's fine; C:\\temp\\new";

/** The star schema from the acceptance criteria: two date keys to dim_date, fact partitioned by order_date_key. */
function starSchema() {
  const b = builder();
  const date = b.table("dim_date", [
    { name: "date_key", type: "integer", pk: true },
    { name: "full_date", type: "date", nullable: false, definition: TRICKY },
  ], { definition: "One row per day; it's the calendar" });
  const cust = b.table("dim_customer", [
    { name: "customer_key", type: "bigint generated always as identity", pk: true },
    { name: "customer_id", type: "varchar(20)", nullable: false, definition: "Natural key;\nfrom CRM" },
  ]);
  const fact = b.table("fact_sales", [
    { name: "sales_key", type: "bigint", pk: true },
    { name: "order_date_key", type: "integer", pk: true },
    { name: "ship_date_key", type: "integer", nullable: true },
    { name: "customer_key", type: "bigint", nullable: false },
    { name: "net_amount", type: "numeric(19,4)", nullable: false, definition: "Net amount;\nexcludes tax \\ VAT" },
  ], { options: { partitionBy: "order_date_key" } });
  b.rel(date, fact, [["date_key", "order_date_key"]]);
  b.rel(date, fact, [["date_key", "ship_date_key"]], true);
  b.rel(cust, fact, [["customer_key", "customer_key"]]);
  // Same index name on two tables, as SQL Server imports keep it.
  b.key(cust, "ix_lookup", "ie", ["customer_id"]);
  b.key(fact, "ix_lookup", "ie", ["customer_key", "order_date_key"]);
  return { ...b, date, cust, fact };
}

describe("PostgreSQL DDL", () => {
  test("star schema runs on PostgreSQL and accepts an insert into the partitioned fact", async () => {
    const { g } = starSchema();
    const sql = generate("postgres-ddl", g, "Star").content;
    assert.match(sql, /fk_fact_sales_order_date_key/);
    assert.match(sql, /fk_fact_sales_ship_date_key/);
    assert.match(sql, /fk_fact_sales_dim_customer/);
    assert.match(sql, /PARTITION OF fact_sales DEFAULT;/);
    assert.match(sql, /CREATE INDEX ix_lookup ON/);
    assert.match(sql, /CREATE INDEX ix_lookup_fact_sales ON/);

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE SCHEMA ddl_acceptance; SET LOCAL search_path TO ddl_acceptance");
      await client.query(sql);
      await client.query("INSERT INTO dim_date VALUES (20260101, '2026-01-01'), (20260105, '2026-01-05')");
      const c = await client.query("INSERT INTO dim_customer (customer_id) VALUES ('C1') RETURNING customer_key");
      await client.query("INSERT INTO fact_sales VALUES (1, 20260101, 20260105, $1, 10.5), (2, 20260101, NULL, $1, 3)", [c.rows[0].customer_key]);
      const n = await client.query("SELECT count(*)::int AS n FROM fact_sales");
      assert.equal(n.rows[0].n, 2);
      const comment = await client.query("SELECT col_description('dim_date'::regclass, 2) AS d");
      assert.equal(comment.rows[0].d, TRICKY);
      await assert.rejects(client.query("INSERT INTO fact_sales VALUES (3, 19990101, NULL, $1, 1)", [c.rows[0].customer_key]), /foreign key/);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  });

  test("long names are cut with a hash and stay unique", () => {
    const b = builder();
    const long = "a_very_long_table_name_that_goes_on_and_on_and_on_beyond_the_limit";
    const p = b.table(long, [{ name: "id", type: "integer", pk: true }]);
    const c = b.table(`${long}_child`, [{ name: "id", type: "integer", pk: true }, { name: "parent_id_one", type: "integer" }, { name: "parent_id_two", type: "integer" }]);
    b.rel(p, c, [["id", "parent_id_one"]]);
    b.rel(p, c, [["id", "parent_id_two"]]);
    const sql = generate("postgres-ddl", b.g, "Long").content;
    const names = [...sql.matchAll(/CONSTRAINT (\S+)/g)].map((m) => m[1]!);
    assert.equal(new Set(names).size, names.length, `duplicate constraint names: ${names.join(", ")}`);
    for (const n of names) assert.ok(Buffer.byteLength(n) <= 63, `${n} is longer than 63 bytes`);
    assert.notEqual(fitName(`${long}_x1`, 63, "bytes"), fitName(`${long}_x2`, 63, "bytes"));
  });
});

describe("Fabric output", () => {
  test("Warehouse script names each foreign key uniquely", () => {
    const { g } = starSchema();
    const sql = generate("fabric-warehouse-tsql", g, "Star").content;
    const fks = [...sql.matchAll(/ADD CONSTRAINT \[([^\]]+)\] FOREIGN KEY/g)].map((m) => m[1]);
    assert.deepEqual(fks.sort(), ["fk_fact_sales_dim_customer", "fk_fact_sales_order_date_key", "fk_fact_sales_ship_date_key"]);
  });

  test("PySpark notebook parses without warnings and runs exactly the model's statements", (t) => {
    const { g } = starSchema();
    const nb = generate("fabric-lakehouse-pyspark", g, "Star").content;
    const dir = mkdtempSync(path.join(tmpdir(), "nb-"));
    const file = path.join(dir, "nb.py");
    writeFileSync(file, nb);
    const harness = [
      "import json, sys, warnings",
      "warnings.simplefilter('error')",
      "src = open(sys.argv[1], encoding='utf-8').read()",
      "code = compile(src, 'nb.py', 'exec')",
      "ran = []",
      "class R:\n    def show(self, **k): pass",
      "class S:\n    def sql(self, q):\n        ran.append(q)\n        return R()",
      "import io, contextlib",
      "with contextlib.redirect_stdout(io.StringIO()):\n    exec(code, {'spark': S()})",
      "print(json.dumps(ran))",
    ].join("\n");
    const r = spawnSync("python3", ["-c", harness, file], { encoding: "utf8" });
    if (r.error) return t.skip("python3 is not available");
    assert.equal(r.status, 0, r.stderr);
    const ran = JSON.parse(r.stdout) as string[];
    assert.deepEqual(ran.slice(0, -1), sparkStatementsFor(g));
    // Spark receives the comment with its backslashes and quote escaped once, for Spark SQL.
    const sparkLiteral = "'" + TRICKY.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
    assert.ok(ran.some((q) => q.includes(`COMMENT ${sparkLiteral}`)), "column comment not passed through exactly");
  });
});

/** The shipped sample (retail orders DDL) as an in-memory physical graph. */
function sampleModel() {
  const b = builder();
  const parsed = parseDdl(SAMPLE_DDL);
  const byName = new Map<string, ReturnType<typeof b.table>>();
  for (const t of parsed.tables) {
    byName.set(t.name.toLowerCase(), b.table(t.name, t.columns.map((c) => ({ name: c.name, type: c.dataType, pk: c.isPrimaryKey, nullable: c.nullable, unique: c.isUnique, definition: c.definition })), { definition: t.definition }));
  }
  for (const r of parsed.relationships) {
    const p = byName.get(r.parentTable.toLowerCase())!;
    const c = byName.get(r.childTable.toLowerCase())!;
    const parentCols = r.parentColumns.length ? r.parentColumns : Object.values(p.c).filter((a) => a.isPrimaryKey).map((a) => a.name);
    b.rel(p, c, parentCols.map((pc, i) => [pc, r.childColumns[i]!] as [string, string]));
  }
  return { ...b, parsed };
}

/** Redshift DDL turned into PostgreSQL (Redshift's dialect ancestor) to check it parses and the tables, keys and comments hold together. */
function redshiftToPg(sql: string) {
  return sql
    .replace(/\n(DISTSTYLE \w+|DISTKEY \([^)]*\)|(COMPOUND |INTERLEAVED )?SORTKEY (AUTO|\([^)]*\))|ENCODE AUTO)(?=[\n;])/g, "")
    .replace(/ IDENTITY\(\d+,\d+\)/g, " GENERATED BY DEFAULT AS IDENTITY")
    .replace(/ ENCODE [A-Z0-9]+/g, "")
    .replace(/\bSUPER\b/g, "jsonb")
    .replace(/\bVARBYTE\(\d+\)/g, "bytea");
}

describe("Amazon Redshift DDL", () => {
  test("Redshift is a seeded physical target with its own output format", () => {
    const rs = SEED_TARGETS.find((t) => t.id === "redshift");
    assert.ok(rs, "redshift target pack missing");
    assert.equal(rs.family, "redshift");
    assert.deepEqual(formatsForFamily("redshift").map((f) => f.id), ["redshift-ddl"]);
    const titles = rs.practices.map((p) => p.title);
    for (const t of ["Distribution style per table", "Sort keys for the common filters", "Column encoding", "Constraints are informational"]) assert.ok(titles.includes(t), `missing practice ${t}`);
    assert.ok(titles.includes("Implement the Kimball logical model as designed"));
    assert.ok(rs.typeMappings.some((m) => m.logicalType === "Text" && m.physicalType === "VARCHAR(65535)"));
  });

  test("sample model: every table, key and comment, and the script holds together", async () => {
    const { g, parsed } = sampleModel();
    const sql = generate("redshift-ddl", g, "Retail orders").content;
    for (const t of parsed.tables) assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${t.name.toLowerCase() === t.name ? t.name : `"${t.name}"`} \\(`));
    assert.equal((sql.match(/^DISTSTYLE AUTO$/gm) ?? []).length, parsed.tables.length);
    assert.equal((sql.match(/ADD CONSTRAINT \S+ FOREIGN KEY/g) ?? []).length, g.relationships.length);
    assert.match(sql, /"ListPrice" DOUBLE PRECISION NOT NULL/);
    assert.match(sql, /"OrderTotal" DECIMAL\(12,2\) NOT NULL/);
    assert.match(sql, /"CountryCode" CHAR\(2\) NOT NULL/);
    assert.match(sql, /COMMENT ON TABLE "OrderLine" IS 'One product on an order';/);
    assert.match(sql, /PRIMARY KEY \("OrderId", "LineNumber"\)/);
    assert.match(sql, /informational/);
    assert.doesNotMatch(sql, /CREATE INDEX|CHECK \(/);

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE SCHEMA rs_acceptance; SET LOCAL search_path TO rs_acceptance");
      await client.query(redshiftToPg(sql));
      const n = await client.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'rs_acceptance'");
      assert.equal(n.rows[0].n, parsed.tables.length);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  });

  test("star schema: distribution, sort keys, encoding, identity, informational keys", async () => {
    const { g, date, fact, cust } = starSchema();
    fact.e.options = { partitionBy: "order_date_key", distKey: "customer_key" };
    date.e.options = { distStyle: "all", sortKey: "date_key" };
    cust.e.options = { distStyle: "KEY", distKey: "customer_key", sortKey: "customer_id", sortStyle: "interleaved", encode: "customer_id=zstd, customer_key=az64" };
    const sql = generate("redshift-ddl", g, "Star").content;
    const table = (n: string) => sql.slice(sql.indexOf(`CREATE TABLE IF NOT EXISTS ${n} (`)).split(";")[0]!;
    const f = table("fact_sales");
    assert.match(f, /\)\nDISTSTYLE KEY\nDISTKEY \(customer_key\)\nCOMPOUND SORTKEY \(order_date_key\)\nENCODE AUTO$/);
    assert.match(f, /net_amount DECIMAL\(19,4\) NOT NULL/);
    assert.match(f, /CONSTRAINT pk_fact_sales PRIMARY KEY \(sales_key, order_date_key\)/);
    assert.match(sql, /-- fact_sales: sort key taken from partitionBy/);
    const d = table("dim_date");
    assert.match(d, /DISTSTYLE ALL\nCOMPOUND SORTKEY \(date_key\)\nENCODE AUTO$/);
    const c = table("dim_customer");
    assert.match(c, /customer_key BIGINT IDENTITY\(1,1\) NOT NULL ENCODE AZ64/);
    assert.match(c, /customer_id VARCHAR\(20\) NOT NULL ENCODE ZSTD/);
    assert.match(c, /DISTKEY \(customer_key\)\nINTERLEAVED SORTKEY \(customer_id\)$/);
    assert.doesNotMatch(c, /ENCODE AUTO/);
    const fks = [...sql.matchAll(/ADD CONSTRAINT (\S+) FOREIGN KEY/g)].map((m) => m[1]);
    assert.deepEqual(fks.sort(), ["fk_fact_sales_dim_customer", "fk_fact_sales_order_date_key", "fk_fact_sales_ship_date_key"]);
    assert.doesNotMatch(sql, /CREATE INDEX/);
    assert.match(sql, /-- Index ix_lookup on dim_customer \(customer_id\): Redshift has no indexes/);
    // comments keep their text exactly (standard SQL string: only the quote is doubled)
    assert.ok(sql.includes(`COMMENT ON COLUMN dim_date.full_date IS '${TRICKY.replace(/'/g, "''")}';`));

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE SCHEMA rs_star; SET LOCAL search_path TO rs_star");
      await client.query(redshiftToPg(sql));
      const comment = await client.query("SELECT col_description('dim_date'::regclass, 2) AS d");
      assert.equal(comment.rows[0].d, TRICKY);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  });

  test("options it cannot use fall back to the defaults and say why", () => {
    const cols = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const bad = redshiftOptions({ distStyle: "KEY", distKey: "nope", sortKey: "a, zz" }, cols);
    assert.equal(bad.distStyle, "AUTO");
    assert.equal(bad.distKey, null);
    assert.deepEqual(bad.sortKey, ["a"]);
    assert.ok(bad.notes.some((n) => /distKey nope/.test(n)));
    assert.ok(bad.notes.some((n) => /sortKey column zz/.test(n)));
    const inter = redshiftOptions({ sortKey: cols.join(","), sortStyle: "interleaved", distStyle: "even", distKey: "a" }, cols);
    assert.equal(inter.distStyle, "EVEN");
    assert.equal(inter.distKey, null);
    assert.equal((inter.sortKey as string[]).length, 8);
    assert.equal(redshiftOptions({ sortKey: "auto" }, cols).sortKey, "AUTO");
    assert.equal(redshiftOptions({ encode: "a=nonsense" }, cols).encodeAuto, true);
  });

  test("types from other platforms become Redshift types", () => {
    const cases: [string, string][] = [
      ["text", "VARCHAR(65535)"], ["uuid", "CHAR(36)"], ["jsonb", "SUPER"], ["timestamptz", "TIMESTAMPTZ"], ["datetime2(7)", "TIMESTAMP"],
      ["nvarchar(max)", "VARCHAR(65535)"], ["bytea", "VARBYTE(65535)"], ["serial", "INTEGER IDENTITY(1,1)"], ["bigint generated by default as identity", "BIGINT IDENTITY(1,1)"],
      ["integer[]", "SUPER"], ["varchar(50)[]", "SUPER"], ["timestamp(6) with time zone", "TIMESTAMPTZ"], ["time(3) with time zone", "TIMETZ"],
      ["numeric(50,2)", "DECIMAL(38,2)"], ["money", "DECIMAL(19,4)"], ["tinyint", "SMALLINT"], ["bit", "BOOLEAN"], ["STRING", "VARCHAR(65535)"], ["VARCHAR(30)", "VARCHAR(30)"],
    ];
    for (const [from, to] of cases) assert.equal(toRedshiftType(from), to, from);
  });
});

describe("lint rules", () => {
  const rules = (g: Graph, family: string | null, outputFormat: string | null = null) =>
    graphIssues(g, { physical: !!family, family, outputFormat }).map((i) => `${i.severity}:${i.ruleId}`);

  test("the valid star schema has no critical findings", () => {
    const { g } = starSchema();
    assert.deepEqual(rules(g, "postgres").filter((r) => r.startsWith("critical")), []);
  });

  test("partitioned keys and partition column", () => {
    const { g, fact } = starSchema();
    fact.c["order_date_key"]!.isPrimaryKey = false;
    fact.c["customer_key"]!.isUnique = true;
    assert.ok(rules(g, "postgres").includes("critical:pg-partition-pk"));
    assert.ok(rules(g, "postgres").includes("critical:pg-partition-unique"));
    fact.e.options = { partitionBy: "sale_month" };
    assert.ok(rules(g, "postgres").includes("critical:pg-partition-column-missing"));
  });

  test("duplicate table, FK to a non-key, nullability, names, length, datetime2", () => {
    const b = builder();
    const p = b.table("Order", [{ name: "id", type: "integer", pk: true }, { name: "code", type: "varchar(10)" }]);
    b.table("Order", [{ name: "id", type: "integer", pk: true }]);
    const c = b.table("line", [
      { name: "id", type: "integer", pk: true },
      { name: "order_code", type: "varchar(10)", nullable: true },
      { name: "x".repeat(70), type: "datetime2(7)" },
    ]);
    b.rel(p, c, [["code", "order_code"]]);
    const pgRules = rules(b.g, "postgres");
    for (const r of ["critical:duplicate-table", "critical:fk-target-not-key", "warning:fk-nullability", "warning:pg-naming", "warning:pg-reserved", "warning:identifier-too-long"])
      assert.ok(pgRules.includes(r), `missing ${r} in ${pgRules.join(", ")}`);
    const whRules = rules(b.g, "fabric", "fabric-warehouse-tsql");
    assert.ok(whRules.includes("warning:fk-target-not-key"));
    assert.ok(whRules.includes("critical:fabric-wh-datetime2-precision"));
  });

  test("Redshift: foreign types, reserved names, options, indexes and checks", () => {
    const { g, fact, cust } = starSchema();
    fact.e.options = { distStyle: "KEY", distKey: "missing_col" };
    cust.c["customer_id"]!.dataType = "text";
    cust.c["customer_id"]!.checkExpression = "length(customer_id) > 0";
    const r = rules(g, "redshift", "redshift-ddl");
    for (const x of ["warning:redshift-type", "warning:redshift-options", "info:redshift-no-indexes", "warning:redshift-no-check"]) assert.ok(r.includes(x), `missing ${x} in ${r.join(", ")}`);
    assert.deepEqual(r.filter((x) => x.startsWith("critical")), []);
    const b = builder();
    b.table("Orders", [{ name: "Timestamp", type: "timestamp" }]);
    const r2 = rules(b.g, "redshift", "redshift-ddl");
    for (const x of ["warning:redshift-reserved", "warning:redshift-naming", "info:no-primary-key"]) assert.ok(r2.includes(x), `missing ${x} in ${r2.join(", ")}`);
    // table names are checked too, not only columns
    const t = builder();
    const tn = t.table("user", [{ name: "user_key", type: "BIGINT", pk: true }]);
    t.table("CustomerOrders", [{ name: "order_key", type: "BIGINT", pk: true }]);
    const tr = graphIssues(t.g, { physical: true, family: "redshift", outputFormat: "redshift-ddl" });
    assert.ok(tr.some((i) => i.ruleId === "redshift-reserved" && i.entityId === tn.e.id && i.attributeId === null));
    assert.ok(tr.some((i) => i.ruleId === "redshift-naming" && /CustomerOrders/.test(i.message)));
    // IDENTITY surrogate keys referenced by plain BIGINT foreign keys are the same type
    const s = builder();
    const dim = s.table("dim_customer", [{ name: "customer_key", type: "BIGINT IDENTITY(1,1)", pk: true }]);
    const fct = s.table("fact_sales", [{ name: "sales_key", type: "BIGINT", pk: true }, { name: "customer_key", type: "BIGINT", nullable: false }]);
    s.rel(dim, fct, [["customer_key", "customer_key"]]);
    assert.ok(!rules(s.g, "redshift", "redshift-ddl").includes("warning:fk-type-mismatch"));
  });

  test("open critical findings are listed at the top of the script", () => {
    const { g } = starSchema();
    const sql = generate("postgres-ddl", g, "Star", { criticalFindings: ["fact_sales: primary key misses order_date_key"] }).content;
    assert.match(sql.split("CREATE")[0]!, /WARNING: this model has 1 open critical finding[\s\S]*primary key misses order_date_key/);
    const nb = generate("fabric-lakehouse-pyspark", g, "Star", { criticalFindings: ["x"] }).content;
    assert.match(nb, /^# WARNING/m);
  });
});

describe("export of a table subset", () => {
  test("only the chosen tables, and only the relationships between them", () => {
    const s = starSchema();
    const sub = subsetGraph(s.g, new Set([s.date.e.id, s.fact.e.id]));
    assert.deepEqual(sub.entities.map((e) => e.name).sort(), ["dim_date", "fact_sales"]);
    assert.ok(sub.attributes.every((a) => a.entityId === s.date.e.id || a.entityId === s.fact.e.id));
    assert.equal(sub.relationships.length, 2);
    const ddl = generate("postgres-ddl", sub, "subset").content;
    assert.match(ddl, /CREATE TABLE fact_sales/);
    assert.doesNotMatch(ddl, /dim_customer/);
    const logical = generate("generic-ddl", sub, "subset").content;
    assert.match(logical, /ANSI SQL/);
    assert.doesNotMatch(logical, /dim_customer/);
  });

  test("file names join model, diagram, subset and format without repeats", () => {
    assert.equal(exportFileName(["Sales", "Sales Postgres", "Gold", "postgres-ddl"], "sql"), "sales-sales-postgres-gold-postgres-ddl.sql");
    assert.equal(exportFileName(["Sales", "Sales", null, "fabric-lakehouse-pyspark"], "py"), "sales-fabric-lakehouse-pyspark.py");
    assert.equal(exportFileName(["!!", ""], "sql"), "model.sql");
  });
});
