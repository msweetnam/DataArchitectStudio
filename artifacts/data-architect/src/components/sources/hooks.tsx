import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getListSourcesQueryKey, getGetModelQueryKey, getGetDesignQueryKey, restoreSource } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";
import { uploadSource } from "./upload";

export type Pending = { name: string; size: number; error?: string };

/** Add one or more files to a model as sources, one request per file, reporting each as it goes. */
export function useAddSources(modelId: number) {
  const qc = useQueryClient();
  const [pending, setPending] = useState<Pending[]>([]);
  const add = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      setPending(files.map((f) => ({ name: f.name, size: f.size })));
      const errors: Pending[] = [];
      for (const f of files) {
        try {
          await uploadSource(modelId, f);
        } catch (e) {
          errors.push({ name: f.name, size: f.size, error: e instanceof Error ? e.message : String(e) });
        }
        setPending((p) => p.filter((x) => x.name !== f.name || x.error));
        await qc.invalidateQueries({ queryKey: getListSourcesQueryKey(modelId) });
      }
      setPending(errors);
    },
    [modelId, qc],
  );
  return { add, pending, busy: pending.some((p) => !p.error), clearErrors: () => setPending((p) => p.filter((x) => !x.error)) };
}

export function useRefreshSources(modelId: number) {
  const qc = useQueryClient();
  return useCallback(() => {
    qc.invalidateQueries({ queryKey: getListSourcesQueryKey(modelId) });
    qc.invalidateQueries({ queryKey: getGetDesignQueryKey(modelId) });
    qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
  }, [modelId, qc]);
}

/** After a source is removed: a toast that can put it back. */
export function useRemovedToast(modelId: number) {
  const { toast } = useToast();
  const refresh = useRefreshSources(modelId);
  return (sourceId: number, fileName: string) =>
    toast({
      title: `${fileName} removed`,
      description: "Its tables, fields and links are out of the model.",
      action: (
        <ToastAction altText="Undo" data-testid="button-undo-remove-source" onClick={() => restoreSource(sourceId).then(refresh)}>
          Undo
        </ToastAction>
      ),
    });
}

/** Files dropped on an element. */
export function useDropFiles(onFiles: (files: File[]) => void) {
  const [over, setOver] = useState(false);
  return {
    over,
    props: {
      onDragOver: (e: React.DragEvent) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setOver(true);
      },
      onDragLeave: () => setOver(false),
      onDrop: (e: React.DragEvent) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setOver(false);
        onFiles([...e.dataTransfer.files]);
      },
    },
  };
}
