import { useState } from "react";
import { ChevronDown, Network } from "lucide-react";
import type { Process } from "./processes";

export function ProcessPanel({
  open,
  toggle,
  loading,
  error,
  retry,
  empty,
  processes,
  selected,
  focused,
  change,
  count,
  busy,
  save,
}: {
  open: boolean;
  toggle: () => void;
  loading: boolean;
  error: boolean;
  retry: () => void;
  empty: string;
  processes: Process[];
  selected: Process[];
  focused: boolean;
  change: (keys: string[] | null) => void;
  count: number;
  busy: boolean;
  save: (name?: string) => Promise<boolean>;
}) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("name");
  const [name, setName] = useState<string | null>(null);
  const keys = selected.map((p) => p.key);
  const checked = new Set(keys);
  const select = (next: string[] | null) => {
    setName(null);
    change(next);
  };
  const rows = processes
    .filter((p) => p.name.toLowerCase().includes(search.trim().toLowerCase()))
    .sort(
      (a, b) =>
        (sort === "tables" ? b.members.size - a.members.size : sort === "demand" ? b.demand - a.demand : 0) ||
        a.name.localeCompare(b.name),
    );
  const action = "rounded-sm border px-1.5 py-1 hover:bg-secondary disabled:opacity-50";
  return (
    <section className="bg-card border-b text-[11.5px] flex flex-col max-h-[65%] shrink-0" data-testid="panel-processes">
      <button
        className="flex items-center gap-2 px-3 py-2 font-medium hover:bg-secondary"
        aria-expanded={open}
        onClick={toggle}
        data-testid="button-processes"
      >
        <Network className="w-3.5 h-3.5" /> Processes {focused && <span className="text-primary">({keys.length})</span>}
        <ChevronDown className={`ml-auto w-3 h-3 ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="overflow-y-auto scroll-thin min-h-0">
          {loading ? (
            <p className="p-2">Loading bus matrix…</p>
          ) : error ? (
            <p className="p-2">
              Could not load processes.{" "}
              <button className="underline" onClick={retry}>
                Retry
              </button>
            </p>
          ) : !processes.length ? (
            <p className="p-2 text-muted-foreground">{empty}</p>
          ) : (
            <>
              <div className="px-2 pb-2 space-y-1.5">
                <input
                  className="border rounded-sm bg-background px-2 h-7 w-full"
                  type="search"
                  placeholder="Search processes"
                  aria-label="Search processes"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <label className="flex items-center gap-1 whitespace-nowrap">
                  Sort by{" "}
                  <select
                    className="bg-card border rounded-sm h-6 flex-1 min-w-0"
                    value={sort}
                    onChange={(e) => setSort(e.target.value)}
                  >
                    <option value="name">Name</option>
                    <option value="tables">Table count</option>
                    <option value="demand">Demand served</option>
                  </select>
                </label>
                <div className="flex flex-wrap gap-1">
                  <button className={action} onClick={() => select(processes.map(p => p.key))}>Select all</button>
                  {search.trim() && (
                    <button className={action} disabled={!rows.length} onClick={() => select(rows.map(p => p.key))}
                      title="Replace the selection with just the search results">
                      Only matches ({rows.length})
                    </button>
                  )}
                  <button className={action} onClick={() => select([])}>None</button>
                </div>
              </div>
              {!rows.length && <p className="p-2">No matches.</p>}
              {rows.map((p) => (
                <label
                  key={p.key}
                  className="flex items-start gap-2 px-2 py-1.5 border-t cursor-pointer hover:bg-secondary has-[:checked]:bg-primary/5"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 accent-primary"
                    checked={checked.has(p.key)}
                    onChange={(e) => {
                      select(e.target.checked ? [...keys, p.key] : keys.filter((k) => k !== p.key));
                    }}
                  />
                  <span className="break-words min-w-0">
                    {p.name}
                    <span className="block text-muted-foreground text-[10.5px]">
                      {p.factIds.length} fact{p.factIds.length !== 1 && "s"} · {p.dimensions} dimension{p.dimensions !== 1 && "s"}
                      <br />
                      {p.members.size} tables · {p.demand} demand served
                    </span>
                  </span>
                </label>
              ))}
            </>
          )}
        </div>
      )}
      {focused && (
        <div className="border-t px-2 py-2 space-y-1.5 overflow-auto">
          <div className="flex items-center justify-between gap-1 flex-wrap">
            <span role="status">{count ? `${count} tables · temporary` : "No processes selected"}</span>
            <button
              className="text-primary underline"
              onClick={() => select(null)}
            >
              Show all tables
            </button>
          </div>
          {!count ? null : name == null ? (
            <div className="flex flex-wrap gap-1">
              <button
                className={action}
                disabled={busy}
                onClick={() => save()}
                title="Save these table positions in the current diagram, view or submodel"
              >
                Keep layout
              </button>
              <button className={action} disabled={busy} onClick={() => setName(selected.map((p) => p.name).join(" + "))}>
                Save as view
              </button>
            </div>
          ) : (
            <form
              className="space-y-1"
              onSubmit={async (e) => {
                e.preventDefault();
                if (await save(name.trim())) setName(null);
              }}
            >
              <input
                autoFocus
                aria-label="View name"
                className="border w-full bg-background h-7 px-2"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <button disabled={busy || !name.trim()} className={action}>
                Save view
              </button>{" "}
              <button type="button" onClick={() => setName(null)}>
                Cancel
              </button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
