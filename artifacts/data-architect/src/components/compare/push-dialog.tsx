import { useEffect, useState } from "react";
import { Loader2, Wand2, AlertTriangle, BookOpen } from "lucide-react";
import { useStartComparePushPlan, useApplyComparePush, useGetArchitectJob, getGetArchitectJobQueryKey, useStopArchitectJob } from "@workspace/api-client-react";
import type { PushPreview, SyncResult } from "@workspace/api-client-react";
import { JobRunning, CoverageSummary } from "@/components/jobs/job-progress";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Btn } from "@/components/shell";
import { Markdown } from "@/lib/text";
import { apiError } from "@/components/wb/ctx";

/**
 * Push = the target architect plans how the selected logical differences land in the physical model.
 * The plan is previewed here; the user can drop individual operations before applying.
 */
export function PushDialog({
  diagramId,
  keys,
  targetName,
  open,
  onOpenChange,
  onApplied,
}: {
  diagramId: number;
  keys: string[];
  targetName: string | null;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onApplied: (r: SyncResult) => void;
}) {
  // the plan is worked out as a job in steps on the server (finished steps are reused if the dialog is opened again)
  const startPlan = useStartComparePushPlan();
  const stopJob = useStopArchitectJob();
  const apply = useApplyComparePush();
  const [jobId, setJobId] = useState<number | null>(null);
  const [plan, setPlan] = useState<PushPreview | null>(null);
  const [skip, setSkip] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const jobQ = useGetArchitectJob(jobId ?? 0, {
    query: { enabled: !!jobId && open, queryKey: getGetArchitectJobQueryKey(jobId ?? 0), refetchInterval: (q) => (q.state.data?.status === "running" ? 1500 : false) },
  });
  const job = jobQ.data ?? null;

  useEffect(() => {
    if (!open) return;
    setPlan(null);
    setJobId(null);
    setSkip(new Set());
    setError(null);
    startPlan.mutate(
      { diagramId, data: { keys } },
      { onSuccess: (j) => setJobId(j.id), onError: (e) => setError(apiError(e, "The architect could not plan this push.")) },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!job || job.status === "running") return;
    if (job.plan) setPlan(job.plan);
    else if (job.status === "failed") setError(job.message ?? "The architect could not plan this push.");
  }, [job]);
  // a plan stopped part way covers only some of the selected differences; only those are marked as pushed
  const planKeys = plan?.keys ?? keys;

  const go = () => {
    if (!plan) return;
    apply.mutate(
      {
        diagramId,
        data: {
          keys: planKeys,
          reply: plan.reply,
          operations: plan.operations.filter((_, i) => !skip.has(i)),
          decisions: plan.decisions,
          findings: plan.findings,
        },
      },
      {
        onSuccess: (r) => {
          onOpenChange(false);
          onApplied(r);
        },
        onError: (e) => setError(apiError(e, "The push could not be applied.")),
      },
    );
  };

  const kept = plan ? plan.operations.length - skip.size : 0;
  return (
    <Dialog open={open} onOpenChange={(o) => !apply.isPending && onOpenChange(o)}>
      <DialogContent className="max-w-2xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="font-cond flex items-center gap-2">
            <Wand2 className="w-4 h-4 text-primary" />
            Push {keys.length} logical change{keys.length === 1 ? "" : "s"} to {targetName ?? "the physical model"}
          </DialogTitle>
        </DialogHeader>
        <div className="flex-1 min-h-0 overflow-y-auto space-y-4 pr-1" data-testid="push-preview">
          {(startPlan.isPending || job?.status === "running" || (jobId && !job)) && (
            <div className="py-6 px-2" data-testid="status-push-planning">
              <div className="flex items-center gap-2 text-[12.5px] text-muted-foreground mb-2">
                <Loader2 className="w-4 h-4 animate-spin" /> The architect is planning the change…
              </div>
              {job?.status === "running" && <JobRunning job={job} onStop={() => stopJob.mutate({ jobId: job.id })} busy={stopJob.isPending} />}
            </div>
          )}
          {job && job.status !== "running" && job.coverage && (job.coverage.left.length > 0 || job.status === "stopped") && (
            <div className="border rounded-sm p-2.5 space-y-1" data-testid="push-coverage">
              {job.message && <div className="text-[12px]">{job.message}</div>}
              <CoverageSummary coverage={job.coverage} />
            </div>
          )}
          {error && (
            <div className="flex items-start gap-2 text-[12.5px] text-destructive border border-destructive/30 bg-destructive/5 p-2.5 rounded-sm" data-testid="text-push-error">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              {error}
            </div>
          )}
          {plan && (
            <>
              {plan.reply && <Markdown text={plan.reply} className="text-[12.5px]" />}
              <section>
                <div className="eyebrow mb-1.5">Operations · {kept} of {plan.operations.length}</div>
                {plan.operations.length === 0 ? (
                  <p className="text-[12px] text-muted-foreground">The architect proposes no change to the physical model.</p>
                ) : (
                  <ul className="border divide-y rounded-sm">
                    {plan.operations.map((o, i) => (
                      <li key={i} className="flex items-center gap-2.5 px-2.5 py-1.5 text-[12px]">
                        <Checkbox
                          checked={!skip.has(i)}
                          onCheckedChange={(c) =>
                            setSkip((s) => {
                              const n = new Set(s);
                              if (c) n.delete(i);
                              else n.add(i);
                              return n;
                            })
                          }
                          data-testid={`checkbox-op-${i}`}
                        />
                        <span className={`font-mono text-[11.5px] ${skip.has(i) ? "line-through text-muted-foreground" : ""}`}>{o.summary}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {plan.decisions.length > 0 && (
                <section>
                  <div className="eyebrow mb-1.5">Decisions the architect will record</div>
                  <ul className="space-y-1.5">
                    {plan.decisions.map((d, i) => (
                      <li key={i} className="text-[12px]">
                        <span className="font-mono text-[11px] text-muted-foreground">{d.object}</span> — <span className="font-medium">{d.title}</span>
                        <div className="text-muted-foreground">{d.rationale}</div>
                        {d.practice && (
                          <div className="flex items-center gap-1 text-[10.5px] text-[hsl(var(--teal))]">
                            <BookOpen className="w-3 h-3" />
                            {d.practice}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {plan.findings.length > 0 && (
                <section>
                  <div className="eyebrow mb-1.5">Open questions</div>
                  <ul className="space-y-1.5">
                    {plan.findings.map((f, i) => (
                      <li key={i} className="text-[12px] border-l-2 border-[hsl(var(--amber))] pl-2">
                        <span className="font-mono text-[11px] text-muted-foreground">{f.object}</span> {f.message}
                        {f.suggestion && <div className="text-muted-foreground">{f.suggestion}</div>}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>
        <DialogFooter>
          <Btn variant="outline" onClick={() => onOpenChange(false)} disabled={apply.isPending}>
            Cancel
          </Btn>
          <Btn variant="primary" onClick={go} disabled={!plan || !planKeys.length || apply.isPending || (kept === 0 && plan.operations.length > 0)} data-testid="button-apply-push">
            {apply.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {plan && plan.operations.length === 0 ? "Mark as in sync" : `Apply ${kept} operation${kept === 1 ? "" : "s"}`}
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
