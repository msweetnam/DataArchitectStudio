import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEMAND_EXTENSIONS, readDemand } from "../src/lib/demand/read";
import {
  SOURCE_EXTENSIONS,
  chunksOf,
  readSource,
} from "../src/lib/sources/read";

const ui = (path: string) =>
  readFileSync(
    new URL(`../../data-architect/src/${path}`, import.meta.url),
    "utf8",
  );
for (const [name, module, extensions, files] of [
  [
    "ACCEPT",
    "components/sources/upload.ts",
    SOURCE_EXTENSIONS,
    [
      "pages/sources.tsx",
      "components/sources/section.tsx",
      "components/sources/dialogs.tsx",
    ],
  ],
  [
    "DEMAND_ACCEPT",
    "components/demand/hooks.tsx",
    DEMAND_EXTENSIONS,
    ["pages/demand.tsx", "components/demand/section.tsx"],
  ],
] as const) {
  test(`${name} matches the reader on every Add files, New model and Re-read input`, () => {
    const list = ui(module).match(
      new RegExp(`export const ${name}\\s*=\\s*["']([^"']+)`),
    )?.[1];
    assert.ok(list);
    assert.deepEqual(
      list.split(",").sort(),
      extensions.map((x) => "." + x).sort(),
    );
    for (const path of files) {
      const inputs = ui(path).match(/<input\b[^>]*type="file"[^>]*>/g) ?? [];
      assert.ok(inputs.length, path);
      for (const input of inputs)
        assert.ok(input.includes(`accept={${name}}`), path);
    }
    const create = ui("pages/model-new.tsx");
    assert.match(create, /<input\b[^>]*type="file"[^>]*accept=\{accept\}/);
    const kind = name === "ACCEPT" ? "sources" : "demand";
    const picker = create
      .match(/<FilePicker\b[^>]*>/g)
      ?.find((tag) => tag.includes(`testid="new-${kind}"`));
    assert.ok(picker?.includes(`accept={${name}}`));
  });
}
for (const ext of ["pgsql", "tsql"])
  test(`.${ext} is selectable and reads as SQL`, async () => {
    const name = `sales.${ext}`;
    assert.ok(ui("components/demand/hooks.tsx").includes("." + ext));
    const result = await readDemand(
      Buffer.from("SELECT SUM(amount) FROM orders"),
      name,
      { knownFields: [] },
    );
    assert.equal(result.kind, "sql");
    assert.equal(result.readBy, "parsed");
    assert.ok(result.items.length);
  });
test("legacy source workbooks explain how to convert", async () => {
  const result = await readSource({
    fileName: "legacy.xls",
    chunks: chunksOf(Buffer.from("legacy")),
    keepSamples: false,
    totalBytes: 6,
  });
  assert.match(result.problems[0]!.message, /save .*\.xlsx/);
});
