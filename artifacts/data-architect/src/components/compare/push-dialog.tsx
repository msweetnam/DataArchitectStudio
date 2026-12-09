import { useEffect, useState } from "react";
import { Loader2, Wand2, AlertTriangle, BookOpen } from "lucide-react";
import { usePreviewComparePush, useApplyComparePush } from "@workspace/api-client-react";
import type { PushPreview, SyncResult } from "@workspace/api-client-react";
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
  const preview = usePreviewComparePush();
  const apply = useApplyComparePush();
  const [plan, setPlan] = useState<PushPreview | null>(null);
  const [skip, setSkip] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setPlan(null);
    setSkip(new Set());
    setError(null);
    preview.mutate(
      { diagramId, data: { keys } },
      { onSuccess: (p) => setPlan(p), onError: (e) => setError(apiError(e, "The architect could not plan this push.")) },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const go = () => {
    if (!plan) return;
    apply.mutate(
      {
        diagramId,
        data: {
          keys,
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
          {preview.isPending && (
            <div className="flex items-center gap-2 text-[12.5px] text-muted-foreground py-8 justify-center" data-testid="status-push-planning">
              <Loader2 className="w-4 h-4 animate-spin" /> The architect is planning the change…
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
          <Btn variant="primary" onClick={go} disabled={!plan || apply.isPending || (kept === 0 && plan.operations.length > 0)} data-testid="button-apply-push">
            {apply.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {plan && plan.operations.length === 0 ? "Mark as in sync" : `Apply ${kept} operation${kept === 1 ? "" : "s"}`}
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
