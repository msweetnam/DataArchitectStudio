import { test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  db,
  aiSettingsTable,
  modelsTable,
  designAssumptionsTable,
  sourceFieldsTable,
} from "@workspace/db";
import { encryptSecret } from "../src/lib/crypto";
import { DEFAULT_SETTINGS } from "../src/lib/ai";
import { chunksOf, readSource } from "../src/lib/sources/read";
import {
  addSource,
  getSources,
  setKeepSamples,
} from "../src/lib/sources/store";
import { readDemandWithAi } from "../src/lib/demand/ai-read";
import { knownFieldNames } from "../src/lib/demand/store";
import { ensureDesign } from "../src/lib/design/run";
import {
  startDesignJob,
  startRevisionJob,
  startProposalJob,
} from "../src/lib/design/jobs";
import { waitForJob } from "../src/lib/jobs/engine";
import "../src/lib/jobs/handlers";
import { resetDb, closeDb } from "./fixtures";

// Exercise the SDK's serialized requests rather than inspecting a prompt builder.
function stream(reply: unknown) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: DEFAULT_SETTINGS.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: JSON.stringify(reply) },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 10 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events
      .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

test(
  "source samples never enter demand, design, lookup, revision or update provider requests",
  { timeout: 60000 },
  async (t) => {
    await resetDb();
    const host = "https://stand-in.invalid/v1";
    await db
      .insert(aiSettingsTable)
      .values({
        id: 1,
        provider: "anthropic",
        model: DEFAULT_SETTINGS.model,
        baseUrl: host,
        apiKeyEnc: encryptSecret("synthetic"),
      });
    t.after(async () => {
      await db.delete(aiSettingsTable).where(eq(aiSettingsTable.baseUrl, host));
      await closeDb();
    });
    const requests: string[] = [];
    const markers: string[] = [];
    let reply: unknown;
    let lookup = false;
    t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init: RequestInit) => {
        assert.ok(String(url).startsWith(host));
        requests.push(String(init.body));
        if (lookup) {
          lookup = false;
          return stream({ lookup: { search: "customers" } });
        }
        return stream(reply);
      },
    );
    for (const keep of [true, false]) {
      const [m] = await db
        .insert(modelsTable)
        .values({ name: "Synthetic privacy", keepSampleValues: keep })
        .returning();
      const id = m!.id;
      const marker = `sample_${crypto.randomUUID()}`;
      markers.push(marker);
      const add = async (fileName: string, text: string) => {
        const buf = Buffer.from(text);
        await addSource(
          id,
          fileName,
          await readSource({
            fileName,
            chunks: chunksOf(buf),
            totalBytes: buf.length,
            keepSamples: keep,
          }),
        );
      };
      await add(
        "customers.csv",
        `id,customer_label\n${marker}a,${marker}b\n${marker}c,${marker}d\n${marker}e,${marker}f\n`,
      );
      await add(
        "orders.csv",
        `order_id,customer_id\n${marker}g,${marker}a\n${marker}h,${marker}c\n${marker}i,${marker}e\n`,
      );
      const view = await getSources(id);
      const customer = view.tables[0]!;
      const field = customer.fields[1]!;
      for (const f of view.tables.flatMap((t) => t.fields))
        assert.equal(
          f.samples.some((v) => v.includes(marker)),
          keep,
        );
      assert.equal(
        view.links.some((l) =>
          l.evidence.some((e) => e.includes("distinct values read")),
        ),
        keep,
      );
      const { diagram } = await ensureDesign(id);
      const check = async (name: string, run: () => Promise<unknown>) => {
        const start = requests.length;
        await run();
        const sent = requests.slice(start);
        assert.ok(sent.length, `${name} reached provider`);
        assert.ok(
          sent.some((body) => body.includes("customer_label")),
          `${name} included source structure`,
        );
        for (const body of sent)
          for (const token of markers)
            assert.ok(!body.includes(token), `${name} leaked source values`);
        t.diagnostic(
          `Retention ${keep ? "on" : "off"}: ${name}, ${sent.length} requests, no sample markers`,
        );
      };
      const finish = async (job: { id: number }) => {
        const result = await waitForJob(job.id);
        assert.equal(result.status, "done", result.message ?? "");
      };
      reply = { summary: "Orders", items: [] };
      await check("demand", async () =>
        readDemandWithAi(
          Buffer.from(`Show orders ${crypto.randomUUID()}`),
          "report.md",
          await knownFieldNames(id),
        ),
      );
      lookup = true;
      reply = {
        summary: "Customer design",
        tables: [
          {
            name: "dim_customer",
            role: "dimension",
            lineage: { from: [`T${customer.id}`] },
            columns: [
              {
                name: "customer_label",
                type: "String(50)",
                from: [`F${field.id}`],
              },
            ],
          },
        ],
        assumptions: [
          {
            kind: "interpretation",
            title: "Use labels",
            reason: "Display",
            tables: ["dim_customer"],
          },
        ],
      };
      await check("design and lookup", async () =>
        finish(await startDesignJob(id, diagram.id, crypto.randomUUID())),
      );
      assert.ok(requests.at(-1)?.includes("LOOKUP RESULT"));
      const [a] = await db
        .select()
        .from(designAssumptionsTable)
        .where(eq(designAssumptionsTable.modelId, id));
      reply = { reply: "No changes", operations: [] };
      await check("revision", async () =>
        finish(await startRevisionJob(id, diagram.id, a!.id, null)),
      );
      reply = { proposals: [] };
      await check("update", async () =>
        finish(
          await startProposalJob(
            id,
            diagram.id,
            [view.tables[1]!.fields[0]!.id],
            [],
          ),
        ),
      );
      await setKeepSamples(id, false);
      assert.ok(!JSON.stringify(await getSources(id)).includes(marker));
      const stored = await db.select().from(sourceFieldsTable);
      for (const f of stored) {
        assert.deepEqual(f.samples, []);
        assert.deepEqual(f.valueHashes, []);
        assert.equal(f.stats?.min, undefined);
        assert.equal(f.stats?.max, undefined);
      }
    }
  },
);
