/**
 * Server test runner: points the tests at a separate `<db>_test` database (created on first run), brings its
 * schema up to date with drizzle-kit, then runs every `*.test.ts` file with node:test.
 * The development database is never touched.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");

const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!base) {
  console.error("DATABASE_URL must be set to run the server tests.");
  process.exit(1);
}
const url = new URL(base);
if (!process.env.TEST_DATABASE_URL) url.pathname = `/${url.pathname.replace(/^\//, "")}_test`;
const testDb = url.pathname.replace(/^\//, "");
if (!/_test$/.test(testDb)) {
  console.error(`Refusing to run tests against "${testDb}": the test database name must end in _test.`);
  process.exit(1);
}

// create the test database if needed
const admin = new URL(base);
const client = new pg.Client({ connectionString: admin.toString() });
await client.connect();
const { rowCount } = await client.query("select 1 from pg_database where datname = $1", [testDb]);
if (!rowCount) await client.query(`create database "${testDb.replace(/"/g, '""')}"`);
await client.end();

const env = { ...process.env, DATABASE_URL: url.toString() };
const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, env, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

run("pnpm", ["--filter", "@workspace/db", "run", "push-force"], root);

// `node test/run.mjs large compare` runs only the test files whose names contain one of the words
const only = process.argv.slice(2);
const files = readdirSync(here)
  .filter((f) => f.endsWith(".test.ts"))
  .filter((f) => !only.length || only.some((w) => f.includes(w)))
  .map((f) => path.join(here, f));
run(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1", ...files], path.resolve(here, ".."));
