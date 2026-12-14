---
name: Diagram rendering performance rules
description: How the workbench diagram avoids redraws on large models; what to keep when touching table nodes, edges or workbench context.
---
Table nodes, column rows, edges and drift/manual markers must read shared state through the canvas store (per-slice subscriptions), never through the workbench React context.
**Why:** the workbench context changes on almost every interaction; any canvas component reading it redraws all tables (multi-second freezes at 500+ tables).
**How to apply:** new per-table/per-column data goes into the canvas store and is read with a selector + equality helper; node/edge objects must keep identity unless their own data or selection changes.

Edges need node Handles to attach, so handles stay rendered at every zoom detail level (only connectable at full detail).
Auto-layout while zoomed out must use estimated full-detail heights, not drawn sizes, or tables overlap when zooming in.
Perf check recipe: playwright-core + /repl/tools/bin/chromium, count PerformanceObserver longtask entries; headless has no GPU, so remaining long tasks during drag/zoom are mostly paint, not script.
Constellation layout reads business processes from the existing design endpoint (bus matrix) on demand, not a new API; that endpoint takes ~6s on a 550-table model, so it is fetched only when the constellation runs and cached briefly.
**Why:** loading the whole design on every diagram open would slow large workbenches.

The table nodes' React state lives in the canvas component, not the workbench page; the page changes nodes only through the canvas's setter and hears selection as a string key.
**Why:** controlled nodes in the page re-rendered the whole shell (panels, dialogs) on every drag frame.
**How to apply:** don't move `useNodesState` back up; anything needing nodes uses the setter ref or `rf.getNodes()`.

SVG dashed strokes are by far the most expensive thing to paint on big diagrams (~12x per drag frame at 1,500 tables). Zoomed-out lines stay solid, without end marks.
