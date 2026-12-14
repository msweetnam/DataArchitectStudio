import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, History as HistoryIcon, Pencil, RotateCcw, Trash2 } from "lucide-react";
import {
  useListDiagramVersions,
  getListDiagramVersionsQueryKey,
  useSaveDiagramVersion,
  useUpdateDiagramVersion,
  useDeleteDiagramVersion,
  useRestoreDiagramVersion,
} from "@workspace/api-client-react";
import type { DiagramVersion } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";

const errText = (e: unknown, fallback: string) => (e as { data?: { error?: string } })?.data?.error ?? fallback;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * Save the diagram as a named version and go back to one. Restoring replaces the diagram's content as one step
 * that Undo reverts; a version that relies on something that is gone says why and can't be restored.
 */
export function VersionsDialog({
  open,
  onOpenChange,
  diagramId,
  tableWord,
  ready,
  beforeSave,
  onRestored,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  diagramId: number;
  tableWord: string;
  ready: boolean;
  /** Write layout changes still waiting to be saved, so the version has the positions on screen. */
  beforeSave: () => Promise<void>;
  onRestored: () => void;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const key = getListDiagramVersionsQueryKey(diagramId);
  const list = useListDiagramVersions(diagramId, { query: { enabled: open && !!diagramId, queryKey: key, staleTime: 0 } });
  const save = useSaveDiagramVersion();
  const update = useUpdateDiagramVersion();
  const del = useDeleteDiagramVersion();
  const restore = useRestoreDiagramVersion();
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState<{ id: number; name: string; note: string } | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<DiagramVersion | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<DiagramVersion | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  const doSave = async () => {
    const n = name.trim();
    if (!n) return;
    try {
      await beforeSave();
      await save.mutateAsync({ diagramId, data: { name: n, note: note.trim() || undefined } });
      setName("");
      setNote("");
      refresh();
      toast({ title: `Saved version ${n}` });
    } catch (e) {
      toast({ title: "Could not save the version", description: errText(e, "Try again in a moment."), variant: "destructive" });
    }
  };

  const doRestore = (v: DiagramVersion) =>
    restore.mutate(
      { versionId: v.id },
      {
        onSuccess: (r) => {
          setConfirmRestore(null);
          onRestored();
          refresh();
          onOpenChange(false);
          toast({ title: `Restored ${v.name}`, description: r.changeCount ? `${r.summary}. Undo puts the previous content back.` : "The diagram already matched it; layout and views were put back." });
        },
        onError: (e) => {
          setConfirmRestore(null);
          refresh();
          toast({ title: "Could not restore", description: errText(e, "Try again in a moment."), variant: "destructive" });
        },
      },
    );

  const saveEdit = () => {
    if (!editing || !editing.name.trim()) return;
    update.mutate({ versionId: editing.id, data: { name: editing.name.trim(), note: editing.note } }, {
      onSuccess: () => { setEditing(null); refresh(); },
      onError: (e) => toast({ title: "Could not rename", description: errText(e, "Try again."), variant: "destructive" }),
    });
  };

  const inp = "w-full h-7 bg-card border rounded-[2px] px-1.5 text-[12px] outline-none focus:border-primary";
  const versions = list.data ?? [];
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle className="font-cond">Versions</DialogTitle></DialogHeader>
          <div className="border rounded-sm p-2 bg-secondary/30">
            <div className="eyebrow mb-1">Save the diagram as it is now</div>
            <div className="grid grid-cols-[1fr_1.4fr_auto] gap-1.5 items-center">
              <input autoFocus className={inp} placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && doSave()} data-testid="input-version-name" />
              <input className={inp} placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === "Enter" && doSave()} data-testid="input-version-note" />
              <button className="h-7 px-3 rounded-sm bg-primary text-primary-foreground text-[12px] disabled:opacity-40" disabled={!name.trim() || save.isPending || !ready} onClick={doSave} data-testid="button-save-version">
                Save version
              </button>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1">Keeps {tableWord}, columns, keys, relationships, positions and submodels{tableWord === "tables" ? " (and transformations on medallion diagrams)" : ""}.</p>
          </div>

          <div className="max-h-[50vh] overflow-y-auto -mx-1 px-1" data-testid="list-versions">
            {list.isLoading && <div className="h-10 bg-secondary animate-pulse rounded-sm" />}
            {!list.isLoading && !versions.length && (
              <div className="text-[12px] text-muted-foreground py-6 text-center flex flex-col items-center gap-1">
                <HistoryIcon className="w-4 h-4" />No saved versions yet.
              </div>
            )}
            {versions.map((v) => (
              <div key={v.id} className="border-b last:border-b-0 py-2 flex gap-2 items-start" data-testid={`row-version-${v.id}`}>
                <div className="flex-1 min-w-0">
                  {editing?.id === v.id ? (
                    <div className="grid gap-1">
                      <input autoFocus className={inp} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                        onKeyDown={(e) => { if (e.key === "Enter") saveEdit(); if (e.key === "Escape") setEditing(null); }} data-testid={`input-version-rename-${v.id}`} />
                      <input className={inp} placeholder="Note" value={editing.note} onChange={(e) => setEditing({ ...editing, note: e.target.value })}
                        onKeyDown={(e) => { if (e.key === "Enter") saveEdit(); if (e.key === "Escape") setEditing(null); }} />
                      <div className="flex gap-1.5">
                        <button className="h-6 px-2 rounded-sm bg-primary text-primary-foreground text-[11px] disabled:opacity-40" disabled={!editing.name.trim() || update.isPending} onClick={saveEdit} data-testid={`button-version-rename-save-${v.id}`}>Save</button>
                        <button className="h-6 px-2 rounded-sm border text-[11px]" onClick={() => setEditing(null)}>Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-baseline gap-2">
                        <span className="font-semibold text-[12.5px] truncate" data-testid={`text-version-name-${v.id}`}>{v.name}</span>
                        <span className="font-mono text-[10.5px] text-muted-foreground whitespace-nowrap">{when(v.createdAt)}</span>
                        <span className="font-mono text-[10.5px] text-muted-foreground whitespace-nowrap">{v.tableCount} {tableWord} · {v.relationshipCount} rels</span>
                      </div>
                      {v.note && <div className="text-[11.5px] text-muted-foreground">{v.note}</div>}
                      {!v.valid && (
                        <div className="mt-1 text-[11.5px] text-destructive flex gap-1.5" data-testid={`text-version-invalid-${v.id}`}>
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-[1px]" />
                          <div><b className="font-semibold">Can't be restored.</b> {v.problems.join(" ")}</div>
                        </div>
                      )}
                    </>
                  )}
                </div>
                {editing?.id !== v.id && (
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button className="h-6 px-2 rounded-sm border text-[11px] flex items-center gap-1 hover:border-primary hover:text-primary disabled:opacity-35 disabled:hover:border-border disabled:hover:text-current"
                      disabled={!v.valid || !ready || restore.isPending} title={!v.valid ? "Something this version relies on is gone" : !ready ? "Wait until the diagram is ready" : "Replace the diagram with this version"}
                      onClick={() => setConfirmRestore(v)} data-testid={`button-version-restore-${v.id}`}>
                      <RotateCcw className="w-3 h-3" />Restore
                    </button>
                    <button className="h-6 w-6 grid place-items-center text-muted-foreground hover:text-foreground" title="Rename" onClick={() => setEditing({ id: v.id, name: v.name, note: v.note })} data-testid={`button-version-rename-${v.id}`}><Pencil className="w-3 h-3" /></button>
                    <button className="h-6 w-6 grid place-items-center text-muted-foreground hover:text-destructive" title="Delete" onClick={() => setConfirmDelete(v)} data-testid={`button-version-delete-${v.id}`}><Trash2 className="w-3 h-3" /></button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmRestore} onOpenChange={(o) => !o && setConfirmRestore(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle className="text-[15px]">Restore version {confirmRestore?.name}?</AlertDialogTitle></AlertDialogHeader>
          <p className="text-[12.5px] text-muted-foreground">The diagram's current content is replaced by this version. It shows in History as one step, and Undo puts the current content back.</p>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={restore.isPending} onClick={(e) => { e.preventDefault(); if (confirmRestore) doRestore(confirmRestore); }} data-testid="button-confirm-restore-version">Restore</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle className="text-[15px]">Delete version {confirmDelete?.name}?</AlertDialogTitle></AlertDialogHeader>
          <p className="text-[12.5px] text-muted-foreground">The diagram itself does not change.</p>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground" onClick={() => { const v = confirmDelete; setConfirmDelete(null); if (v) del.mutate({ versionId: v.id }, { onSuccess: refresh }); }} data-testid="button-confirm-delete-version">Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
