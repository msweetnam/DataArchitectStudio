import { GetModelResponse, GetDiagramResponse, ListDiagramJobsResponse } from "@workspace/api-zod";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import app from "../src/app";
import "../src/lib/jobs/handlers";
import { setAiStub, setRequestSizeOverride } from "../src/lib/ai";
import { startConversion } from "../src/lib/conversion";
import { forgetActiveJobs, jobSteps, waitForJob } from "../src/lib/jobs/engine";
import { closeDb, resetDb } from "./fixtures";
import {
  generateLargeModel,
  seedLargeLogical,
  ensureTarget,
  physicalRow,
  conversionReply,
} from "./large-model";

test(
  "model and diagram Stop endpoint keeps finished tables and Continue runs only remaining steps",
  { timeout: 60000 },
  async (t) => {
    const server = app.listen(0, "127.0.0.1");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.after(async () => {
      release();
      server.close();
      await forgetActiveJobs();
      setAiStub(null);
      setRequestSizeOverride(null);
      await closeDb();
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const api = async (path: string, method = "GET") => {
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api${path}`,
        { method },
      );
      assert.equal(response.status, 200, path);
      return response.json();
    };
    await resetDb();
    const target = await ensureTarget();
    const { modelId, logicalId } = await seedLargeLogical(
      generateLargeModel(60, 8),
    );
    const d = await physicalRow(modelId, logicalId);
    setRequestSizeOverride({ output: 2000 });
    let started!: () => void;
    const second = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    setAiStub(async (req) => {
      if (++calls > 1) {
        started();
        await held;
      }
      return { text: conversionReply(req.prompt) };
    });
    const job = await startConversion({
      physicalDiagramId: d.id,
      logicalDiagramId: logicalId,
      target,
    });
    assert.ok(job && job.estimate.steps > 1);
    await second;
    await api(`/diagrams/${d.id}/cancel`, "POST");
    release();
    const stopped = await waitForJob(job.id);
    assert.equal(stopped.status, "stopped");
    const [summary] = ListDiagramJobsResponse.parse(await api(`/diagrams/${d.id}/jobs`));
    assert.ok(summary);
    assert.equal(summary.status, "stopped");
    assert.equal(summary.stepsDone, 1);
    assert.ok(summary.stepsTotal > summary.stepsDone);
    const partial = GetDiagramResponse.parse(await api(`/diagrams/${d.id}`));
    const kept = partial.entities.length;
    assert.ok(kept > 0 && kept < 60);
    assert.equal(kept, summary.coverage?.covered);
    const model = GetModelResponse.parse(await api(`/models/${modelId}`));
    assert.equal(
      model.diagrams.find(row => row.id === d.id)?.entityCount,
      kept,
    );
    const [first] = await jobSteps(job.id);
    await api(`/jobs/${job.id}/resume`, "POST");
    assert.equal((await waitForJob(job.id)).status, "done");
    assert.equal((await jobSteps(job.id))[0]!.attempts, first!.attempts);
    const final = GetDiagramResponse.parse(await api(`/diagrams/${d.id}`));
    assert.equal(final.entities.length, 60);
    assert.equal(
      new Set(
        final.entities.map(e => e.sourceEntityId),
      ).size,
      60,
    );
    t.diagnostic(
      `${kept} table(s) kept; ${summary.stepsTotal - 1} steps continued; 60 distinct tables finished.`,
    );
  },
);
