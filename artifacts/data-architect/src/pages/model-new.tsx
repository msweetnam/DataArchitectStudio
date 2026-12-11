import { useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Database, FileSearch, Download, Upload, ArrowRight, X, Check, Loader2, AlertTriangle, Square } from "lucide-react";
import { createModel, startDesign, getListModelsQueryKey, getGetDashboardSummaryQueryKey } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ACCEPT, uploadSource, bytes } from "@/components/sources/upload";
import { DEMAND_ACCEPT, uploadDemand } from "@/components/demand/hooks";

type Step = { name: string; state: "waiting" | "working" | "done" | "failed"; error?: string };

function errorOf(e: unknown): string {
  const d = (e as { data?: { error?: string } }).data;
  return d?.error ?? (e as Error).message ?? String(e);
}

function FilePicker({ title, hint, accept, files, setFiles, testid, icon: Icon }: { title: string; hint: string; accept: string; files: File[]; setFiles: (f: File[]) => void; testid: string; icon: typeof Database }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const add = (list: File[]) => setFiles([...files, ...list.filter((f) => !files.some((x) => x.name === f.name && x.size === f.size))]);
  return (
    <div>
      <div className="flex items-center gap-1.5 mb-1"><Icon className="w-3.5 h-3.5 text-primary" /><span className="eyebrow">{title}</span></div>
      <div
        onClick={() => input.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); add([...e.dataTransfer.files]); }}
        className={`flex flex-col items-center justify-center border-2 border-dashed rounded-sm px-4 py-6 bg-card cursor-pointer text-center ${over ? "border-primary" : "hover:border-primary/60"}`}
        data-testid={`dropzone-${testid}`}
      >
        <Upload className="w-4 h-4 text-muted-foreground mb-1.5" />
        <span className="text-[12.5px]">Drop files or click to browse</span>
        <span className="text-[11px] text-muted-foreground">{hint}</span>
        <input ref={input} type="file" multiple accept={accept} className="hidden" data-testid={`input-${testid}`} onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />
      </div>
      {files.length > 0 && (
        <div className="mt-1.5 border rounded-sm divide-y bg-card">
          {files.map((f, i) => (
            <div key={`${f.name}-${i}`} className="flex items-center gap-2 px-2 py-1 text-[12px]">
              <span className="font-mono truncate flex-1">{f.name}</span>
              <span className="text-muted-foreground font-mono text-[10.5px]">{bytes(f.size)}</span>
              <button onClick={() => setFiles(files.filter((_, j) => j !== i))} className="text-muted-foreground hover:text-destructive" aria-label={`Remove ${f.name}`}><X className="w-3.5 h-3.5" /></button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function ModelNew() {
  const [, nav] = useLocation();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [sources, setSources] = useState<File[]>([]);
  const [demand, setDemand] = useState<File[]>([]);
  const [ddl, setDdl] = useState("");
  const [instructions, setInstructions] = useState("");
  const [steps, setSteps] = useState<Step[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modelId, setModelId] = useState<number | null>(null);
  const busy = !!steps && steps.some((s) => s.state === "working" || s.state === "waiting") && !error;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: getListModelsQueryKey() });
    qc.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
  };

  const create = async (blank: boolean) => {
    setError(null);
    if (!name.trim()) return setError("Give the model a name.");
    const srcFiles = [...sources, ...(ddl.trim() ? [new File([ddl], "pasted-ddl.sql", { type: "text/plain" })] : [])];
    if (!blank && !srcFiles.length) return setError("Add at least one source: a file, or DDL pasted below.");
    try {
      const m = await createModel({ name: name.trim(), description });
      setModelId(m.id);
      refresh();
      if (blank) {
        const lg = m.diagrams.find((d) => d.kind === "logical");
        return nav(lg ? `/models/${m.id}/diagrams/${lg.id}` : `/models/${m.id}`);
      }
      const list: Step[] = [
        ...srcFiles.map((f) => ({ name: `Read source ${f.name}`, state: "waiting" as const })),
        ...demand.map((f) => ({ name: `Read demand ${f.name}`, state: "waiting" as const })),
        { name: "Ask the Kimball architect to design the logical model", state: "waiting" },
      ];
      setSteps(list);
      const set = (i: number, s: Partial<Step>) => setSteps((cur) => cur!.map((x, j) => (j === i ? { ...x, ...s } : x)));
      let i = 0;
      let failed = 0;
      const ctl = new AbortController();
      for (const f of srcFiles) {
        set(i, { state: "working" });
        try { await uploadSource(m.id, f); set(i, { state: "done" }); } catch (e) { failed++; set(i, { state: "failed", error: errorOf(e) }); }
        i++;
      }
      for (const f of demand) {
        set(i, { state: "working" });
        try { await uploadDemand(m.id, f, ctl.signal); set(i, { state: "done" }); } catch (e) { failed++; set(i, { state: "failed", error: errorOf(e) }); }
        i++;
      }
      if (failed === srcFiles.length + demand.length) {
        set(i, { state: "failed", error: "No file could be read." });
        return setError("None of the files could be read. Open the model to add others.");
      }
      set(i, { state: "working" });
      try {
        await startDesign(m.id, { instructions: instructions.trim() || undefined });
        set(i, { state: "done" });
        nav(`/models/${m.id}/design`);
      } catch (e) {
        set(i, { state: "failed", error: errorOf(e) });
        setError("The files were added, but the design could not start. Open the model to start it from the design page.");
      }
    } catch (e) {
      setError(errorOf(e));
    }
  };

  if (steps) {
    return (
      <div className="h-full overflow-y-auto scroll-thin">
        <PageHeader eyebrow="New model" title={name} />
        <div className="max-w-3xl p-6 space-y-3">
          <div className="border rounded-sm bg-card divide-y">
            {steps.map((s, i) => (
              <div key={i} className="flex gap-2 px-3 py-2 text-[12.5px]" data-testid={`step-${i}`}>
                {s.state === "working" ? <Loader2 className="w-3.5 h-3.5 animate-spin text-primary mt-0.5" /> : s.state === "done" ? <Check className="w-3.5 h-3.5 text-[hsl(var(--green,142_60%_35%))] mt-0.5" /> : s.state === "failed" ? <AlertTriangle className="w-3.5 h-3.5 text-destructive mt-0.5" /> : <span className="w-3.5 h-3.5 mt-0.5 border rounded-full" />}
                <div className="min-w-0"><div className={s.state === "waiting" ? "text-muted-foreground" : ""}>{s.name}</div>{s.error && <div className="text-[11.5px] text-destructive">{s.error}</div>}</div>
              </div>
            ))}
          </div>
          {error && <div className="text-destructive text-[12px]" data-testid="text-create-error">{error}</div>}
          {error && modelId && <Btn variant="primary" className="h-8" onClick={() => nav(`/models/${modelId}`)} data-testid="button-open-model">Open the model <ArrowRight className="w-3.5 h-3.5" /></Btn>}
          {busy && <div className="relative h-[2px] w-40 bg-border overflow-hidden"><div className="scanbar absolute inset-y-0 w-1/3 bg-primary" /></div>}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow="New model" title="Start from your sources" />
      <div className="max-w-4xl p-6 space-y-5">
        <p className="text-muted-foreground text-[12.5px] max-w-2xl">
          Add what data you have (files, database DDL, logical models of other systems) and, if you have them, how the data is used (reports, SQL, dashboards). The Kimball architect designs the logical model from all of it. You then generate physical models for each platform.
        </p>
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="block"><span className="eyebrow">Model name</span><Input data-testid="input-model-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Order management" className="mt-1 h-8" /></label>
          <label className="block"><span className="eyebrow">Description</span><Input data-testid="input-model-description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" className="mt-1 h-8" /></label>
        </div>
        <div className="grid md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <FilePicker title="Sources" hint="CSV, Excel, DDL (.sql), JSON, XML, including the Excel model template" accept={ACCEPT} files={sources} setFiles={setSources} testid="new-sources" icon={Database} />
            <a href={`${import.meta.env.BASE_URL}api/import/excel-template`} download className="inline-flex items-center gap-1.5 text-[12px] text-primary hover:underline" data-testid="link-excel-template">
              <Download className="w-3.5 h-3.5" /> Download the Excel model template
            </a>
          </div>
          <FilePicker title="Demand · optional" hint="Analyst SQL, Tableau, Power BI, report PDFs or screenshots, documents" accept={DEMAND_ACCEPT} files={demand} setFiles={setDemand} testid="new-demand" icon={FileSearch} />
        </div>
        <label className="block">
          <span className="eyebrow">Or paste DDL · added as a source</span>
          <Textarea data-testid="input-ddl" value={ddl} onChange={(e) => setDdl(e.target.value)} spellCheck={false} placeholder={"CREATE TABLE customer (\n  customer_id INTEGER PRIMARY KEY,\n  email VARCHAR(255) NOT NULL\n);"} className="mt-1 font-mono text-[12px] min-h-[160px] bg-card" />
        </label>
        <label className="block"><span className="eyebrow">Guidance for the architect · optional</span><Textarea data-testid="input-design-instructions" value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={2} placeholder="e.g. focus on sales and returns; keep customer history (SCD2)" className="mt-1 text-[12.5px]" /></label>
        {error && <div className="text-destructive text-[12px]" data-testid="text-create-error">{error}</div>}
        <div className="flex items-center gap-3">
          <Btn variant="primary" className="h-8" onClick={() => void create(false)} data-testid="button-create-model">
            Create and design <ArrowRight className="w-3.5 h-3.5" />
          </Btn>
          <button onClick={() => void create(true)} className="inline-flex items-center gap-1.5 text-[12px] text-muted-foreground hover:text-foreground" data-testid="button-create-blank">
            <Square className="w-3.5 h-3.5" /> Start blank instead (add sources later)
          </button>
        </div>
      </div>
    </div>
  );
}
