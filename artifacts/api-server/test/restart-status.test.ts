import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  GetModelResponse,
  GetDiagramResponse,
  ListDiagramJobsResponse,
} from "@workspace/api-zod";
import app from "../src/app";
import "../src/lib/jobs/handlers";
import { seed } from "../src/lib/seed";
import { backfillConstraintLineage } from "../src/lib/compare";
import { setAiStub, setRequestSizeOverride } from "../src/lib/ai";
import { startConversion } from "../src/lib/conversion";
import { startUpdateFromLogical } from "../src/lib/pushJob";
import { ensureDesign } from "../src/lib/design/run";
import { loadDiagramGraph, updateAttribute } from "../src/lib/modelStore";
import {
  forgetActiveJobs,
  jobSteps,
  waitForJob,
  runningJob,
  resumeRunningJobs,
  stopJob,
  resumeJob,
} from "../src/lib/jobs/engine";
import { aiLimiter } from "../src/lib/jobs/pace";
import { closeDb, resetDb } from "./fixtures";
import {
  generateLargeModel,
  seedLargeLogical,
  ensureTarget,
  physicalRow,
  conversionReply,
  section,
} from "./large-model";

before(resetDb);
after(async () => {
  setAiStub(null);
  setRequestSizeOverride(null);
  await closeDb();
});
import { db, diagramsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
for (const interrupted of [false, true])
  for (const kind of ["conversion", "update"] as const)
    test(
      `startup: ${kind} ${interrupted ? "keeps stopped steps available for Continue" : "stays busy until completion"}`,
      { timeout: 60000 },
      async (t) => {
        const target = await ensureTarget();
        const { modelId, logicalId } = await seedLargeLogical(
          generateLargeModel(36, 8),
        );
        await ensureDesign(modelId);
        const d = await physicalRow(
          modelId,
          logicalId,
          kind === "conversion" ? "Warehouse build" : "Warehouse update",
        );
        const convert = () =>
          startConversion({
            physicalDiagramId: d.id,
            logicalDiagramId: logicalId,
            target,
          });
        setRequestSizeOverride({ output: 1800 });
        if (kind === "update") {
          setAiStub((req) => ({ text: conversionReply(req.prompt) }));
          assert.equal(
            (await waitForJob((await convert())!.id)).status,
            "done",
          );
          const g = await loadDiagramGraph(logicalId);
          for (const e of g.entities.slice(0, 20)) {
            const a = g.attributes.find(
              (x) => x.entityId === e.id && x.name.endsWith("_03"),
            )!;
            await updateAttribute(a.id, { name: `${a.name}_upd` }, "user");
          }
        }
        let release!: () => void, blocked!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const paused = new Promise<void>((r) => {
          blocked = r;
        });
        let calls = 0;
        setAiStub(async (req) => {
          if (++calls > 1) {
            blocked();
            await gate;
          }
          if (kind === "conversion")
            return { text: conversionReply(req.prompt) };
          const operations = section(
            req.prompt,
            "SELECTED DIFFERENCES TO PUSH IN THIS STEP:",
            "\n\n",
          )
            .split("\n")
            .filter((l) => l.startsWith("- ["))
            .map((l) => {
              const [, table, column] = l.match(/physical (\S+)\.(\S+):/)!;
              return {
                op: "update_column",
                table,
                column,
                set: { name: `${column}_upd` },
              };
            });
          return {
            text: JSON.stringify({ reply: "Rename columns", operations }),
          };
        });
        if (kind === "conversion") await convert();
        else assert.ok((await startUpdateFromLogical(d.id)).started);
        await paused;
        const job = await runningJob(kind, { diagramId: d.id });
        assert.ok(job);
        const restart = forgetActiveJobs();
        release();
        await restart;
        const steps = await jobSteps(job.id);
        assert.ok(steps.length > 2);
        assert.equal(steps[0]!.status, "done");
        // Other work occupies the shared provider slots when this job resumes.
        if (interrupted) {
          // Simulate termination between recording the stop and clearing the diagram's busy flag.
          assert.equal((await stopJob(job.id))?.status, "stopped");
          await db
            .update(diagramsTable)
            .set({ status: kind === "conversion" ? "converting" : "updating" })
            .where(eq(diagramsTable.id, d.id));
        }
        const slots = aiLimiter.limit;
        for (let i = 0; i < slots; i++) await aiLimiter.acquire();
        let unlocked = false;
        function unlock() {
          if (!unlocked)
            for (let i = 0; i < slots; i++) aiLimiter.release("other");
          unlocked = true;
        }
        t.after(async () => {
          unlock();
          await forgetActiveJobs();
        });
        await seed();
        await backfillConstraintLineage();
        assert.equal(await resumeRunningJobs(), interrupted ? 0 : 1);
        const server = app.listen(0, "127.0.0.1");
        t.after(() => {
          server.close();
        });
        await once(server, "listening");
        const addr = server.address();
        assert.ok(addr && typeof addr !== "string");
        const get = async (path: string) => {
          const r = await fetch(`http://127.0.0.1:${addr.port}/api/${path}`);
          assert.ok(r.ok);
          return r.json();
        };
        const model = GetModelResponse.parse(await get(`models/${modelId}`));
        const row = model.diagrams.find((x) => x.id === d.id)!;
        const diagram = GetDiagramResponse.parse(
          await get(`diagrams/${d.id}`),
        ).diagram;
        const [summary] = ListDiagramJobsResponse.parse(
          await get(`diagrams/${d.id}/jobs`),
        );

        t.diagnostic(
          `${kind} job=${summary?.status}, model=${row.status}, diagram=${diagram.status}, message=${diagram.statusMessage}`,
        );
        assert.equal(summary?.status, interrupted ? "stopped" : "running");
        assert.equal(summary.stepsDone, 1);
        if (interrupted) {
          assert.ok(summary.stepsDone < summary.stepsTotal);
          assert.ok(row.entityCount > 0);
          await resumeJob(job.id);
        }
        unlock();
        const result = await waitForJob(job.id);
        assert.equal(result.status, "done", result.message ?? "");
        assert.equal((await jobSteps(job.id))[0]!.attempts, 1);
        const final = GetDiagramResponse.parse(await get(`diagrams/${d.id}`));
        assert.equal(final.diagram.status, "ready");
        assert.equal(final.entities.length, 36);
        assert.equal(
          new Set(final.entities.map((e) => e.sourceEntityId)).size,
          36,
        );
        if (kind === "update") {
          assert.equal(result.coverage?.counts?.["could not apply"], 0);
          assert.equal(
            final.entities
              .flatMap((e) => e.attributes)
              .filter((a) => a.name.endsWith("_upd")).length,
            20,
          );
        }
        t.diagnostic(
          `${kind}: completed ${steps.length} steps, first ran once`,
        );
        for (const view of [row, diagram]) {
          assert.equal(
            view.status,
            interrupted
              ? "ready"
              : kind === "conversion"
                ? "converting"
                : "updating",
          );
          assert.doesNotMatch(
            view.statusMessage ?? "",
            /delete|generate .*again|interrupted/i,
          );
        }
      },
    );
