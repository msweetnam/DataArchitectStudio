import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { db, aiSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  TestAiSettingsResponse,
  UpdateAiSettingsResponse,
} from "@workspace/api-zod";
import app from "../src/app";
import { completeFull } from "../src/lib/ai";
import { closeDb } from "./fixtures";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return `http://127.0.0.1:${addr.port}`;
}

test("Bedrock routes Test connection and streaming through the saved endpoint or regional default", async (t) => {
  const received: string[] = [];
  const provider = createServer((req, res) => {
    received.push(req.url!);
    req.resume();
    if (req.url?.endsWith("/converse-stream")) {
      res.setHeader("Content-Type", "application/vnd.amazon.eventstream");
      res.end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        output: {
          message: { role: "assistant", content: [{ text: "ready" }] },
        },
        stopReason: "end_turn",
        usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        metrics: { latencyMs: 1 },
      }),
    );
  });
  const server = createServer(app);
  const local = await listen(provider);
  const api = (await listen(server)) + "/api/settings/ai";
  const model = "synthetic-bedrock";
  t.after(async () => {
    server.close();
    provider.close();
    await db.delete(aiSettingsTable).where(eq(aiSettingsTable.model, model));
    await closeDb();
  });
  const send = globalThis.fetch;
  const urls: string[] = [];
  // Observe SDK routing before transport. No requests can leave loopback.
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const dest = new URL(url);
    urls.push(dest.href);
    if (dest.origin === local) return send(dest, init);
    assert.equal(dest.origin, regional);
    return send(local + dest.pathname, init);
  });
  const regional = "https://bedrock-runtime.us-west-2.amazonaws.com";
  for (const baseUrl of ["   ", ` ${local}/private/ `, ""]) {
    const response = await send(api, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "bedrock",
        model,
        awsRegion: "us-west-2",
        awsAccessKeyId: "synthetic",
        awsSecretAccessKey: "synthetic",
        baseUrl,
      }),
    });
    const settings = UpdateAiSettingsResponse.parse(await response.json());
    assert.equal(settings.baseUrl, baseUrl.trim() || null);
    const ping = TestAiSettingsResponse.parse(
      await (await send(api + "/test", { method: "POST" })).json(),
    );
    assert.ok(ping.ok, ping.message);
    await completeFull({ system: "Test", prompt: "Synthetic request" });
    const root = baseUrl.trim() ? local + "/private" : regional;
    const expected = ["converse", "converse-stream"].map(
      (op) => `${root}/model/${model}/${op}`,
    );
    assert.deepEqual(urls.splice(0), expected);
    assert.deepEqual(
      received.splice(0),
      expected.map((url) => new URL(url).pathname),
    );
    t.diagnostic(
      `${baseUrl.trim() ? "Custom path" : "Regional default"}: ${ping.message} Both requests received locally.`,
    );
  }
});
