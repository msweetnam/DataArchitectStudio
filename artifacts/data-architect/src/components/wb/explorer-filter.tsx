import { useDeferredValue, useState } from "react";
import { Search, ListFilter, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Entity, View, Submodel } from "@workspace/api-client-react";

export function useExplorerFilter() {
  const [text, setText] = useState("");
  const [kind, setKind] = useState("");
  const query = useDeferredValue(text).trim().toLowerCase();
  const active = !!(query || kind);
  return {
    text,
    setText,
    kind,
    setKind,
    query,
    active,
    clear() {
      setText("");
      setKind("");
    },
    count(n: number, total: number) {
      return active ? `${n}/${total}` : total;
    },
  };
}
type Filter = ReturnType<typeof useExplorerFilter>;
export const folders = {
  root: "Top level",
  nested: "Nested",
  filled: "With members",
  empty: "Empty",
  picked: "Contains selection",
};
export function matchFolder(
  item: View | Submodel,
  filter: Filter,
  byId: Map<number, Entity>,
  picked: Set<number>,
) {
  const { kind, query } = filter;
  if (
    (kind === "root" && item.parentId != null) ||
    (kind === "nested" && item.parentId == null)
  )
    return false;
  if (
    (kind === "filled" && !item.members.length) ||
    (kind === "empty" && item.members.length)
  )
    return false;
  if (kind === "picked" && !item.members.some((m) => picked.has(m.entityId)))
    return false;
  if (kind === "layer" && !("layer" in item && item.layer)) return false;
  return (
    !query ||
    `${item.name} ${item.definition}`.toLowerCase().includes(query) ||
    item.members.some((m) =>
      byId.get(m.entityId)?.name.toLowerCase().includes(query),
    )
  );
}
export function ExplorerFilter({
  id,
  label,
  hint,
  filter: f,
  options,
  count,
}: {
  id: string;
  label: string;
  hint: string;
  filter: Filter;
  options: Record<string, string>;
  count: number;
}) {
  return (
    <div className="px-2 pb-1.5 text-[11px]">
      <div className="flex items-center gap-1">
        <label
          className="min-w-0 flex-1 flex items-center gap-1 h-6 border rounded-sm bg-background px-1.5 text-muted-foreground focus-within:border-foreground"
          title={hint}
        >
          <Search size={12} className="shrink-0" />
          <input
            type="search"
            aria-label={`Search ${label}`}
            data-testid={
              id === "tables" ? "input-explorer-filter" : `search-${id}`
            }
            className="min-w-0 flex-1 bg-transparent outline-none text-foreground"
            placeholder={hint}
            value={f.text}
            onChange={(e) => f.setText(e.target.value)}
          />
        </label>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={`Filter ${label}`}
            data-testid={`filter-${id}`}
            title={`Filter ${label}`}
            className={`h-6 w-6 grid place-items-center shrink-0 rounded-sm border hover:border-primary ${f.kind ? "bg-primary text-primary-foreground" : "bg-background"}`}
          >
            <ListFilter size={14} />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="max-h-[60vh] overflow-y-auto"
          >
            <DropdownMenuRadioGroup value={f.kind} onValueChange={f.setKind}>
              {Object.entries({ "": `All ${label}`, ...options }).map(
                ([key, name]) => (
                  <DropdownMenuRadioItem
                    key={key}
                    value={key}
                    className="text-xs"
                  >
                    {name}
                  </DropdownMenuRadioItem>
                ),
              )}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {f.kind && (
        <button
          className="mt-1 flex items-center gap-1 bg-secondary rounded-sm px-1.5 py-0.5 hover:text-primary"
          onClick={() => f.setKind("")}
          title="Remove filter"
        >
          {options[f.kind]}
          <X size={11} />
        </button>
      )}
      {f.active && !count && (
        <div className="mt-1 text-muted-foreground" role="status">
          No matches.{" "}
          <button className="underline" onClick={f.clear}>
            Clear
          </button>
        </div>
      )}
    </div>
  );
}
