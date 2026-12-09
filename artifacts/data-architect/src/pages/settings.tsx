import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, XCircle, Loader2, Save, Plug } from "lucide-react";
import {
  useGetAiSettings,
  getGetAiSettingsQueryKey,
  useUpdateAiSettings,
  useListAiProviders,
  useTestAiSettings,
  getGetDashboardSummaryQueryKey,
} from "@workspace/api-client-react";
import type { AiProviderId } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { ago } from "@/lib/text";

export default function Settings() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const settings = useGetAiSettings();
  const providers = useListAiProviders();
  const update = useUpdateAiSettings();
  const test = useTestAiSettings();
  const [provider, setProvider] = useState<AiProviderId>("replit");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [region, setRegion] = useState("");
  const [akid, setAkid] = useState("");
  const [secret, setSecret] = useState("");
  const init = useRef(false);
  const s = settings.data;

  useEffect(() => {
    if (s && !init.current) {
      init.current = true;
      setProvider(s.provider);
      setModel(s.model);
      setBaseUrl(s.baseUrl ?? "");
      setRegion(s.awsRegion ?? "");
    }
  }, [s]);

  const p = providers.data?.find((x) => x.id === provider);
  const save = () =>
    update.mutate(
      {
        data: {
          provider,
          model,
          apiKey: apiKey || undefined,
          baseUrl: baseUrl || null,
          awsRegion: p?.requiresAws ? region || null : null,
          awsAccessKeyId: akid || undefined,
          awsSecretAccessKey: secret || undefined,
        },
      },
      {
        onSuccess: () => {
          setApiKey(""); setAkid(""); setSecret("");
          qc.invalidateQueries({ queryKey: getGetAiSettingsQueryKey() });
          qc.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
          toast({ title: "AI provider saved" });
        },
        onError: () => toast({ title: "Could not save settings", variant: "destructive" }),
      },
    );

  if (settings.isLoading || providers.isLoading) return <div className="p-6 space-y-3"><Skeleton className="h-10 w-72" /><Skeleton className="h-64 max-w-3xl" /></div>;

  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow="Settings" title="AI provider">
        {s && <span className={`font-mono text-[10.5px] uppercase tracking-wider ${s.configured ? "text-[hsl(var(--teal))]" : "text-primary"}`} data-testid="status-ai-configured">{s.configured ? `configured · ${ago(s.updatedAt)}` : "not configured"}</span>}
      </PageHeader>
      <div className="p-6 max-w-3xl space-y-6">
        <div>
          <div className="eyebrow mb-1.5">Provider</div>
          <div className="grid sm:grid-cols-2 gap-1.5">
            {providers.data?.map((pr) => (
              <button key={pr.id} data-testid={`button-provider-${pr.id}`} onClick={() => { setProvider(pr.id); if (!pr.suggestedModels.includes(model)) setModel(pr.suggestedModels[0] ?? ""); }} className={`text-left border rounded-sm px-3 py-2.5 ${provider === pr.id ? "border-foreground bg-card shadow-[inset_3px_0_0_hsl(var(--vermilion))]" : "hover:bg-card"}`}>
                <div className="flex items-center justify-between"><span className="font-medium">{pr.name}</span>{pr.id === "replit" && <span className="font-mono text-[9.5px] uppercase text-[hsl(var(--teal))]">built-in</span>}</div>
                <div className="text-[11.5px] text-muted-foreground">{pr.description}</div>
              </button>
            ))}
          </div>
        </div>
        <label className="block">
          <span className="eyebrow">Model</span>
          <Input className="mt-1 h-8 font-mono" list="model-suggestions" value={model} onChange={(e) => setModel(e.target.value)} data-testid="input-model" />
          <datalist id="model-suggestions">{p?.suggestedModels.map((m) => <option key={m} value={m} />)}</datalist>
          <div className="flex flex-wrap gap-1 mt-1.5">{p?.suggestedModels.map((m) => <button key={m} onClick={() => setModel(m)} className={`font-mono text-[10.5px] border px-1.5 rounded-[2px] ${model === m ? "bg-foreground text-background" : "hover:bg-secondary"}`}>{m}</button>)}</div>
        </label>
        {p?.requiresApiKey && (
          <label className="block">
            <span className="eyebrow">API key {s?.hasApiKey && s.provider === provider && <span className="normal-case tracking-normal">· stored {s.apiKeyHint}</span>}</span>
            <Input type="password" autoComplete="off" className="mt-1 h-8 font-mono" placeholder={s?.hasApiKey && s.provider === provider ? `${s.apiKeyHint ?? "****"}  (leave empty to keep)` : "Paste key"} value={apiKey} onChange={(e) => setApiKey(e.target.value)} data-testid="input-api-key" />
          </label>
        )}
        {p?.requiresAws && (
          <div className="grid sm:grid-cols-3 gap-2">
            <label className="block"><span className="eyebrow">AWS region</span><Input className="mt-1 h-8 font-mono" placeholder="us-east-1" value={region} onChange={(e) => setRegion(e.target.value)} data-testid="input-aws-region" /></label>
            <label className="block"><span className="eyebrow">Access key id</span><Input className="mt-1 h-8 font-mono" placeholder={s?.hasAwsCredentials ? "stored · leave empty" : ""} value={akid} onChange={(e) => setAkid(e.target.value)} data-testid="input-aws-akid" /></label>
            <label className="block"><span className="eyebrow">Secret access key</span><Input type="password" className="mt-1 h-8 font-mono" placeholder={s?.hasAwsCredentials ? "stored · leave empty" : ""} value={secret} onChange={(e) => setSecret(e.target.value)} data-testid="input-aws-secret" /></label>
          </div>
        )}
        {provider !== "replit" && (
          <label className="block"><span className="eyebrow">Base URL · optional</span><Input className="mt-1 h-8 font-mono" placeholder="Provider default" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} data-testid="input-base-url" /></label>
        )}
        <div className="flex items-center gap-2 pt-2 border-t">
          <Btn variant="primary" className="h-8" onClick={save} disabled={!model.trim() || update.isPending} data-testid="button-save-ai"><Save className="w-3.5 h-3.5" /> {update.isPending ? "Saving" : "Save"}</Btn>
          <Btn variant="outline" className="h-8" onClick={() => test.mutate()} disabled={test.isPending} data-testid="button-test-ai">{test.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plug className="w-3.5 h-3.5" />} Test connection</Btn>
          {test.data && (
            <span className={`inline-flex items-center gap-1 text-[12px] ${test.data.ok ? "text-[hsl(var(--teal))]" : "text-destructive"}`} data-testid="text-test-result">
              {test.data.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <XCircle className="w-3.5 h-3.5" />}
              {test.data.message}{test.data.latencyMs != null && <span className="font-mono text-muted-foreground ml-1">{test.data.latencyMs}ms</span>}
            </span>
          )}
          {test.isError && <span className="text-destructive text-[12px]">Test request failed.</span>}
        </div>
        <p className="text-[11.5px] text-muted-foreground">Test uses the saved configuration. Keys are write-only and never returned to the browser.</p>
      </div>
    </div>
  );
}
