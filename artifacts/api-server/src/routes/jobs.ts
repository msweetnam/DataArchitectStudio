import { Router, type IRouter } from "express";
import {
  GetArchitectJobResponse,
  StopArchitectJobResponse,
  ResumeArchitectJobResponse,
  ListDiagramJobsResponse,
  ListModelJobsResponse,
} from "@workspace/api-zod";
import { getJob, stopJob, resumeJob, serializeJob, latestJobs } from "../lib/jobs/engine";
import { fail, intParam } from "./util";

const router: IRouter = Router();

router.get("/jobs/:jobId", async (req, res): Promise<void> => {
  const id = intParam(req, "jobId");
  const job = id ? await getJob(id) : null;
  if (!job) return fail(res, 404, "Job not found");
  res.json(GetArchitectJobResponse.parse(await serializeJob(job)));
});

router.post("/jobs/:jobId/stop", async (req, res): Promise<void> => {
  const id = intParam(req, "jobId");
  const job = id ? await stopJob(id, { wait: false }) : null;
  if (!job) return fail(res, 404, "Job not found");
  res.json(StopArchitectJobResponse.parse(await serializeJob(job)));
});

router.post("/jobs/:jobId/resume", async (req, res): Promise<void> => {
  const id = intParam(req, "jobId");
  if (!id || !(await getJob(id))) return fail(res, 404, "Job not found");
  try {
    const job = (await resumeJob(id))!;
    res.json(ResumeArchitectJobResponse.parse(await serializeJob(job)));
  } catch (err) {
    fail(res, 400, err instanceof Error ? err.message : String(err));
  }
});

router.get("/diagrams/:diagramId/jobs", async (req, res): Promise<void> => {
  const id = intParam(req, "diagramId");
  if (!id) return fail(res, 404, "Diagram not found");
  const rows = await latestJobs({ diagramId: id });
  res.json(ListDiagramJobsResponse.parse(await Promise.all(rows.map(serializeJob))));
});

router.get("/models/:modelId/jobs", async (req, res): Promise<void> => {
  const id = intParam(req, "modelId");
  if (!id) return fail(res, 404, "Model not found");
  const rows = await latestJobs({ modelId: id });
  res.json(ListModelJobsResponse.parse(await Promise.all(rows.map(serializeJob))));
});

export default router;
