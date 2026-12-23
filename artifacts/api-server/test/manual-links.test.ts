import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, modelsTable, findingsTable } from "@workspace/db";
import { resetDb, closeDb } from "./fixtures";
import {
  createUserLink,
  deleteUserLink,
  setLinkStatus,
  addSource,
  getSources,
  removeSource,
} from "../src/lib/sources/store";
import { readSource, chunksOf } from "../src/lib/sources/read";
import { applyDesign, proposeForChanges } from "../src/lib/design/run";
import { getDesign } from "../src/lib/design/store";
import { dataBlock, loadDesignInputs, Resolver } from "../src/lib/design/data";
import { afterSourcesChanged } from "../src/lib/design/hooks";
before(resetDb);
after(closeDb);
async function fixture() {
  const [model] = await db
    .insert(modelsTable)
    .values({ name: "Synthetic orders", description: "" })
    .returning();
  const id = model!.id;
  const sql = Buffer.from(
    "CREATE TABLE orders (buyer_ref INT, market INT); CREATE TABLE accounts (account_no INT, region INT);",
  );
  const file = await addSource(
    id,
    "sample.sql",
    await readSource({
      fileName: "sample.sql",
      chunks: chunksOf(sql),
      totalBytes: sql.length,
      keepSamples: false,
    }),
  );
  const view = await getSources(id);
  assert.equal(view.links.length, 0);
  const [a, b] = view.tables.map((t) => t.fields.map((f) => f.id));
  return { id, file, view, left: a!, right: b! };
}
for (const count of [1, 2])
  test(`${count} field pair(s): confirmed, used by Update logical model, flagged on deletion`, async () => {
    const { id, view, left, right } = await fixture();
    const a = left.slice(0, count),
      b = right.slice(0, count);
    const design = await applyDesign(
      id,
      {
        tables: [
          {
            name: "order_accounts",
            role: "dimension",
            lineage: { from: view.tables.map((t) => "T" + t.id) },
            columns: [
              { name: "buyer", type: "Integer", from: ["F" + a[0]] },
              { name: "account", type: "Integer", from: ["F" + b[0]] },
            ],
          },
        ],
      },
      { replace: true },
    );
    assert.deepEqual(design.errors, []);
    const link = await createUserLink(id, a, b);
    const added = (await getSources(id)).links[0]!;
    assert.deepEqual(
      [added.origin, added.status, added.decidedBy],
      ["user", "confirmed", "user"],
    );
    await assert.rejects(createUserLink(id, a, b), /already linked/);
    await assert.rejects(setLinkStatus(link, "rejected"), /delete/);
    const inp = await loadDesignInputs(id);
    assert.match(dataBlock(inp), new RegExp(`L${link} .*confirmed`));
    const resolver = new Resolver(inp);
    assert.equal(resolver.linkFor(b, a, null), link);
    if (count === 2)
      assert.equal(resolver.linkFor([...b].reverse(), a, null), null);
    const update = () =>
      proposeForChanges(id, { ai: false, manualLinks: true });
    assert.equal((await update()).updates, 1);
    assert.equal((await update()).updates, 0);
    const table = (await getDesign(id)).tables[0]!;
    const join = table.joins[0]!;
    assert.deepEqual(
      [join.leftFieldIds, join.rightFieldIds, join.linkId, join.problem],
      [a, b, link, null],
    );
    await afterSourcesChanged(await deleteUserLink(link));
    assert.deepEqual((await getSources(id)).links, []);
    assert.match(
      (await getDesign(id)).tables[0]!.joins[0]!.problem ?? "",
      /deleted/,
    );
    const findings = await db
      .select()
      .from(findingsTable)
      .where(eq(findingsTable.entityId, table.entityId));
    assert.ok(
      findings.some(
        (f) =>
          f.source === "lineage" &&
          f.status === "open" &&
          f.message.includes("deleted"),
      ),
    );
  });
test("disallow missing, mixed, repeated, same-table, foreign and removed fields", async () => {
  const { id, file, left, right } = await fixture();
  const other = await fixture();
  for (const [a, b] of [
    [[], []],
    [left, []],
    [left, left],
    [[left[0]!, right[0]!], right],
    [[left[0]!, left[0]!], right],
    [left, other.right],
    [left, [0, -1]],
  ] as const)
    await assert.rejects(createUserLink(id, [...a], [...b]));
  await removeSource(file);
  await assert.rejects(createUserLink(id, left, right));
});
