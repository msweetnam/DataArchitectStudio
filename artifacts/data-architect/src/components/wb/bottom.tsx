import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Copy, Download, Undo2, Check, X, RotateCcw, Loader2, Wand2 } from "lucide-react";
import {
  useListDiagramFindings,
  getListDiagramFindingsQueryKey,
  useUpdateFinding,
  useListDiagramChanges,
  getListDiagramChangesQueryKey,
  useGenerateDiagramOutput,
  getGenerateDiagramOutputQueryKey,
  getGetDiagramQueryKey,
} from "@workspace/api-client-react";
import type { Finding } from "@workspace/api-client-react";
import { Highlight, ago } from "@/lib/text";
import { ActorTag } from "@/pages/home";
import { useWb, apiError } from "./ctx";
import { useToast } from "@/hooks/use-toast";
import type { Entity } from "@workspace/api-client-react";
import { Transformations } from "./transforms";
import { useManualActions } from "@/components/sources/manual";

const SEVC: Record<string, string> = { critical: "bg-destructive", warning: "bg-[hsl(var(--amber))]", info: "bg-[hsl(var(--teal))]" };
const SEV_LABEL: Record<string, string> = {
  critical: "Critical: will fail or lose data on the target",
  warning: "Warning: likely a design problem worth fixing",
  info: "Info: a suggestion or note, safe to leave",
};

function Findings({ findings, loading }: { findings: Finding[]; loading: boolean }) {
  const { diagramId, modelId, select, askArchitect, architectBusy } = useWb();
  const manual = useManualActions(modelId);
  const [resolving, setResolving] = useState<number | null>(null);
  const qc = useQueryClient();
  const upd = useUpdateFinding();
  const { toast } = useToast();
  const [show, setShow] = useState<"open" | "all">("open");
  const list = findings.filter((f) => show === "all" || f.status === "open");
  const set = (findingId: number, status: "open" | "resolved" | "dismissed") =>
    upd.mutate({ findingId, data: { status } }, { onSuccess: () => { qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(diagramId) }); qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) }); },
      onError: (e) => toast({ title: "Could not update the finding", description: apiError(e), variant: "destructive" }) });
  // Resolve hands the finding to the architect, which changes the model. Lint findings clear themselves once the
  // model no longer has the problem; architect findings are marked resolved when the architect applied a change.
  const resolve = async (f: Finding) => {
    const ask = askArchitect.current;
    if (!ask) return;
    setResolving(f.id);
    const content = [
      `Resolve this finding${f.ruleId ? ` (${f.ruleId})` : ""}: ${f.message}`,
      f.suggestion ? `Suggested fix: ${f.suggestion}` : null,
      "Make the change now. If you need information from me first, ask for it and change nothing.",
    ].filter(Boolean).join("\n");
    try {
      const actions = await ask(content, f.entityId ? [f.entityId] : []);
      if (actions.length && f.source === "architect") set(f.id, "resolved");
      else if (!actions.length) toast({ title: "The architect needs more from you", description: "It made no change. See its reply in the chat." });
    } catch (e) {
      toast({ title: "The architect could not resolve this", description: apiError(e, "Check AI settings and try again."), variant: "destructive" });
    } finally {
      setResolving(null);
      qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(diagramId) });
    }
  };
  return (
    <div className="h-full flex flex-col">
      <div className="flex gap-1 px-2 py-1 border-b">
        {(["open", "all"] as const).map((s) => <button key={s} onClick={() => setShow(s)} className={`font-mono text-[10px] uppercase px-1.5 rounded-[2px] ${show === s ? "bg-foreground text-background" : "text-muted-foreground"}`}>{s}</button>)}
        <span className="ml-auto flex items-center gap-2.5 text-[10.5px] text-muted-foreground" data-testid="legend-severity">
          {(["critical", "warning", "info"] as const).map((k) => (
            <span key={k} title={SEV_LABEL[k]} className="flex items-center gap-1 cursor-help"><span className={`w-1.5 h-1.5 rounded-full ${SEVC[k]}`} />{k}</span>
          ))}
        </span>
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin">
        {loading && <div className="h-8 m-2 bg-secondary animate-pulse" />}
        {!loading && list.length === 0 && <div className="p-4 text-[12px] text-muted-foreground">No {show === "open" ? "open " : ""}findings. Clean model.</div>}
        {list.map((f) => (
          <div key={f.id} className={`grid grid-cols-[6px_70px_1fr_auto] gap-2 items-start px-2 py-1.5 border-b text-[12px] hover:bg-secondary/50 ${f.status !== "open" ? "opacity-50" : ""}`} data-testid={`finding-${f.id}`}>
            <span title={SEV_LABEL[f.severity]} aria-label={SEV_LABEL[f.severity]} className={`w-1.5 h-1.5 mt-1.5 rounded-full ${SEVC[f.severity]}`} />
            <span className="font-mono text-[10px] text-muted-foreground uppercase pt-0.5">{f.source}{f.ruleId ? ` ${f.ruleId}` : ""}</span>
            <button className="text-left" onClick={() => f.entityId && select(f.attributeId ? { type: "attribute", id: f.attributeId, entityId: f.entityId } : { type: "entity", id: f.entityId })}>
              {f.message}
              {f.suggestion && <span className="block text-muted-foreground text-[11.5px]">{f.suggestion}</span>}
            </button>
            <span className="flex gap-1">
              {f.status === "open" && f.source === "manual" && f.ruleId?.startsWith("conflict:") ? (
                <>
                  <button title="Keep your change; the flag clears" onClick={() => manual.keep(Number(f.ruleId!.slice(9)))} disabled={manual.busy} className="h-5 px-1 border rounded-[2px] hover:bg-card text-[10.5px] flex items-center gap-0.5 disabled:opacity-40" data-testid={`button-keep-mine-finding-${f.id}`}><Check className="w-3 h-3" />Keep mine</button>
                  <button title="Let the sources decide: their value is applied as an automatic update you can undo" onClick={() => manual.useSource(Number(f.ruleId!.slice(9)))} disabled={manual.busy} className="h-5 px-1 border rounded-[2px] hover:bg-card text-[10.5px] flex items-center gap-0.5 disabled:opacity-40" data-testid={`button-use-source-finding-${f.id}`}><RotateCcw className="w-3 h-3" />Use source</button>
                </>
              ) : f.status === "open" ? (
                <>
                  {resolving === f.id ? (
                    <span className="h-5 px-1 text-[10.5px] flex items-center gap-1 text-primary" data-testid={`status-resolving-${f.id}`}><Loader2 className="w-3 h-3 animate-spin" />Architect fixing</span>
                  ) : (
                    <button title={architectBusy ? "The architect is busy" : "Ask the architect to fix this"} onClick={() => resolve(f)} disabled={architectBusy || upd.isPending} className="h-5 px-1 border rounded-[2px] hover:bg-card text-[10.5px] flex items-center gap-0.5 disabled:opacity-40" data-testid={`button-resolve-${f.id}`}><Wand2 className="w-3 h-3" />Resolve</button>
                  )}
                  <button title="Dismiss" onClick={() => set(f.id, "dismissed")} disabled={upd.isPending} className="h-5 px-1 border rounded-[2px] hover:bg-card text-[10.5px] flex items-center gap-0.5" data-testid={`button-dismiss-${f.id}`}><X className="w-3 h-3" />Dismiss</button>
                </>
              ) : (
                <button onClick={() => set(f.id, "open")} className="h-5 px-1 border rounded-[2px] text-[10.5px] flex items-center gap-0.5" data-testid={`button-reopen-${f.id}`}><RotateCcw className="w-3 h-3" />{f.status}</button>
              )}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Output({ ready }: { ready: boolean }) {
  const { diagramId, activeSubmodel, activeView } = useWb();
  const [format, setFormat] = useState("default");
  const [copied, setCopied] = useState(false);
  // an open submodel (or layer) or view shows only its tables
  const params = activeSubmodel ? { submodelId: activeSubmodel.id } : activeView ? { viewId: activeView.id } : undefined;
  const out = useGenerateDiagramOutput(diagramId, format, params, { query: { queryKey: getGenerateDiagramOutputQueryKey(diagramId, format, params), enabled: ready } });
  const o = out.data;
  const download = () => {
    if (!o) return;
    const url = URL.createObjectURL(new Blob([o.content], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url; a.download = o.fileName; a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center gap-1 px-2 py-1 border-b">
        {o?.formats.map((f) => (
          <button key={f.id} onClick={() => setFormat(f.id)} data-testid={`button-format-${f.id}`} className={`font-mono text-[10px] px-1.5 h-5 rounded-[2px] ${o.format === f.id ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}>{f.label}</button>
        ))}
        {o && <span className="font-mono text-[10px] text-muted-foreground ml-2">{o.fileName}</span>}
        {out.isFetching && <span className="text-[10px] text-muted-foreground ml-2 pulse-dot">regenerating</span>}
        <span className="ml-auto flex gap-1">
          <button disabled={!o} onClick={() => { if (o) { navigator.clipboard.writeText(o.content); setCopied(true); setTimeout(() => setCopied(false), 1200); } }} className="h-5 px-1.5 border rounded-[2px] text-[10.5px] flex items-center gap-1 hover:bg-card" data-testid="button-copy-output">{copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}{copied ? "Copied" : "Copy"}</button>
          <button disabled={!o} onClick={download} className="h-5 px-1.5 border rounded-[2px] text-[10.5px] flex items-center gap-1 hover:bg-card" data-testid="button-download-output"><Download className="w-3 h-3" />Download</button>
        </span>
      </div>
      <div className="flex-1 overflow-auto scroll-thin bg-card">
        {out.isLoading && <div className="p-3 space-y-1.5">{[60, 80, 45, 70].map((w, i) => <div key={i} className="h-3 bg-secondary animate-pulse" style={{ width: `${w}%` }} />)}</div>}
        {out.isError && <div className="p-3 text-[12px]">Could not generate output. <button className="text-primary underline" onClick={() => out.refetch()}>Retry</button></div>}
        {o && (
          <pre className="font-mono text-[11.5px] leading-[1.55] p-0 m-0" data-testid="text-output">
            {o.content.split("\n").map((line, i) => (
              <div key={i} className="flex hover:bg-secondary/50"><span className="select-none w-10 shrink-0 text-right pr-3 text-muted-foreground/50">{i + 1}</span><span className="whitespace-pre"><Highlight code={line} /></span></div>
            ))}
          </pre>
        )}
      </div>
    </div>
  );
}

function History({ onUndo, undoing }: { onUndo: () => void; undoing: boolean }) {
  const { diagramId } = useWb();
  const changes = useListDiagramChanges(diagramId, { query: { queryKey: getListDiagramChangesQueryKey(diagramId) } });
  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center px-2 py-1 border-b">
        <span className="text-[10.5px] font-mono text-muted-foreground">{changes.data?.length ?? 0} changes</span>
        <button onClick={onUndo} disabled={undoing || !changes.data?.length} className="ml-auto h-5 px-1.5 border rounded-[2px] text-[10.5px] flex items-center gap-1 hover:bg-card disabled:opacity-40" data-testid="button-history-undo"><Undo2 className="w-3 h-3" />Undo last</button>
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin">
        {changes.isLoading && <div className="h-8 m-2 bg-secondary animate-pulse" />}
        {changes.data?.map((c) => (
          <div key={c.id} className="grid grid-cols-[72px_56px_1fr_90px] gap-2 items-center px-2 h-[22px] border-b text-[11.5px]" data-testid={`change-${c.id}`}>
            <ActorTag actor={c.actor} />
            <span className="font-mono text-[10px] text-muted-foreground">{c.action}</span>
            <span className="truncate">{c.summary}{!c.reviewed && c.actor === "user" && <span className="ml-1.5 font-mono text-[9px] text-primary">unreviewed</span>}</span>
            <span className="text-right text-[10.5px] text-muted-foreground">{ago(c.createdAt)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function BottomPanel({ ready, onUndo, undoing, medallion, entities }: { ready: boolean; onUndo: () => void; undoing: boolean; medallion: boolean; entities: Entity[] }) {
  const { diagramId } = useWb();
  const [tab, setTab] = useState<"findings" | "transforms" | "output" | "history">("findings");
  const findings = useListDiagramFindings(diagramId, { query: { queryKey: getListDiagramFindingsQueryKey(diagramId) } });
  const open = findings.data?.filter((f) => f.status === "open").length ?? 0;
  return (
    <div className="h-full flex flex-col bg-background">
      <div className="h-7 flex items-stretch border-b bg-card/60">
        {([["findings", `Findings${open ? ` · ${open}` : ""}`], ...(medallion ? [["transforms", "Transformations"] as const] : []), ["output", "Output"], ["history", "History"]] as const).map(([t, l]) => (
          <button key={t} onClick={() => setTab(t)} data-testid={`tab-bottom-${t}`} className={`px-3 text-[11.5px] border-r ${tab === t ? "bg-background font-semibold shadow-[inset_0_2px_0_hsl(var(--vermilion))]" : "text-muted-foreground hover:text-foreground"}`}>{l}</button>
        ))}
      </div>
      <div className="flex-1 min-h-0">
        {tab === "findings" && <Findings findings={findings.data ?? []} loading={findings.isLoading} />}
        {tab === "transforms" && medallion && <Transformations entities={entities} />}
        {tab === "output" && <Output ready={ready} />}
        {tab === "history" && <History onUndo={onUndo} undoing={undoing} />}
      </div>
    </div>
  );
}
