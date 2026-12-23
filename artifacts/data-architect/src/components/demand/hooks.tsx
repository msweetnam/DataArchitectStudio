import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getAddDemandUrl, getListDemandQueryKey, getListSourcesQueryKey, restoreDemandFile } from "@workspace/api-client-react";
import type { DemandAddResult } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";

export const DEMAND_ACCEPT = ".sql,.hql,.pgsql,.tsql,.twb,.twbx,.pbit,.pbix,.bim,.pdf,.png,.jpg,.jpeg,.gif,.webp,.xlsx,.xlsm,.docx,.pptx,.txt,.md";
const AI_READ = /\.(pdf|png|jpe?g|gif|webp|xlsx|xlsm|docx|pptx|txt|md)$/i;

export const readByAi = (name: string) => AI_READ.test(name);

export async function uploadDemand(modelId: number, file: File, signal: AbortSignal): Promise<DemandAddResult> {
  const qs = new URLSearchParams({ fileName: file.name, totalBytes: String(file.size) });
  const res = await fetch(`${getAddDemandUrl(modelId)}?${qs}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file, signal });
  const data = (await res.json().catch(() => null)) as (DemandAddResult & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? `${file.name} could not be read (HTTP ${res.status})`);
  return data as DemandAddResult;
}

export type DemandPending = { name: string; size: number; ai: boolean; error?: string };

/** Refresh everything demand touches: demand, and the sources (tables built from demand). */
export function useRefreshDemand(modelId: number) {
  const qc = useQueryClient();
  return useCallback(async () => {
    await Promise.all([qc.invalidateQueries({ queryKey: getListDemandQueryKey(modelId) }), qc.invalidateQueries({ queryKey: getListSourcesQueryKey(modelId) })]);
  }, [modelId, qc]);
}

/** Add files as demand one at a time; Cancel stops the file being read (and the AI, for reports) and skips the rest. */
export function useAddDemandFiles(modelId: number) {
  const refresh = useRefreshDemand(modelId);
  const [pending, setPending] = useState<DemandPending[]>([]);
  const ctl = useRef<AbortController | null>(null);
  const add = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      const abort = new AbortController();
      ctl.current = abort;
      setPending(files.map((f) => ({ name: f.name, size: f.size, ai: readByAi(f.name) })));
      const errors: DemandPending[] = [];
      for (const f of files) {
        if (abort.signal.aborted) break;
        try {
          await uploadDemand(modelId, f, abort.signal);
        } catch (e) {
          if (!abort.signal.aborted) errors.push({ name: f.name, size: f.size, ai: false, error: e instanceof Error ? e.message : String(e) });
        }
        setPending((p) => p.filter((x) => x.name !== f.name || x.error));
        await refresh();
      }
      ctl.current = null;
      setPending(errors);
    },
    [modelId, refresh],
  );
  const cancel = useCallback(() => ctl.current?.abort(), []);
  return { add, cancel, pending, busy: pending.some((p) => !p.error), clearErrors: () => setPending((p) => p.filter((x) => !x.error)) };
}

export function useDemandRemovedToast(modelId: number) {
  const { toast } = useToast();
  const refresh = useRefreshDemand(modelId);
  return (id: number, fileName: string) =>
    toast({
      title: `${fileName} removed`,
      description: "Its demand, and anything built only from it, is out of the model.",
      action: (
        <ToastAction altText="Undo" data-testid="button-undo-remove-demand" onClick={() => restoreDemandFile(id).then(refresh)}>
          Undo
        </ToastAction>
      ),
    });
}
