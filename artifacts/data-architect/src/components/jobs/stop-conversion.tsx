import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetDiagramQueryKey,
  getGetModelQueryKey,
  getListDiagramJobsQueryKey,
  useCancelConversion,
} from "@workspace/api-client-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export function StopConversion({
  diagramId,
  modelId,
  compact = false,
}: {
  diagramId: number;
  modelId: number;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const cancel = useCancelConversion();
  const qc = useQueryClient();
  const stop = () =>
    cancel.mutate(
      { diagramId },
      {
        onSuccess: () => {
          setOpen(false);
          qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
          qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
          qc.invalidateQueries({
            queryKey: getListDiagramJobsQueryKey(diagramId),
          });
        },
      },
    );
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <button
        title="Stop now. Finished steps are kept; you can continue later."
        className={`border rounded-[2px] hover:border-destructive hover:text-destructive disabled:opacity-50 ${compact ? "font-mono text-[9.5px] uppercase tracking-wider px-1.5" : "mt-4 h-7 px-3 text-[12px]"}`}
        disabled={cancel.isPending}
        data-testid={
          compact
            ? `button-cancel-conversion-${diagramId}`
            : "button-cancel-conversion"
        }
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          cancel.reset();
          setOpen(true);
        }}
      >
        Stop
      </button>
      {/* Portal clicks must not follow the model page's diagram link. */}
      <AlertDialogContent onClick={(e) => e.stopPropagation()}>
        <AlertDialogHeader>
          <AlertDialogTitle>Stop the architect?</AlertDialogTitle>
          <AlertDialogDescription>
            Finished steps are kept in the physical model. The remaining tables
            are listed as not converted yet. You can continue later from where
            you stopped.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {cancel.isError && (
          <p role="alert" className="text-destructive text-xs">
            Could not stop the build. Try again in a moment.
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel
            disabled={cancel.isPending}
            data-testid="button-cancel-keep"
          >
            Keep designing
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={cancel.isPending}
            onClick={(e) => {
              e.preventDefault();
              stop();
            }}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            data-testid="button-cancel-confirm"
          >
            Stop and keep what is done
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
