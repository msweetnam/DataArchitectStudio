import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import type { EntityRow, AttributeRow, RelationshipRow, ConstraintRow } from "@workspace/db";
import { generate, sparkStatementsFor, fitName, type Graph } from "../src/lib/generators";
import { graphIssues } from "../src/lib/lint";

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

  test("open critical findings are listed at the top of the script", () => {
    const { g } = starSchema();
    const sql = generate("postgres-ddl", g, "Star", { criticalFindings: ["fact_sales: primary key misses order_date_key"] }).content;
    assert.match(sql.split("CREATE")[0]!, /WARNING: this model has 1 open critical finding[\s\S]*primary key misses order_date_key/);
    const nb = generate("fabric-lakehouse-pyspark", g, "Star", { criticalFindings: ["x"] }).content;
    assert.match(nb, /^# WARNING/m);
  });
});
