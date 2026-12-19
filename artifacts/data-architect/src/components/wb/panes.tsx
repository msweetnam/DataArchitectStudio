import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type PointerEvent,
} from "react";
import {
  AppWindow,
  BookOpen,
  ChevronDown,
  ChevronRight,
  PictureInPicture2,
  Dock,
  GripVertical,
  Maximize2,
  MessageSquare,
  Minimize2,
  Network,
  PanelLeft,
  PanelRight,
  X,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
} from "@/components/ui/dropdown-menu";

const names = {
  processes: "Processes",
  explorer: "Model explorer",
  properties: "Properties",
  chat: "AI chat",
  decisions: "Decisions",
};
type Id = keyof typeof names;
const left: Id[] = ["processes", "explorer"];
const right: Id[] = ["properties", "chat", "decisions"];
const icons = {
  processes: Network,
  explorer: PanelLeft,
  properties: AppWindow,
  chat: MessageSquare,
  decisions: BookOpen,
};
type Box = { x: number; y: number; width: number; height: number };
type Pane = { hidden?: boolean; collapsed?: boolean; box?: Box };
type State = Record<Id, Pane>;
const defaults: State = {
  processes: { collapsed: true },
  explorer: {},
  properties: {},
  chat: {},
  decisions: { collapsed: true },
};
export function usePanes() {
  const [state, set] = useState(defaults);
  const [max, maximize] = useState<Id | null>(null);
  const [front, raise] = useState<Id | null>(null);
  const [resetKey, reset] = useState(0);
  function update(id: Id, patch: Pane) {
    set((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
    if (patch.hidden || patch.collapsed) maximize((m) => (m === id ? null : m));
  }
  function show(id: Id) {
    update(id, { hidden: false, collapsed: false });
    maximize((m) => (m === id ? m : null));
    raise(id);
  }
  const open = (id: Id) => !state[id].hidden && !state[id].collapsed;
  return {
    state,
    update,
    show,
    open,
    max,
    maximize,
    front,
    raise,
    resetKey,
    restore() {
      set(defaults);
      maximize(null);
      reset((k) => k + 1);
    },
  };
}
type Panes = ReturnType<typeof usePanes>;

export function PaneMenu({ panes: p }: { panes: Panes }) {
  function group(ids: Id[], hide: boolean) {
    p.maximize(null);
    for (const id of ids)
      p.update(
        id,
        hide ? { hidden: true } : { hidden: false, collapsed: false },
      );
  }
  return (
    <div className="flex items-center gap-0.5 shrink-0">
      {[left, right].map((ids, i) => {
        const visible = ids.some((id) => !p.state[id].hidden);
        const label = `${visible ? "Hide" : "Show"} ${i ? "right" : "left"} panes`;
        const Icon = i ? PanelRight : PanelLeft;
        return (
          <button
            key={i}
            title={label}
            aria-label={label}
            onClick={() => group(ids, visible)}
            className={`p-1 rounded-sm hover:bg-secondary ${visible ? "" : "text-muted-foreground"}`}
          >
            <Icon size={15} />
          </button>
        );
      })}
      <DropdownMenu>
        <DropdownMenuTrigger
          className="flex items-center gap-1 px-1.5 h-6 hover:bg-secondary rounded-sm text-xs"
          data-testid="menu-panes"
        >
          Panes <ChevronDown size={12} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {[...left, ...right].map((id) => (
            <DropdownMenuCheckboxItem
              key={id}
              checked={!p.state[id].hidden}
              onCheckedChange={(v) =>
                v ? p.show(id) : p.update(id, { hidden: true })
              }
            >
              {names[id]}
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => group([...left, ...right], false)}>
            Expand all panes
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => group([...left, ...right], true)}>
            Hide all side panes
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={p.restore}>
            Reset pane layout
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

const clamp = (n: number, min: number, max: number) =>
  Math.max(min, Math.min(max, n));
function drag(
  e: PointerEvent<HTMLElement>,
  move: (dx: number, dy: number) => void,
) {
  if (e.button !== 0) return;
  const el = e.currentTarget;
  el.setPointerCapture(e.pointerId);
  el.onpointermove = (event) =>
    move(event.clientX - e.clientX, event.clientY - e.clientY);
  el.onlostpointercapture = () => {
    el.onpointermove = null;
    el.onlostpointercapture = null;
  };
}
function Splitter({
  vertical,
  label,
  start,
}: {
  vertical?: boolean;
  label: string;
  start: () => (delta: number) => void;
}) {
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      title={label}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      onPointerDown={(e) => {
        const resize = start();
        drag(e, (x, y) => resize(vertical ? x : y));
      }}
      onKeyDown={(e) => {
        const delta = vertical
          ? { ArrowLeft: -16, ArrowRight: 16 }
          : { ArrowUp: -16, ArrowDown: 16 };
        const step = delta[e.key as keyof typeof delta];
        if (step) {
          e.preventDefault();
          start()(step);
        }
      }}
      className={`touch-none shrink-0 bg-border hover:bg-primary focus-visible:bg-primary relative after:absolute after:-inset-1 z-10 ${vertical ? "w-[3px] cursor-col-resize" : "h-[3px] cursor-row-resize"}`}
    />
  );
}
const initialWeights = {
  processes: 42,
  explorer: 58,
  properties: 42,
  chat: 58,
  decisions: 45,
};
export function PaneWorkspace({
  panes: p,
  content,
  children,
  titles,
  add,
}: {
  panes: Panes;
  content: Record<Id, ReactNode>;
  children: ReactNode;
  titles: Partial<Record<Id, string>>;
  add: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const refs = useRef<Partial<Record<Id, HTMLElement | null>>>({});
  const [sizes] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("da-pane-sizes") ?? "null");
      if (
        Array.isArray(saved?.widths) &&
        saved.widths.length === 2 &&
        saved.widths.every(
          (n: number) => Number.isFinite(n) && n >= 12 && n <= 65,
        ) &&
        [...left, ...right].every(
          (id) => Number.isFinite(saved.weights?.[id]) && saved.weights[id] > 0,
        )
      )
        return saved as { widths: number[]; weights: typeof initialWeights };
    } catch {
      /* storage unavailable */
    }
    return { widths: [17, 27], weights: initialWeights };
  });
  const [widths, setWidths] = useState(sizes.widths);
  const [weights, setWeights] = useState(sizes.weights);
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(
          "da-pane-sizes",
          JSON.stringify({ widths, weights }),
        );
      } catch {
        /* private browsing */
      }
    }, 200);
    return () => clearTimeout(timer);
  }, [widths, weights]);
  const reset = useRef(p.resetKey);
  if (reset.current !== p.resetKey) {
    reset.current = p.resetKey;
    setWidths([17, 27]);
    setWeights(initialWeights);
  }
  function float(id: Id, event?: PointerEvent<HTMLElement>) {
    const area = root.current!.getBoundingClientRect(),
      rect = refs.current[id]!.getBoundingClientRect();
    const width = Math.min(
        area.width,
        p.state[id].box?.width ?? Math.max(330, rect.width),
      ),
      height = Math.min(
        area.height,
        p.state[id].box?.height ?? Math.max(260, rect.height),
      );
    const place = (dx: number, dy: number) => {
      if (event && Math.abs(dx) + Math.abs(dy) < 4 && !p.state[id].box) return;
      const x = clamp(rect.left - area.left + dx, 0, area.width - width),
        y = clamp(rect.top - area.top + dy, 0, area.height - height);
      p.update(id, { collapsed: false, box: { x, y, width, height } });
      p.raise(id);
    };
    if (event) drag(event, place);
    else
      place(
        (area.width - width) / 2 -
          (rect.left - area.left) +
          ([...left, ...right].indexOf(id) - 2) * 28,
        (area.height - height) / 2 -
          (rect.top - area.top) +
          ([...left, ...right].indexOf(id) - 2) * 28,
      );
  }
  function stack(ids: Id[], i: number) {
    const docked = ids.filter((id) => !p.state[id].hidden && !p.state[id].box);
    const expanded = docked.filter(p.open);
    const visible = docked.length > 0;
    const divider = (
      <Splitter
        vertical
        label={`Resize ${i ? "right" : "left"} panes`}
        start={() => {
          const width = root.current!.clientWidth;
          return (delta) =>
            setWidths(
              widths.map((w, j) =>
                i !== j
                  ? w
                  : clamp(
                      w + ((i ? -1 : 1) * 100 * delta) / width,
                      12,
                      Math.min(65, 76 - widths[1 - i]!),
                    ),
              ),
            );
        }}
      />
    );
    return (
      <>
        {visible && i === 1 && divider}
        <div
          className="flex flex-col min-w-0 shrink-0 bg-card/50"
          style={{
            width: visible ? `clamp(min(198px, 27%), ${widths[i]}%, 65%)` : 0,
          }}
        >
          {ids.map((id) => {
            const pane = p.state[id],
              full = p.max === id,
              box = pane.box,
              open = p.open(id),
              Icon = icons[id];
            const title = titles[id] ?? names[id];
            const index = expanded.indexOf(id),
              before = expanded[index - 1];
            const zoom = () => {
              p.show(id);
              p.maximize(full ? null : id);
            };
            const toggle = () =>
              open ? p.update(id, { collapsed: true }) : p.show(id);
            const button = (
              label: string,
              action: () => void,
              icon: ReactNode,
            ) => (
              <button
                title={label}
                aria-label={label}
                onClick={action}
                className="grid place-items-center w-5 h-6 rounded-sm hover:bg-secondary hover:text-primary shrink-0"
              >
                {icon}
              </button>
            );
            return (
              <div key={id} className="contents">
                {before && (
                  <Splitter
                    label={`Resize ${names[before]} and ${names[id]}`}
                    start={() => {
                      const a = refs.current[before]!.offsetHeight,
                        b = refs.current[id]!.offsetHeight;
                      const total = weights[before] + weights[id];
                      return (delta) => {
                        const next =
                          (total * clamp(a + delta, 76, a + b - 76)) / (a + b);
                        setWeights({
                          ...weights,
                          [before]: next,
                          [id]: total - next,
                        });
                      };
                    }}
                  />
                )}
                <section
                  ref={(el) => {
                    refs.current[id] = el;
                  }}
                  data-testid={`pane-${id}`}
                  aria-label={names[id]}
                  onPointerDownCapture={() => {
                    if (box) p.raise(id);
                  }}
                  className={`flex flex-col min-w-0 overflow-hidden bg-card ${full ? "absolute inset-0 z-40" : box ? "absolute shadow-xl border rounded-sm" : "border-b"}`}
                  style={{
                    display: pane.hidden ? "none" : undefined,
                    flex: open ? `${weights[id]} 1 0%` : "0 0 30px",
                    minHeight: open ? "min(76px, 23%)" : 30,
                    ...(!full && box
                      ? {
                          left: `min(${box.x}px, max(0px, 100% - ${box.width}px))`,
                          top: `min(${box.y}px, max(0px, 100% - ${box.height}px))`,
                          width: box.width,
                          height: open ? box.height : 30,
                          minWidth: "min(240px,100%)",
                          maxWidth: `calc(100% - min(${box.x}px, max(0px, 100% - ${box.width}px)))`,
                          maxHeight: `calc(100% - min(${box.y}px, max(0px, 100% - ${box.height}px)))`,
                          zIndex: p.front === id ? 35 : 30,
                        }
                      : {}),
                  }}
                >
                  <div className="h-[30px] shrink-0 px-1 border-b flex items-center bg-secondary/30 text-muted-foreground select-none">
                    <button
                      aria-expanded={open}
                      title={`${open ? "Collapse" : "Expand"} ${names[id]}`}
                      data-testid={`button-${id}`}
                      onClick={toggle}
                      className="flex items-center gap-1 min-w-0 hover:text-primary text-foreground text-[11.5px] font-medium"
                    >
                      <ChevronRight
                        size={12}
                        className={`shrink-0 ${open ? "rotate-90" : ""}`}
                      />
                      {id !== "explorer" && (
                        <Icon size={13} className="shrink-0" />
                      )}
                      <span className="truncate">{title}</span>
                    </button>
                    <div
                      className={`flex-1 min-w-4 flex justify-center items-center h-full touch-none ${full ? "" : "cursor-move"}`}
                      title="Drag to float or move · Double-click to maximize"
                      onDoubleClick={zoom}
                      onPointerDown={(e) => {
                        if (!full) float(id, e);
                      }}
                    >
                      <GripVertical size={13} className="opacity-50" />
                    </div>
                    {id === "explorer" && add}
                    {!full &&
                      button(
                        `${box ? "Dock" : "Float"} ${names[id]}`,
                        () =>
                          box ? p.update(id, { box: undefined }) : float(id),
                        box ? (
                          <Dock size={13} />
                        ) : (
                          <PictureInPicture2 size={13} />
                        ),
                      )}
                    {button(
                      `${full ? "Restore" : "Maximize"} ${names[id]}`,
                      zoom,
                      full ? <Minimize2 size={13} /> : <Maximize2 size={13} />,
                    )}
                    {button(
                      `Hide ${names[id]}`,
                      () => p.update(id, { hidden: true }),
                      <X size={14} />,
                    )}
                  </div>
                  <div className="flex-1 min-h-0 overflow-auto" hidden={!open}>
                    {content[id]}
                  </div>
                  {box && !full && open && (
                    <div
                      className="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize touch-none"
                      title={`Resize ${names[id]}`}
                      style={{
                        background:
                          "repeating-linear-gradient(135deg, transparent 0 2px, currentColor 2px 3px)",
                        clipPath: "polygon(100% 20%,100% 100%,20% 100%)",
                        opacity: 0.55,
                      }}
                      onPointerDown={(e) => {
                        const area = root.current!.getBoundingClientRect(),
                          rect = refs.current[id]!.getBoundingClientRect();
                        const x = rect.left - area.left,
                          y = rect.top - area.top;
                        drag(e, (dx, dy) =>
                          p.update(id, {
                            box: {
                              x,
                              y,
                              width: clamp(
                                rect.width + dx,
                                240,
                                area.width - x,
                              ),
                              height: clamp(
                                rect.height + dy,
                                110,
                                area.height - y,
                              ),
                            },
                          }),
                        );
                      }}
                    />
                  )}
                </section>
              </div>
            );
          })}
        </div>
        {visible && i === 0 && divider}
      </>
    );
  }
  return (
    <div
      ref={root}
      className="relative isolate flex flex-1 min-h-0 overflow-hidden"
    >
      {stack(left, 0)}
      <div className="flex-1 min-w-0 relative z-0">{children}</div>
      {stack(right, 1)}
    </div>
  );
}
