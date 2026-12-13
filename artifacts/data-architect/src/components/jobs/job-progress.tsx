/**
 * Progress of the architect's stepped jobs (conversion, push, update, design): the estimate given when the job
 * started, the current step, steps left, a Stop button that keeps what is finished, Continue for a stopped job, and
 * what the job covered (counts, plus what was left out and why). Everything is read from the server, so closing the
 * page loses nothing.
 */
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Square, Play } from "lucide-react";
import {
  useListDiagramJobs,
  getListDiagramJobsQueryKey,
  useListModelJobs,
  getListModelJobsQueryKey,
  useStopArchitectJob,
  useResumeArchitectJob,
} from "@workspace/api-client-react";
import type { ArchitectJob, JobCoverage, ArchitectJobKind } from "@workspace/api-client-react";

const KIND: Record<ArchitectJobKind, string> = {
  conversion: "Conversion to physical",
  push: "Push plan",
  update: "Update from the logical model",
  design: "Design from the sources",
  revision: "Revision",
  proposal: "Update from new sources and demand",
};

export function minutes(seconds: number | null | undefined) {
  if (seconds == null) return null;
  if (seconds < 60) return "under a minute";
  const m = Math.round(seconds / 60);
  return m < 90 ? `about ${m} min` : `about ${Math.round(m / 6) / 10} h`;
}

/**
 * The latest jobs of a diagram or model, polled while one runs (or while `busy`: the page knows a job is starting).
 * Calls onEnded when a running job finishes.
 */
export function useJobs(where: { diagramId?: number; modelId?: number; busy?: boolean }, onEnded?: (job: ArchitectJob) => void) {
  const dq = useListDiagramJobs(where.diagramId ?? 0, {
    query: {
      enabled: !!where.diagramId,
      queryKey: getListDiagramJobsQueryKey(where.diagramId ?? 0),
      refetchInterval: (q) => (where.busy || q.state.data?.some((j) => j.status === "running") ? 2000 : false),
    },
  });
  const mq = useListModelJobs(where.modelId ?? 0, {
    query: {
      enabled: !where.diagramId && !!where.modelId,
      queryKey: getListModelJobsQueryKey(where.modelId ?? 0),
      refetchInterval: (q) => (where.busy || q.state.data?.some((j) => j.status === "running") ? 2000 : false),
    },
  });
  const jobs = (where.diagramId ? dq.data : mq.data) ?? [];
  const seen = useRef(new Map<number, string>());
  useEffect(() => {
    for (const j of jobs) {
      const before = seen.current.get(j.id);
      if (before === "running" && j.status !== "running") onEnded?.(j);
      seen.current.set(j.id, j.status);
    }
  }, [jobs, onEnded]);
  return { jobs, refetch: where.diagramId ? dq.refetch : mq.refetch };
}

export function useJobActions(where: { diagramId?: number; modelId?: number }) {
  const qc = useQueryClient();
  const stop = useStopArchitectJob();
  const resume = useResumeArchitectJob();
  const refresh = () => {
    if (where.diagramId) qc.invalidateQueries({ queryKey: getListDiagramJobsQueryKey(where.diagramId) });
    if (where.modelId) qc.invalidateQueries({ queryKey: getListModelJobsQueryKey(where.modelId) });
  };
  return {
    stop: (id: number, after?: () => void) => stop.mutate({ jobId: id }, { onSuccess: () => (refresh(), after?.()) }),
    resume: (id: number, after?: () => void) => resume.mutate({ jobId: id }, { onSuccess: () => (refresh(), after?.()) }),
    busy: stop.isPending || resume.isPending,
    resumeError: resume.error ? String((resume.error as { data?: { error?: string } }).data?.error ?? resume.error.message) : null,
  };
}

/** One running job: estimate, current step, steps left, time left and Stop. */
export function JobRunning({ job, onStop, busy, compact }: { job: ArchitectJob; onStop?: () => void; busy?: boolean; compact?: boolean }) {
  const pct = job.stepsTotal ? Math.round((job.stepsDone / job.stepsTotal) * 100) : 0;
  const left = job.stepsTotal - job.stepsDone;
  return (
    <div className="text-[12px]" data-testid={`job-running-${job.id}`}>
      {!compact && (
        <div className="text-muted-foreground" data-testid="job-estimate">
          {job.stepsTotal} step{job.stepsTotal === 1 ? "" : "s"}, {minutes(job.estimate.seconds)} when it started
        </div>
      )}
      <div className="mt-1 flex items-center gap-2">
        <div className="flex-1 h-[3px] bg-border rounded-full overflow-hidden">
          <div className="h-full bg-primary transition-all" style={{ width: `${Math.max(3, pct)}%` }} />
        </div>
        <span className="font-mono-num text-[11px] text-muted-foreground" data-testid="job-steps-left">
          {job.stepsDone}/{job.stepsTotal} · {left} left{job.secondsLeft != null && left ? ` · ${minutes(job.secondsLeft)}` : ""}
        </span>
      </div>
      {job.currentStep && (
        <div className="mt-1 text-foreground/80 truncate" title={job.currentStep} data-testid="job-current-step">
          {job.currentStep}
        </div>
      )}
      {onStop && (
        <button
          className="mt-2 h-6 px-2 rounded-sm border text-[11.5px] inline-flex items-center gap-1 hover:border-destructive hover:text-destructive disabled:opacity-50"
          onClick={onStop}
          disabled={busy}
          title="Stop now. Finished steps are kept; you can continue later."
          data-testid="button-job-stop"
        >
          <Square size={10} /> Stop and keep what is done
        </button>
      )}
    </div>
  );
}

/** What a finished job covered: counts, and what was left out with the reason. */
export function CoverageSummary({ coverage, initiallyOpen }: { coverage: JobCoverage; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(!!initiallyOpen);
  const counts = Object.entries(coverage.counts ?? {}).filter(([, v]) => v);
  return (
    <div className="text-[12px]" data-testid="job-coverage">
      <div>
        <span className="font-medium font-mono-num">
          {coverage.covered} of {coverage.total}
        </span>{" "}
        {coverage.unit} covered
        {counts.length > 0 && <span className="text-muted-foreground"> · {counts.map(([k, v]) => `${v} ${k}`).join(" · ")}</span>}
      </div>
      {coverage.left.length > 0 && (
        <div className="mt-1">
          <button className="inline-flex items-center gap-1 text-[hsl(var(--amber))] hover:underline" onClick={() => setOpen((o) => !o)} data-testid="button-coverage-left">
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {coverage.left.length} left out
          </button>
          {open && (
            <ul className="mt-1 max-h-48 overflow-auto border rounded-sm divide-y" data-testid="list-coverage-left">
              {coverage.left.slice(0, 500).map((g, i) => (
                <li key={i} className="px-2 py-1">
                  <span className="font-mono text-[11.5px]">{g.name}</span> <span className="text-muted-foreground">— {g.reason}</span>
                </li>
              ))}
              {coverage.left.length > 500 && <li className="px-2 py-1 text-muted-foreground">and {coverage.left.length - 500} more</li>}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The latest job of the given kinds on a diagram or model: running (progress and Stop), or ended (message, coverage,
 * and Continue when it was stopped or failed part way).
 */
export function JobPanel({
  where,
  kinds,
  onEnded,
  className,
  hideDone,
}: {
  where: { diagramId?: number; modelId?: number; busy?: boolean };
  kinds: ArchitectJobKind[];
  onEnded?: (job: ArchitectJob) => void;
  className?: string;
  hideDone?: boolean;
}) {
  const { jobs } = useJobs(where, onEnded);
  const act = useJobActions(where);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const job = jobs.find((j) => kinds.includes(j.kind));
  if (!job || job.id === dismissed) return null;
  if (job.status !== "running" && hideDone && job.status === "done" && !job.coverage?.left.length) return null;
  const resumable = (job.status === "stopped" || job.status === "failed") && job.stepsDone < job.stepsTotal;
  return (
    <div className={`border rounded-sm bg-card px-3 py-2 ${className ?? ""}`} data-testid={`job-panel-${job.kind}`}>
      <div className="flex items-center gap-2">
        <span className="eyebrow">{KIND[job.kind]}</span>
        <span className={`text-[11px] ${job.status === "failed" ? "text-destructive" : job.status === "running" ? "text-[hsl(var(--amber))]" : "text-muted-foreground"}`} data-testid="job-status">
          {job.status === "running" ? "running" : job.status === "done" ? "finished" : job.status}
        </span>
        {job.status !== "running" && (
          <button className="ml-auto text-[11px] text-muted-foreground hover:text-foreground" onClick={() => setDismissed(job.id)} data-testid="button-job-dismiss">
            Hide
          </button>
        )}
      </div>
      {job.status === "running" ? (
        <JobRunning job={job} onStop={() => act.stop(job.id)} busy={act.busy} />
      ) : (
        <div className="mt-1 space-y-1">
          {job.message && <div className={`text-[12px] ${job.status === "failed" ? "text-destructive" : ""}`}>{job.message}</div>}
          {job.coverage && <CoverageSummary coverage={job.coverage} />}
          {resumable && (
            <button
              className="h-6 px-2 rounded-sm border text-[11.5px] inline-flex items-center gap-1 hover:border-primary hover:text-primary disabled:opacity-50"
              onClick={() => act.resume(job.id)}
              disabled={act.busy}
              data-testid="button-job-continue"
            >
              <Play size={10} /> Continue the remaining {job.stepsTotal - job.stepsDone} step{job.stepsTotal - job.stepsDone === 1 ? "" : "s"}
            </button>
          )}
          {act.resumeError && <div className="text-destructive text-[11.5px]">{act.resumeError}</div>}
        </div>
      )}
    </div>
  );
}
