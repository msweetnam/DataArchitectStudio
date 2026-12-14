import { runLayout } from "./layout";
import type { LayoutRequest } from "./layout";

// Auto layout for large diagrams runs here so the page stays responsive while it works.
self.onmessage = (ev: MessageEvent<{ id: number; req: LayoutRequest }>) => {
  const { id, req } = ev.data;
  try {
    (self as unknown as Worker).postMessage({ id, result: runLayout(req) });
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, error: e instanceof Error ? e.message : String(e) });
  }
};
