import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the empty Workspace explains every starting option and links to New model", () => {
  const page = (file: string) => readFileSync(new URL(`../../data-architect/src/${file}.tsx`, import.meta.url), "utf8");
  const empty = page("pages/home").split("models.data?.length === 0 && (")[1]?.split("models.data?.map")[0];
  assert.ok(empty);
  for (const option of ["source files", "demand files", "both", "blank"]) assert.ok(empty.toLowerCase().includes(option), option);
  const link = empty.match(/<Link\b[^>]*data-testid="link-empty-new-model"[^>]*>/)?.[0];
  assert.ok(link?.includes('href="/models/new"'));
  assert.match(page("App"), /<Route path="\/models\/new" component=\{ModelNew\}/);
});
