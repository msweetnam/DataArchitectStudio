import { useState } from "react";
import {
  createSourceLink,
  type SourcesView,
} from "@workspace/api-client-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Btn } from "@/components/shell";
import { apiError } from "@/components/wb/ctx";
import { useRefreshSources } from "./hooks";

export function AddLink({
  view,
  close,
}: {
  view: SourcesView;
  close: (id?: number) => void;
}) {
  const refresh = useRefreshSources(view.modelId);
  const [ids, setIds] = useState([0, 0]);
  const [pairs, setPairs] = useState([[0, 0]]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tables = view.tables.filter((t) => t.fields.length);
  const selected = ids.map((id) => tables.find((t) => t.id === id));
  const valid = selected.every(
    (t, i) => t && pairs.every((p) => t.fields.some((f) => f.id === p[i])),
  );
  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await createSourceLink(view.modelId, {
        childFieldIds: pairs.map((p) => p[0]!),
        parentFieldIds: pairs.map((p) => p[1]!),
      });
      refresh();
      close(result.id);
    } catch (e) {
      setError(apiError(e));
      setBusy(false);
    }
  };
  const style =
    "block mt-1 border rounded-sm bg-background h-9 w-full text-xs px-2";
  const grid =
    "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_24px] gap-3 items-end";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add source link</DialogTitle>
          <DialogDescription>
            Choose two tables and match their fields in pairs. The link will be
            confirmed immediately.
          </DialogDescription>
        </DialogHeader>
        <fieldset disabled={busy} className="space-y-3 min-w-0 text-xs">
          <div className={grid}>
            {["From table", "Points to table"].map((label, i) => (
              <label key={label}>
                {label}
                <select
                  className={style}
                  value={ids[i]}
                  onChange={(e) => {
                    setIds(
                      ids.map((id, j) =>
                        i === j ? Number(e.target.value) : id,
                      ),
                    );
                    setPairs([[0, 0]]);
                    setError("");
                  }}
                >
                  <option value={0}>Select table</option>
                  {tables.map((t) => (
                    <option
                      value={t.id}
                      disabled={t.id === ids[1 - i]}
                      key={t.id}
                    >
                      {t.schemaName && t.schemaName + "."}
                      {t.name} ·{" "}
                      {
                        view.files.find((f) => f.id === t.sourceFileId)
                          ?.fileName
                      }
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          {pairs.map((pair, row) => (
            <div key={row} className={grid}>
              {selected.map((t, i) => (
                <label key={i}>
                  {i ? "Referenced field" : "From field"} {row + 1}
                  <select
                    disabled={!t}
                    className={style}
                    value={pair[i]}
                    onChange={(e) => {
                      setError("");
                      setPairs(
                        pairs.map((p, k) =>
                          row === k
                            ? p.map((v, j) =>
                                j === i ? Number(e.target.value) : v,
                              )
                            : p,
                        ),
                      );
                    }}
                  >
                    <option value={0}>Select field</option>
                    {t?.fields.map((f) => (
                      <option
                        key={f.id}
                        disabled={pairs.some(
                          (p, k) => row !== k && p[i] === f.id,
                        )}
                        value={f.id}
                      >
                        {f.name} · {f.logicalType}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              {pairs.length > 1 && (
                <button
                  aria-label={`Remove pair ${row + 1}`}
                  className="h-9 text-lg"
                  onClick={() => setPairs(pairs.filter((_, i) => i !== row))}
                >
                  ×
                </button>
              )}
            </div>
          ))}
          <Btn
            variant="outline"
            disabled={
              !valid ||
              selected.some((t) => !t || t.fields.length <= pairs.length)
            }
            onClick={() => setPairs([...pairs, [0, 0]])}
            data-testid="more-pairs"
          >
            + Add field pair
          </Btn>
        </fieldset>
        {error && (
          <p role="alert" className="text-destructive text-xs">
            {error}
          </p>
        )}
        <DialogFooter>
          <Btn variant="outline" disabled={busy} onClick={() => close()}>
            Cancel
          </Btn>
          <Btn
            variant="primary"
            disabled={!valid || busy}
            onClick={save}
            data-testid="save-link"
          >
            {busy ? "Saving…" : "Create link"}
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
