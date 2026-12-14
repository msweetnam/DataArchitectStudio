import { runLayout } from "./layout";
import type { LayoutRequest, LayoutResult } from "./layout";

/** Diagrams with more tables than this are laid out in a web worker; smaller ones in the page (it is instant). */
export const WORKER_LAYOUT_MIN = 120;

let worker: Worker | null = null;
let seq = 0;

function getWorker(): Worker | null {
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
  } catch {
    worker = null;
  }
  return worker;
}

/** Lay out off the main thread when possible; falls back to running in the page after the busy state has painted. */
export function layoutAsync(req: LayoutRequest): Promise<LayoutResult> {
  const w = req.entities.length >= WORKER_LAYOUT_MIN ? getWorker() : null;
  if (!w) {
    return new Promise((resolve, reject) => {
      // let the busy indicator paint first
      requestAnimationFrame(() => setTimeout(() => {
        try { resolve(runLayout(req)); } catch (e) { reject(e); }
      }, 0));
    });
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const onMsg = (ev: MessageEvent<{ id: number; result?: LayoutResult; error?: string }>) => {
      if (ev.data.id !== id) return;
      w.removeEventListener("message", onMsg);
      w.removeEventListener("error", onErr);
      if (ev.data.error) reject(new Error(ev.data.error));
      else resolve(ev.data.result ?? []);
    };
    const onErr = (ev: ErrorEvent) => {
      w.removeEventListener("message", onMsg);
      w.removeEventListener("error", onErr);
      // the worker could not start or crashed: drop it and lay out in the page instead
      worker?.terminate();
      worker = null;
      ev.preventDefault();
      try { resolve(runLayout(req)); } catch (e) { reject(e); }
    };
    w.addEventListener("message", onMsg);
    w.addEventListener("error", onErr);
    w.postMessage({ id, req });
  });
}
