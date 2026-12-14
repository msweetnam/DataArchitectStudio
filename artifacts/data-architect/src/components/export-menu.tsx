import { useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { generateDiagramOutput, useListTargets, getListTargetsQueryKey } from "@workspace/api-client-react";
import type { OutputFormat } from "@workspace/api-client-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { apiError } from "@/components/wb/ctx";
import { NOSQL_FORMAT } from "@/components/design/nosql";

const LOGICAL_FORMATS: OutputFormat[] = [{ id: "generic-ddl", label: "ANSI SQL DDL", language: "sql" }];

/**
 * Formats a diagram can be exported in: the target's formats for a physical diagram, ANSI DDL for a logical one, and
 * the logical description (JSON) for a logical model designed as time series, document or key-value.
 */
export function useExportFormats(kind: string, targetId: string | null | undefined, designStyle?: string | null): OutputFormat[] {
  const targets = useListTargets({ query: { queryKey: getListTargetsQueryKey(), enabled: kind === "physical", staleTime: 5 * 60_000 } });
  if (kind !== "physical") return designStyle && NOSQL_FORMAT[designStyle] ? [NOSQL_FORMAT[designStyle]] : LOGICAL_FORMATS;
  return targets.data?.find((t) => t.id === targetId)?.outputFormats ?? [];
}

function save(fileName: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Scope = { label: string; submodelId?: number; viewId?: number };
type Subset = { submodelId?: number; viewId?: number } | undefined;

/**
 * Export button with a format choice. Downloads the diagram's DDL (or notebook) in the chosen format.
 * With a submodel or view scope, the menu offers its tables first and the whole diagram second.
 */
export function ExportMenu({
  diagramId,
  kind,
  targetId,
  designStyle,
  scope,
  variant = "toolbar",
  disabled,
}: {
  diagramId: number;
  kind: string;
  targetId: string | null | undefined;
  designStyle?: string | null;
  scope?: Scope | null;
  variant?: "toolbar" | "row";
  disabled?: boolean;
}) {
  const formats = useExportFormats(kind, targetId, designStyle);
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const run = (format: string, subset: Subset) => {
    setBusy(true);
    generateDiagramOutput(diagramId, format, subset)
      .then((o) => save(o.fileName, o.content))
      .catch((err) => toast({ title: "Export failed", description: apiError(err, "The export could not be generated."), variant: "destructive" }))
      .finally(() => setBusy(false));
  };
  const items = (subset: Subset, prefix: string) =>
    formats.map((f) => (
      <DropdownMenuItem key={`${prefix}-${f.id}`} onSelect={() => run(f.id, subset)} data-testid={`menu-export-${prefix}-${f.id}`} className="text-[12px]">
        {f.label}
        <span className="ml-auto pl-4 font-mono text-[10px] text-muted-foreground">.{f.language === "python" ? "py" : f.language}</span>
      </DropdownMenuItem>
    ));
  const trigger =
    variant === "toolbar" ? (
      <button disabled={disabled || busy} title="Export DDL" data-testid="button-export" className="h-6 px-1.5 rounded-[2px] flex items-center gap-1 text-[11.5px] text-foreground/80 hover:bg-secondary hover:text-foreground disabled:opacity-35">
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}Export
      </button>
    ) : (
      <button
        disabled={disabled || busy}
        title="Export DDL"
        data-testid={`button-export-${diagramId}`}
        className="inline-flex items-center gap-1 font-mono text-[9.5px] uppercase tracking-wider border rounded-[2px] px-1.5 hover:border-foreground disabled:opacity-50"
      >
        {busy ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <Download className="w-2.5 h-2.5" />} Export
      </button>
    );
  return (
    // Keeps clicks (also from the menu, which renders elsewhere) from reaching a surrounding link.
    <span className="contents" onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[220px]">
          {scope?.submodelId || scope?.viewId ? (
            <>
              <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">{scope.label}</DropdownMenuLabel>
              {items(scope.submodelId ? { submodelId: scope.submodelId } : { viewId: scope.viewId }, "sub")}
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">Whole diagram</DropdownMenuLabel>
              {items(undefined, "all")}
            </>
          ) : (
            <>
              <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">{scope?.label ?? "Export as"}</DropdownMenuLabel>
              {formats.length ? items(undefined, "all") : <div className="px-2 py-1.5 text-[12px] text-muted-foreground">Loading formats…</div>}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
