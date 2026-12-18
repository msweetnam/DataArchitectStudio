import assert from "node:assert/strict";
import test from "node:test";
import type { DesignView, Entity } from "@workspace/api-client-react";
import { processesFor } from "./processes";

const matrix = {
  busMatrix: {
    rows: ["Sales", " sales ", "Returns"].map((process, i) => ({ process, factEntityId: i + 1, dimensionEntityIds: [4] })),
  },
  coverage: [
    { status: "served", itemId: 10, servedBy: [{ entityId: 1 }, { entityId: 4 }] },
    { status: "served", itemId: 11, servedBy: [{ entityId: 2 }] },
  ],
} as DesignView;
const tables = ["fact", "fact", "fact", "dimension", "bridge", "dimension", "reference"].map(
  (role, i) => ({ id: i + 1, name: `table${i}`, role, options: {} }) as Entity,
);
const rels = [
  [4, 1],
  [4, 3],
  [4, 5],
  [6, 5],
  [7, 6],
  [6, 7],
].map(([parentEntityId, childEntityId]) => ({ parentEntityId: parentEntityId!, childEntityId: childEntityId! }));

test("groups facts, counts unique demand, follows bridges and cyclic outriggers but stops at other facts", () => {
  const [sales, returns] = processesFor(matrix, tables, false, rels);
  assert.deepEqual(sales!.factIds, [1, 2]);
  assert.deepEqual(sales!.members, new Set([1, 2, 4, 5, 6, 7]));
  assert.equal(sales!.demand, 2);
  assert.equal(sales!.dimensions, 2);
  assert.equal(returns!.demand, 1);
  assert.equal(new Set([...sales!.members, ...returns!.members]).size, 7);
});

test("scope excludes missing facts and prevents traversing an absent bridge", () => {
  const groups = processesFor(
    matrix,
    tables.filter((e) => ![1, 3, 5].includes(e.id)),
    false,
    rels,
  );
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.members, new Set([2, 4]));
});

test("physical lineage maps renamed tables but excludes bronze and silver copies", () => {
  const copies = ["bronze", "silver", "gold"].flatMap((layer, i) =>
    tables.map((e) => ({ ...e, id: e.id + 10 * (i + 1), sourceEntityId: e.id, options: { layer } })),
  );
  const groups = processesFor(matrix, copies, true);
  assert.deepEqual(groups[0]!.members, new Set([31, 32, 34]));
  assert.equal(groups[0]!.demand, 2);
  assert.deepEqual(processesFor(matrix, copies.slice(0, 14), true), []);
  assert.deepEqual(processesFor(undefined, copies, true), []);
});
