import { useGetSourceScript, getGetSourceScriptQueryKey } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";

/** The DDL script the demand implies for a source built from demand. */
export function ScriptDialog({ sourceId, onClose }: { sourceId: number | null; onClose: () => void }) {
  const q = useGetSourceScript(sourceId ?? 0, { query: { enabled: !!sourceId, queryKey: getGetSourceScriptQueryKey(sourceId ?? 0) } });
  return (
    <Dialog open={!!sourceId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{q.data?.fileName ?? "Script"}</DialogTitle>
          <DialogDescription>The tables and fields demand files use that no source file has yet. Types come from how they are used.</DialogDescription>
        </DialogHeader>
        {q.isLoading ? <Skeleton className="h-40" /> : <pre className="font-mono text-[11.5px] bg-secondary/50 p-3 rounded-sm max-h-[60vh] overflow-auto whitespace-pre" data-testid="text-demand-script">{q.data?.script}</pre>}
      </DialogContent>
    </Dialog>
  );
}
