import { useMemo, useState } from "react";
import { Link, useLocation, useParams, useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  ArrowLeftRight,
  EyeOff,
  Eye,
  Undo2,
  Link2,
  Unlink,
  RotateCcw,
  Loader2,
  CheckCircle2,
  Search,
  X,
} from "lucide-react";
import {
  useCompareDiagram,
  getCompareDiagramQueryKey,
  useSetCompareIgnored,
  useSetComparePair,
  usePullCompareChanges,
  useUndoCompareBatch,
  getGetModelQueryKey,
  getGetDiagramQueryKey,
  getListDiagramChangesQueryKey,
  getListDiagramFindingsQueryKey,
  getListArchitectMessagesQueryKey,
  getListDiagramDecisionsQueryKey,
} from "@workspace/api-client-react";
import type { DiffItem, CompareResult, SyncResult } from "@workspace/api-client-react";
import { Btn } from "@/components/shell";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { apiError } from "@/components/wb/ctx";
import { PushDialog } from "@/components/compare/push-dialog";
import { ago } from "@/lib/text";

type Kind = DiffItem["kind"];
const KINDS: Kind[] = ["entity", "attribute", "constraint", "relationship"];
const KIND_LABEL: Record<Kind, string> = { entity: "Tables", attribute: "Columns", constraint: "Keys & checks", relationship: "Relationships" };

const STATUS: Record<DiffItem["status"], { label: string; cls: string }> = {
  only_logical: { label: "Logical only", cls: "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40" },
  only_physical: { label: "Physical only", cls: "text-primary border-primary/40" },
  changed: { label: "Different", cls: "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/50" },
};

const ORIGIN: Record<DiffItem["origin"], string> = {
  logical: "changed in logical",
  physical: "changed in physical",
  both: "changed on both sides",
  none: "",
};

function sideLabel(s: DiffItem["logical"]) {
  if (!s) return null;
  return s.entityName ? `${s.entityName}.${s.name}` : s.name || s.detail;
}

/** Entity items by their logical / physical id, built once per comparison (large models have many thousands of items). */
type EntityIndex = { L: Map<number, DiffItem>; P: Map<number, DiffItem> };
const entityIndexCache = new WeakMap<CompareResult, EntityIndex>();
function entityIndex(c: CompareResult): EntityIndex {
  let ix = entityIndexCache.get(c);
  if (!ix) {
    ix = { L: new Map(), P: new Map() };
    for (const x of c.items) {
      if (x.kind !== "entity") continue;
      if (x.logical && !ix.L.has(x.logical.id)) ix.L.set(x.logical.id, x);
      if (x.physical && !ix.P.has(x.physical.id)) ix.P.set(x.physical.id, x);
    }
    entityIndexCache.set(c, ix);
  }
  return ix;
}

function groupOf(i: DiffItem, c: CompareResult): string {
  if (i.kind === "relationship") return "Relationships";
  if (i.kind === "entity") return sideLabel(i.logical) && sideLabel(i.physical) ? `${i.logical!.name} ↔ ${i.physical!.name}` : (i.logical?.name ?? i.physical!.name);
  const ix = entityIndex(c);
  const ent = (i.logicalEntityId ? ix.L.get(i.logicalEntityId) : undefined) ?? (i.physicalEntityId ? ix.P.get(i.physicalEntityId) : undefined);
  if (ent) return groupOf(ent, c);
  const l = i.logical?.entityName;
  const p = i.physical?.entityName;
  return l && p && l !== p ? `${l} ↔ ${p}` : (l ?? p ?? "Other");
}

export default function ComparePage() {
  const { modelId: m, diagramId: dId } = useParams<{ modelId: string; diagramId: string }>();
  const modelId = Number(m);
  const diagramId = Number(dId);
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useCompareDiagram(diagramId, { query: { queryKey: getCompareDiagramQueryKey(diagramId), retry: false } });
  const ignore = useSetCompareIgnored();
  const pair = useSetComparePair();
  const pull = usePullCompareChanges();
  const undo = useUndoCompareBatch();

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showExpected, setShowExpected] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [kinds, setKinds] = useState<Set<Kind>>(new Set(KINDS));
  const [search, setSearch] = useState("");
  const [pushOpen, setPushOpen] = useState(false);
  const [pullOpen, setPullOpen] = useState(false);
  const [lastBatch, setLastBatch] = useState<{ label: string; changeIds: number[] } | null>(null);

  const data = q.data;
  const items = data?.items ?? [];

  // ?pe=<physical table id> or ?le=<logical table id>: show only differences touching that table
  const [location, nav] = useLocation();
  const params = new URLSearchParams(useSearch());
  const scope = params.get("pe") ? { side: "physical" as const, id: Number(params.get("pe")) } : params.get("le") ? { side: "logical" as const, id: Number(params.get("le")) } : null;
  const inScope = (i: DiffItem) => !scope || (scope.side === "physical" ? i.physicalEntityId : i.logicalEntityId) === scope.id;
  const scopeName = useMemo(() => {
    if (!scope) return null;
    const ent = items.find((i) => i.kind === "entity" && i[scope.side]?.id === scope.id);
    if (ent) return groupOf(ent, data!);
    const any = items.find((i) => inScope(i) && i[scope.side]?.entityName);
    return any?.[scope.side]?.entityName ?? `table #${scope.id}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, scope?.side, scope?.id]);
  const isReal = (i: DiffItem) => !i.expected && !i.ignored;
  const counts = useMemo(() => {
    const real = items.filter(isReal);
    return {
      real: real.length,
      fromLogical: real.filter((i) => i.origin === "logical" || i.origin === "both").length,
      fromPhysical: real.filter((i) => i.origin === "physical").length,
      expected: items.filter((i) => i.expected && !i.ignored).length,
      ignored: items.filter((i) => i.ignored).length,
    };
  }, [items]);

  const visible = useMemo(() => {
    const s = search.trim().toLowerCase();
    return items.filter(
      (i) =>
        inScope(i) &&
        kinds.has(i.kind) &&
        (i.ignored ? showIgnored : showExpected || !i.expected) &&
        (!s || `${sideLabel(i.logical) ?? ""} ${sideLabel(i.physical) ?? ""}`.toLowerCase().includes(s)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, kinds, showExpected, showIgnored, search, scope?.side, scope?.id]);

  const groups = useMemo(() => {
    if (!data) return [];
    const map = new Map<string, DiffItem[]>();
    for (const i of visible) {
      const g = groupOf(i, data);
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(i);
    }
    return [...map.entries()].sort((a, b) => (a[0] === "Relationships" ? 1 : b[0] === "Relationships" ? -1 : a[0].localeCompare(b[0])));
  }, [visible, data]);

  // unmatched objects by kind, side and table, so each row finds its pairing candidates without scanning every item
  const unmatched = useMemo(() => {
    const m = new Map<string, DiffItem[]>();
    for (const x of items) {
      if (x.status !== "only_logical" && x.status !== "only_physical") continue;
      const keys = [`${x.kind}:${x.status}:*`, `${x.kind}:${x.status}:L${x.logicalEntityId ?? ""}`, `${x.kind}:${x.status}:P${x.physicalEntityId ?? ""}`];
      for (const k of keys) {
        const l = m.get(k);
        if (l) l.push(x);
        else m.set(k, [x]);
      }
    }
    return m;
  }, [items]);
  // the list grows as the user scrolls, so thousands of differences do not render at once
  const [shownGroups, setShownGroups] = useState(80);

  const sel = items.filter((i) => selected.has(i.key));
  const selKeys = sel.map((i) => i.key);

  const refresh = (r?: SyncResult) => {
    qc.invalidateQueries({ queryKey: getCompareDiagramQueryKey(diagramId) });
    qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
    for (const id of [diagramId, data?.logicalDiagramId].filter((x): x is number => !!x)) {
      qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(id) });
      qc.invalidateQueries({ queryKey: getListDiagramChangesQueryKey(id) });
      qc.invalidateQueries({ queryKey: getListDiagramFindingsQueryKey(id) });
    }
    if (r) {
      qc.invalidateQueries({ queryKey: getListArchitectMessagesQueryKey(diagramId) });
      qc.invalidateQueries({ queryKey: getListDiagramDecisionsQueryKey(diagramId) });
    }
  };
  const onCompareData = (c: CompareResult) => qc.setQueryData(getCompareDiagramQueryKey(diagramId), c);
  const showError = (title: string) => (e: unknown) => toast({ title, description: apiError(e), variant: "destructive" });

  const finished = (label: string) => (r: SyncResult) => {
    setSelected(new Set());
    refresh(r);
    if (r.changes.length) setLastBatch({ label, changeIds: r.changes.map((c) => c.id) });
    toast({
      title: `${label}: ${r.changes.length} change${r.changes.length === 1 ? "" : "s"}`,
      description: r.errors.length ? `Some items were skipped: ${r.errors.join("; ")}` : "Use Undo in the banner to revert this batch.",
      variant: r.errors.length ? "destructive" : undefined,
    });
  };

  const doIgnore = (keys: string[], ignored: boolean) =>
    ignore.mutate(
      { diagramId, data: { keys, ignored } },
      {
        onSuccess: (c) => {
          onCompareData(c);
          setSelected(new Set());
          qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
          qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
        },
        onError: showError("Could not update ignored differences"),
      },
    );
  const doPair = (kind: "entity" | "attribute" | "constraint", logicalId: number, physicalId: number, action: "pair" | "unpair" | "reset") =>
    pair.mutate(
      { diagramId, data: { kind, logicalId, physicalId, action } },
      {
        onSuccess: (c) => {
          onCompareData(c);
          qc.invalidateQueries({ queryKey: getGetModelQueryKey(modelId) });
          qc.invalidateQueries({ queryKey: getGetDiagramQueryKey(diagramId) });
        },
        onError: showError("Could not change the pairing"),
      },
    );
  const doPull = () =>
    pull.mutate({ diagramId, data: { keys: selKeys } }, { onSuccess: finished("Pulled to logical"), onError: showError("Pull failed") });
  const doUndo = () => {
    if (!lastBatch) return;
    undo.mutate(
      { diagramId, data: { changeIds: lastBatch.changeIds } },
      {
        onSuccess: (r) => {
          setLastBatch(null);
          refresh(r);
          toast({ title: `Undid ${lastBatch.label.toLowerCase()}`, description: r.errors.join("; ") || undefined });
        },
        onError: showError("Undo failed"),
      },
    );
  };

  if (q.isError) {
    return (
      <div className="p-8 max-w-xl">
        <p className="text-[13px] text-destructive mb-3" data-testid="text-compare-error">{apiError(q.error, "The comparison could not be loaded.")}</p>
        <Link href={`/models/${modelId}/diagrams/${diagramId}`} className="text-[12.5px] text-primary hover:underline">Back to the diagram</Link>
      </div>
    );
  }

  const allVisibleSelected = visible.length > 0 && visible.every((i) => selected.has(i.key));
  const pullDeletes = sel.filter((i) => i.status === "only_logical").length;

  return (
    <div className="h-full flex flex-col">
      {/* header */}
      <header className="border-b bg-card/60 px-6 pt-5 pb-4 shrink-0">
        <Link href={`/models/${modelId}/diagrams/${scope?.side === "logical" && data ? data.logicalDiagramId : diagramId}`} className="inline-flex items-center gap-1 text-[11.5px] text-muted-foreground hover:text-foreground mb-2" data-testid="link-back-diagram">
          <ArrowLeft className="w-3 h-3" /> Back to diagram
        </Link>
        <div className="flex items-end justify-between gap-6">
          <div className="min-w-0">
            <div className="eyebrow mb-1">Compare &amp; merge</div>
            {data ? (
              <h1 className="font-cond text-[24px] leading-none font-semibold tracking-tight flex items-center gap-2.5 min-w-0" data-testid="text-compare-title">
                <span className="truncate">{data.logicalName}</span>
                <ArrowLeftRight className="w-4 h-4 text-muted-foreground shrink-0" />
                <span className="truncate text-primary">{data.physicalName}</span>
              </h1>
            ) : (
              <Skeleton className="h-6 w-80" />
            )}
            {data && <div className="mt-1.5 text-[11.5px] text-muted-foreground">{data.targetName} · last converted or synced {ago(data.lastSyncedAt)}</div>}
          </div>
          {data && (
            <div className="flex items-stretch border rounded-sm divide-x bg-card text-center shrink-0" data-testid="compare-counts">
              <Stat n={counts.real} label="to resolve" strong />
              <Stat n={counts.fromLogical} label="from logical" />
              <Stat n={counts.fromPhysical} label="from physical" />
              <Stat n={counts.expected} label="by design" muted />
              <Stat n={counts.ignored} label="ignored" muted />
            </div>
          )}
        </div>
      </header>

      {lastBatch && (
        <div className="flex items-center gap-3 px-6 py-2 border-b bg-[hsl(var(--teal))]/8 text-[12px] shrink-0" data-testid="banner-last-batch">
          <CheckCircle2 className="w-4 h-4 text-[hsl(var(--teal))]" />
          <span>{lastBatch.label}: {lastBatch.changeIds.length} change{lastBatch.changeIds.length === 1 ? "" : "s"} applied.</span>
          <Btn variant="outline" onClick={doUndo} disabled={undo.isPending} data-testid="button-undo-batch">
            {undo.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Undo2 className="w-3.5 h-3.5" />} Undo
          </Btn>
          <button onClick={() => setLastBatch(null)} className="ml-auto text-muted-foreground hover:text-foreground text-[11px]">Dismiss</button>
        </div>
      )}

      {/* filters */}
      <div className="flex items-center gap-2 px-6 py-2 border-b shrink-0 bg-background">
        <Checkbox
          checked={allVisibleSelected}
          onCheckedChange={(c) => setSelected(c ? new Set(visible.map((i) => i.key)) : new Set())}
          aria-label="Select all"
          data-testid="checkbox-select-all"
        />
        <div className="flex items-center gap-1 ml-2">
          {KINDS.map((k) => (
            <button
              key={k}
              onClick={() => setKinds((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; })}
              className={`h-6 px-2 text-[11px] border rounded-sm ${kinds.has(k) ? "bg-secondary border-border font-medium" : "border-transparent text-muted-foreground"}`}
              data-testid={`filter-kind-${k}`}
            >
              {KIND_LABEL[k]}
            </button>
          ))}
        </div>
        <span className="w-px h-4 bg-border mx-1" />
        <label className="flex items-center gap-1.5 text-[11.5px] cursor-pointer">
          <Checkbox checked={showExpected} onCheckedChange={(c) => setShowExpected(!!c)} data-testid="toggle-show-expected" /> Show by-design differences
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] cursor-pointer ml-2">
          <Checkbox checked={showIgnored} onCheckedChange={(c) => setShowIgnored(!!c)} data-testid="toggle-show-ignored" /> Show ignored
        </label>
        {scope && (
          <span className="ml-auto inline-flex items-center gap-1 h-6 pl-2 pr-1 text-[11px] border border-[hsl(var(--amber))]/50 rounded-sm bg-[hsl(var(--amber))]/8" data-testid="chip-compare-scope">
            <span className="text-muted-foreground">Table:</span>
            <span className="font-mono font-medium">{scopeName}</span>
            <button onClick={() => nav(location)} title="Show all tables" aria-label="Show all tables" className="h-4 w-4 inline-flex items-center justify-center rounded-sm text-muted-foreground hover:text-foreground hover:bg-secondary" data-testid="button-clear-scope">
              <X className="w-3 h-3" />
            </button>
          </span>
        )}
        <div className={`${scope ? "ml-2" : "ml-auto"} relative`}>
          <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Filter by name" className="h-7 w-52 pl-7 pr-2 text-[12px] border rounded-sm bg-card outline-none focus:border-primary" data-testid="input-compare-search" />
        </div>
      </div>

      {/* list */}
      <div
        className="flex-1 min-h-0 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollTop + el.clientHeight > el.scrollHeight - 600 && shownGroups < groups.length) setShownGroups((n) => n + 80);
        }}
        data-testid="compare-scroll"
      >
        {q.isLoading && (
          <div className="p-6 space-y-2">
            {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 w-full" />)}
          </div>
        )}
        {data && groups.length === 0 && (
          <div className="py-16 text-center" data-testid="text-in-sync">
            <CheckCircle2 className="w-8 h-8 mx-auto text-[hsl(var(--teal))] mb-2" />
            <div className="font-cond text-[17px] font-semibold">Nothing to resolve{scope ? ` for ${scopeName}` : ""}</div>
            <p className="text-[12.5px] text-muted-foreground mt-1">
              {counts.expected ? `${counts.expected} by-design differences are hidden. ` : ""}The logical and physical models agree.
            </p>
          </div>
        )}
        {data && groups.length > 0 && (
          <table className="w-full text-[12px]">
            <thead className="sticky top-0 bg-background z-10">
              <tr className="text-left border-b">
                <th className="w-10" />
                <th className="py-1.5 pr-3 eyebrow font-normal w-[110px]">Status</th>
                <th className="py-1.5 pr-3 eyebrow font-normal">Logical</th>
                <th className="py-1.5 pr-3 eyebrow font-normal">Physical</th>
                <th className="py-1.5 pr-6 eyebrow font-normal w-[230px] text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {groups.slice(0, shownGroups).map(([g, list]) => (
                <GroupRows
                  key={g}
                  name={g}
                  list={list}
                  all={unmatched}
                  selected={selected}
                  toggle={(k, on) => setSelected((s) => { const n = new Set(s); if (on) n.add(k); else n.delete(k); return n; })}
                  onIgnore={doIgnore}
                  onPair={doPair}
                  busy={ignore.isPending || pair.isPending}
                />
              ))}
            </tbody>
          </table>
        )}
        {data && groups.length > shownGroups && (
          <button className="w-full py-2 text-[11.5px] text-muted-foreground hover:text-primary" onClick={() => setShownGroups((n) => n + 400)} data-testid="button-compare-more">
            {groups.length - shownGroups} more tables with differences… (scroll or click)
          </button>
        )}
      </div>

      {/* action bar */}
      <div className="h-12 shrink-0 border-t bg-card/70 flex items-center gap-2 px-6">
        <span className="text-[12px] text-muted-foreground" data-testid="text-selected-count">{sel.length ? `${sel.length} selected` : "Select differences to push, pull or ignore"}</span>
        <div className="ml-auto flex items-center gap-2">
          <Btn variant="outline" disabled={!sel.length || ignore.isPending} onClick={() => doIgnore(selKeys, !sel.every((i) => i.ignored))} data-testid="button-ignore-selected">
            {sel.length && sel.every((i) => i.ignored) ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            {sel.length && sel.every((i) => i.ignored) ? "Stop ignoring" : "Ignore"}
          </Btn>
          <Btn variant="outline" disabled={!sel.length || pull.isPending} onClick={() => setPullOpen(true)} data-testid="button-pull">
            {pull.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowLeft className="w-3.5 h-3.5" />} Pull to logical
          </Btn>
          <Btn variant="primary" disabled={!sel.length} onClick={() => setPushOpen(true)} data-testid="button-push">
            Push to physical <ArrowRight className="w-3.5 h-3.5" />
          </Btn>
        </div>
      </div>

      <PushDialog
        diagramId={diagramId}
        keys={selKeys}
        targetName={data?.targetName ?? null}
        open={pushOpen}
        onOpenChange={setPushOpen}
        onApplied={finished("Pushed to physical")}
      />
      <AlertDialog open={pullOpen} onOpenChange={setPullOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="font-cond">Pull {sel.length} difference{sel.length === 1 ? "" : "s"} into the logical model?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="text-[12.5px] space-y-1.5">
                <p>The logical model takes the physical values. Names are converted to the logical naming style and types are mapped back to logical types.</p>
                {pullDeletes > 0 && (
                  <p className="text-destructive">{pullDeletes} selected item{pullDeletes === 1 ? " exists" : "s exist"} only in the logical model and will be deleted from it.</p>
                )}
                <p>You can undo the whole batch afterwards.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={doPull} data-testid="button-confirm-pull">Pull to logical</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function Stat({ n, label, strong, muted }: { n: number; label: string; strong?: boolean; muted?: boolean }) {
  return (
    <div className="px-3 py-1.5 min-w-[74px]">
      <div className={`font-cond text-[19px] leading-none font-semibold ${strong && n ? "text-primary" : muted ? "text-muted-foreground" : ""}`}>{n}</div>
      <div className="font-mono text-[9px] uppercase tracking-wider text-muted-foreground mt-1">{label}</div>
    </div>
  );
}

function GroupRows({
  name,
  list,
  all,
  selected,
  toggle,
  onIgnore,
  onPair,
  busy,
}: {
  name: string;
  list: DiffItem[];
  all: Map<string, DiffItem[]>;
  selected: Set<string>;
  toggle: (key: string, on: boolean) => void;
  onIgnore: (keys: string[], ignored: boolean) => void;
  onPair: (kind: "entity" | "attribute" | "constraint", l: number, p: number, action: "pair" | "unpair" | "reset") => void;
  busy: boolean;
}) {
  return (
    <>
      <tr className="bg-secondary/40 border-b">
        <td />
        <td colSpan={4} className="py-1 font-cond font-semibold text-[12.5px]">{name}</td>
      </tr>
      {list.map((i) => (
        <ItemRow key={i.key} item={i} all={all} checked={selected.has(i.key)} toggle={toggle} onIgnore={onIgnore} onPair={onPair} busy={busy} />
      ))}
    </>
  );
}

function ItemRow({
  item: i,
  all,
  checked,
  toggle,
  onIgnore,
  onPair,
  busy,
}: {
  item: DiffItem;
  all: Map<string, DiffItem[]>;
  checked: boolean;
  toggle: (key: string, on: boolean) => void;
  onIgnore: (keys: string[], ignored: boolean) => void;
  onPair: (kind: "entity" | "attribute" | "constraint", l: number, p: number, action: "pair" | "unpair" | "reset") => void;
  busy: boolean;
}) {
  const st = STATUS[i.status];
  const pairable = i.kind !== "relationship";
  const kind = i.kind as "entity" | "attribute" | "constraint";
  // candidates to pair with: unmatched objects of the same kind on the other side (same table for columns/keys)
  const other = i.status === "only_logical" ? "only_physical" : "only_logical";
  const candidates = pairable && i.status !== "changed"
    ? (all.get(i.kind === "entity" ? `${i.kind}:${other}:*` : i.status === "only_logical" ? `${i.kind}:${other}:P${i.physicalEntityId ?? ""}` : `${i.kind}:${other}:L${i.logicalEntityId ?? ""}`) ?? [])
    : [];
  const dim = i.expected || i.ignored;
  const note = i.ignored ? "Ignored" : i.expected ? (i.expectedReason ?? "By design") : ORIGIN[i.origin];
  return (
    <>
    <tr className={`border-b align-top ${dim ? "text-muted-foreground" : ""} ${checked ? "bg-primary/5" : ""}`} data-testid={`row-diff-${i.key}`}>
      <td className="pl-6 py-2">
        <Checkbox checked={checked} onCheckedChange={(c) => toggle(i.key, !!c)} data-testid={`checkbox-diff-${i.key}`} />
      </td>
      <td className="py-2 pr-3">
        <span className={`inline-block font-mono text-[9.5px] uppercase tracking-wider border px-1.5 rounded-[2px] ${st.cls}`}>{st.label}</span>
        <div className="font-mono text-[9.5px] uppercase tracking-wider text-muted-foreground mt-1">{i.kind}</div>
      </td>
      <td className="py-2 pr-3">
        <SideCell side={i.logical} />
      </td>
      <td className="py-2 pr-3">
        <SideCell side={i.physical} />
      </td>
      <td className="py-2 pr-6 text-right">
        <div className="flex items-center justify-end gap-1">
          {pairable && i.matchedBy === "pair" && i.logical && i.physical && (
            <IconBtn title="Return to automatic matching" onClick={() => onPair(kind, i.logical!.id, i.physical!.id, "reset")} disabled={busy} testId={`button-reset-pair-${i.key}`}>
              <RotateCcw className="w-3.5 h-3.5" />
            </IconBtn>
          )}
          {pairable && i.status === "changed" && i.matchedBy !== "pair" && i.logical && i.physical && (
            <IconBtn title="These are not the same object — unpair them" onClick={() => onPair(kind, i.logical!.id, i.physical!.id, "unpair")} disabled={busy} testId={`button-unpair-${i.key}`}>
              <Unlink className="w-3.5 h-3.5" />
            </IconBtn>
          )}
          {candidates.length > 0 && (
            <Select
              onValueChange={(v) => {
                const other = candidates.find((x) => x.key === v)!;
                const l = i.logical?.id ?? other.logical!.id;
                const p = i.physical?.id ?? other.physical!.id;
                onPair(kind, l, p, "pair");
              }}
            >
              <SelectTrigger className="h-6 w-auto gap-1 px-1.5 text-[11px] border-dashed" data-testid={`select-pair-${i.key}`} title="Pair with an object on the other side">
                <Link2 className="w-3.5 h-3.5" />
                <SelectValue placeholder="Pair" />
              </SelectTrigger>
              <SelectContent>
                {candidates.map((x) => (
                  <SelectItem key={x.key} value={x.key} className="text-[12px]">{sideLabel(x.logical ?? x.physical)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <IconBtn title={i.ignored ? "Stop ignoring" : "Ignore this difference"} onClick={() => onIgnore([i.key], !i.ignored)} disabled={busy} testId={`button-ignore-${i.key}`}>
            {i.ignored ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          </IconBtn>
        </div>
      </td>
    </tr>
    {(i.props.length > 0 || note) && (
      <tr className={`border-b ${checked ? "bg-primary/5" : ""} ${dim ? "text-muted-foreground" : ""}`}>
        <td />
        <td className="pb-2 pr-3 align-top">
          {note && (
            <span className={`text-[10.5px] ${!dim && i.origin === "physical" ? "text-primary" : !dim ? "text-[hsl(var(--teal))]" : ""}`} data-testid={`text-note-${i.key}`}>{note}</span>
          )}
        </td>
        <td colSpan={2} className="pb-2 pr-3">
          {i.props.length > 0 && (
            <div className="grid grid-cols-2 gap-x-3 font-mono text-[11px]">
              {i.props.map((p) => (
                <PropRow key={p.prop} prop={p} />
              ))}
            </div>
          )}
        </td>
        <td />
      </tr>
    )}
    </>
  );
}

function PropRow({ prop: p }: { prop: DiffItem["props"][number] }) {
  const cls = p.expected ? "text-muted-foreground" : "";
  const mark = (side: "logical" | "physical") =>
    !p.expected && (p.changedOn === side || p.changedOn === "both") ? "border-l-2 border-[hsl(var(--amber))] pl-1.5" : "pl-2";
  return (
    <>
      <div className={`${cls} ${mark("logical")} truncate`} title={p.logical ?? ""}>
        <span className="text-muted-foreground">{p.label}:</span> {p.logical ?? "—"}
      </div>
      <div className={`${cls} ${mark("physical")} truncate`} title={p.physical ?? ""}>
        <span className="text-muted-foreground">{p.label}:</span> {p.physical ?? "—"}
        {p.expected && <span className="ml-1.5 text-[9.5px] uppercase tracking-wider">ok</span>}
      </div>
    </>
  );
}

function SideCell({ side }: { side: DiffItem["logical"] }) {
  if (!side) return <span className="text-muted-foreground/60 italic">—</span>;
  return (
    <div className="min-w-0">
      <div className="font-mono text-[12px] truncate">{sideLabel(side)}</div>
      <div className="text-[11px] text-muted-foreground truncate">{side.detail}</div>
    </div>
  );
}

function IconBtn({ children, title, onClick, disabled, testId }: { children: React.ReactNode; title: string; onClick: () => void; disabled?: boolean; testId: string }) {
  return (
    <button title={title} aria-label={title} onClick={onClick} disabled={disabled} className="h-6 w-6 inline-flex items-center justify-center rounded-sm text-muted-foreground hover:text-foreground hover:bg-secondary disabled:opacity-40" data-testid={testId}>
      {children}
    </button>
  );
}

