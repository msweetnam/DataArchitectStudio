import { APP_VERSION } from "@/version";
import type { ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { LayoutGrid, FilePlus2, Cpu, SlidersHorizontal } from "lucide-react";
import { useHealthCheck } from "@workspace/api-client-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const NAV = [
  { href: "/", label: "Workspace", icon: LayoutGrid, match: (p: string) => p === "/" || (p.startsWith("/models/") && p !== "/models/new") },
  { href: "/models/new", label: "New model", icon: FilePlus2, match: (p: string) => p === "/models/new" },
  { href: "/targets", label: "Architects", icon: Cpu, match: (p: string) => p.startsWith("/targets") },
  { href: "/settings", label: "AI provider", icon: SlidersHorizontal, match: (p: string) => p.startsWith("/settings") },
];

export function Shell({ children }: { children: ReactNode }) {
  const [loc] = useLocation();
  const health = useHealthCheck({ query: { refetchInterval: 30000, queryKey: ["/api/healthz"] } });
  const up = health.data?.status === "ok" || (!!health.data && !health.isError);
  return (
    <div className="flex h-[100dvh] w-full overflow-hidden">
      <nav className="w-12 shrink-0 bg-sidebar text-sidebar-foreground flex flex-col items-center py-2 gap-1 border-r border-sidebar-border">
        <Link href="/" className="mb-3 mt-1 grid place-items-center w-8 h-8" data-testid="link-home-logo">
          <svg viewBox="0 0 32 32" className="w-7 h-7">
            <rect x="3" y="5" width="12" height="9" fill="none" stroke="hsl(var(--sidebar-primary))" strokeWidth="2" />
            <rect x="17" y="18" width="12" height="9" fill="hsl(var(--sidebar-primary))" />
            <path d="M15 9.5h5v8.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M17 15l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </Link>
        {NAV.map((n) => {
          const active = n.match(loc);
          return (
            <Tooltip key={n.href}>
              <TooltipTrigger asChild>
                <Link
                  href={n.href}
                  data-testid={`link-nav-${n.label.toLowerCase().replace(/\s/g, "-")}`}
                  className={`relative grid place-items-center w-9 h-9 rounded-sm transition-colors ${active ? "bg-sidebar-accent text-white" : "text-sidebar-foreground/60 hover:text-white hover:bg-sidebar-accent/60"}`}
                >
                  {active && <span className="absolute -left-[6px] top-1.5 bottom-1.5 w-[3px] bg-sidebar-primary" />}
                  <n.icon className="w-[17px] h-[17px]" strokeWidth={1.75} />
                </Link>
              </TooltipTrigger>
              <TooltipContent side="right">{n.label}</TooltipContent>
            </Tooltip>
          );
        })}
        <span title={up ? "API online" : "API unreachable"} data-testid="status-api" className={`mt-auto mb-2 w-1.5 h-1.5 rounded-full ${up ? "bg-[hsl(152_45%_45%)]" : "bg-sidebar-primary pulse-dot"}`} />
        <div className="font-mono text-[9px] tracking-widest text-sidebar-foreground/40 [writing-mode:vertical-rl] rotate-180 pb-2">
          DATA ARCHITECT STUDIO <span className="text-sidebar-foreground/70" data-testid="text-app-version">v{APP_VERSION}</span>
        </div>
      </nav>
      <main className="flex-1 min-w-0 h-full overflow-hidden">{children}</main>
    </div>
  );
}

export function PageHeader({ eyebrow, title, children }: { eyebrow: string; title: ReactNode; children?: ReactNode }) {
  return (
    <header className="flex items-end justify-between gap-4 border-b px-6 pt-6 pb-4 bg-card/60">
      <div className="min-w-0">
        <div className="eyebrow mb-1">{eyebrow}</div>
        <h1 className="font-cond text-[26px] leading-none font-semibold tracking-tight truncate">{title}</h1>
      </div>
      <div className="flex items-center gap-2 shrink-0">{children}</div>
    </header>
  );
}

export function Btn({
  children,
  variant = "ghost",
  className = "",
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "outline" | "danger" }) {
  const v = {
    primary: "bg-primary text-primary-foreground hover:bg-primary/90 border border-primary",
    ghost: "hover:bg-secondary text-foreground/80 hover:text-foreground border border-transparent",
    outline: "border bg-card hover:bg-secondary",
    danger: "border border-destructive/40 text-destructive hover:bg-destructive hover:text-destructive-foreground",
  }[variant];
  return (
    <button
      {...rest}
      className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-sm text-[12px] font-medium transition-colors disabled:opacity-40 disabled:pointer-events-none ${v} ${className}`}
    >
      {children}
    </button>
  );
}
