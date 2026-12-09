import { useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { FileCode2, FileSpreadsheet, Square, Download, Upload, ArrowRight, AlertTriangle } from "lucide-react";
import { useCreateModel, useImportModel, getListModelsQueryKey, getGetDashboardSummaryQueryKey } from "@workspace/api-client-react";
import type { ModelImportResult } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

type Mode = "ddl" | "excel" | "blank";

export default function ModelNew() {
  const [, nav] = useLocation();
  const qc = useQueryClient();
  const [mode, setMode] = useState<Mode>("ddl");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [ddl, setDdl] = useState("");
  const [file, setFile] = useState<{ name: string; b64: string } | null>(null);
  const [result, setResult] = useState<ModelImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const importModel = useImportModel();
  const createModel = useCreateModel();
  const busy = importModel.isPending || createModel.isPending;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: getListModelsQueryKey() });
    qc.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
  };

  const onFile = (f: File | undefined) => {
    if (!f) return;
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result);
      setFile({ name: f.name, b64: s.slice(s.indexOf(",") + 1) });
      if (!name) setName(f.name.replace(/\.xlsx?$/i, ""));
    };
    r.readAsDataURL(f);
  };

  const submit = () => {
    setError(null);
    if (!name.trim()) return setError("Give the model a name.");
    if (mode === "blank") {
      createModel.mutate(
        { data: { name, description } },
        {
          onSuccess: (m) => {
            refresh();
            const lg = m.diagrams.find((d) => d.kind === "logical");
            nav(lg ? `/models/${m.id}/diagrams/${lg.id}` : `/models/${m.id}`);
          },
          onError: (e) => setError(String((e as Error).message ?? e)),
        },
      );
      return;
    }
    const content = mode === "ddl" ? ddl : file?.b64 ?? "";
    if (!content.trim()) return setError(mode === "ddl" ? "Paste some DDL first." : "Choose an .xlsx file.");
    importModel.mutate(
      { data: { name, description, sourceType: mode, content, fileName: file?.name } },
      {
        onSuccess: (r) => {
          refresh();
          setResult(r);
        },
        onError: (e) => {
          const d = (e as { data?: { error?: string } }).data;
          setError(d?.error ?? (e as Error).message ?? "Import failed");
        },
      },
    );
  };

  if (result) {
    const lg = result.model.diagrams.find((d) => d.kind === "logical");
    return (
      <div className="h-full overflow-y-auto scroll-thin">
        <PageHeader eyebrow="Import complete" title={result.model.name} />
        <div className="max-w-3xl p-6 space-y-5">
          <div className="flex gap-8 font-cond">
            <div><div className="eyebrow">Entities</div><div className="text-3xl font-semibold" data-testid="text-import-entities">{result.entityCount}</div></div>
            <div><div className="eyebrow">Relationships</div><div className="text-3xl font-semibold">{result.relationshipCount}</div></div>
            <div><div className="eyebrow">Warnings</div><div className={`text-3xl font-semibold ${result.warnings.length ? "text-primary" : ""}`}>{result.warnings.length}</div></div>
          </div>
          {result.warnings.length > 0 && (
            <div className="border rounded-sm bg-card divide-y max-h-80 overflow-y-auto scroll-thin">
              {result.warnings.map((w, i) => (
                <div key={i} className="flex gap-2 px-3 py-1.5 text-[12px]"><AlertTriangle className="w-3.5 h-3.5 text-[hsl(var(--amber))] mt-0.5 shrink-0" />{w}</div>
              ))}
            </div>
          )}
          <Btn variant="primary" className="h-8" data-testid="button-open-logical" onClick={() => nav(lg ? `/models/${result.model.id}/diagrams/${lg.id}` : `/models/${result.model.id}`)}>
            Open logical diagram <ArrowRight className="w-3.5 h-3.5" />
          </Btn>
        </div>
      </div>
    );
  }

  const modes: { id: Mode; label: string; hint: string; icon: typeof FileCode2 }[] = [
    { id: "ddl", label: "Paste DDL", hint: "CREATE TABLE statements, any dialect", icon: FileCode2 },
    { id: "excel", label: "Upload Excel", hint: "Entities and attributes in a workbook", icon: FileSpreadsheet },
    { id: "blank", label: "Start blank", hint: "Draw the logical model by hand", icon: Square },
  ];

  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow="New model" title="Bring a logical model in" />
      <div className="max-w-4xl p-6 space-y-5">
        <div className="grid sm:grid-cols-3 gap-2">
          {modes.map((m) => (
            <button key={m.id} data-testid={`button-mode-${m.id}`} onClick={() => setMode(m.id)} className={`text-left border rounded-sm p-3 transition-colors ${mode === m.id ? "border-foreground bg-card shadow-[inset_3px_0_0_hsl(var(--vermilion))]" : "hover:bg-card"}`}>
              <m.icon className={`w-4 h-4 mb-2 ${mode === m.id ? "text-primary" : "text-muted-foreground"}`} />
              <div className="font-cond font-semibold text-[14px]">{m.label}</div>
              <div className="text-[11.5px] text-muted-foreground">{m.hint}</div>
            </button>
          ))}
        </div>
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="block"><span className="eyebrow">Model name</span><Input data-testid="input-model-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Order management" className="mt-1 h-8" /></label>
          <label className="block"><span className="eyebrow">Description</span><Input data-testid="input-model-description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" className="mt-1 h-8" /></label>
        </div>
        {mode === "ddl" && (
          <label className="block">
            <span className="eyebrow">DDL</span>
            <Textarea data-testid="input-ddl" value={ddl} onChange={(e) => setDdl(e.target.value)} spellCheck={false} placeholder={"CREATE TABLE customer (\n  customer_id INTEGER PRIMARY KEY,\n  email VARCHAR(255) NOT NULL\n);"} className="mt-1 font-mono text-[12px] min-h-[340px] bg-card" />
          </label>
        )}
        {mode === "excel" && (
          <div className="space-y-2">
            <label className="flex flex-col items-center justify-center border-2 border-dashed rounded-sm p-10 bg-card cursor-pointer hover:border-primary/60" data-testid="dropzone-excel">
              <Upload className="w-5 h-5 text-muted-foreground mb-2" />
              <span className="text-[12.5px]">{file ? <span className="font-mono">{file.name}</span> : "Choose an .xlsx workbook"}</span>
              <input type="file" accept=".xlsx" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} data-testid="input-excel-file" />
            </label>
            <a href={`${import.meta.env.BASE_URL}api/import/excel-template`} download className="inline-flex items-center gap-1.5 text-[12px] text-primary hover:underline" data-testid="link-excel-template">
              <Download className="w-3.5 h-3.5" /> Download the Excel template
            </a>
          </div>
        )}
        {mode === "blank" && <div className="border rounded-sm bg-card p-4 text-[12.5px] text-muted-foreground">An empty logical diagram is created. Press <kbd className="font-mono border px-1 rounded-sm">N</kbd> on the canvas to add your first entity.</div>}
        {error && <div className="text-destructive text-[12px]" data-testid="text-import-error">{error}</div>}
        <div className="flex items-center gap-3">
          <Btn variant="primary" className="h-8" onClick={submit} disabled={busy} data-testid="button-create-model">
            {busy ? "Parsing model..." : mode === "blank" ? "Create model" : "Import model"} <ArrowRight className="w-3.5 h-3.5" />
          </Btn>
          {busy && <div className="relative h-[2px] w-40 bg-border overflow-hidden"><div className="scanbar absolute inset-y-0 w-1/3 bg-primary" /></div>}
        </div>
      </div>
    </div>
  );
}
