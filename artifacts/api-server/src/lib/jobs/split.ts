import { IncompleteReplyError } from "../ai";
import type { CoverageGap } from "@workspace/db";

/** Group items in order into batches whose summed weight stays under the budget (at least one item per batch). */
export function batchBy<T>(items: T[], weight: (t: T) => number, budget: number, maxItems = Infinity): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let w = 0;
  for (const it of items) {
    const x = weight(it);
    if (cur.length && (w + x > budget || cur.length >= maxItems)) {
      out.push(cur);
      cur = [];
      w = 0;
    }
    cur.push(it);
    w += x;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Run the work for a batch. A reply cut off or unreadable is never kept: the batch is split in half and each half is
 * tried again, down to one item. One item that still cannot be done is left out with the reason.
 */
export async function splitRun<T, R>(
  items: T[],
  name: (t: T) => string,
  attempt: (items: T[]) => Promise<R>,
  opts: { onSplit?: (size: number) => void } = {},
): Promise<{ results: R[]; left: CoverageGap[]; leftItems: T[]; splits: number }> {
  const results: R[] = [];
  const left: CoverageGap[] = [];
  const leftItems: T[] = [];
  let splits = 0;
  const go = async (part: T[]): Promise<void> => {
    try {
      results.push(await attempt(part));
    } catch (err) {
      if (!(err instanceof IncompleteReplyError)) throw err;
      if (part.length > 1) {
        splits++;
        const mid = Math.ceil(part.length / 2);
        opts.onSplit?.(mid);
        await go(part.slice(0, mid));
        await go(part.slice(mid));
        return;
      }
      leftItems.push(part[0]!);
      left.push({
        name: name(part[0]!),
        reason: err.reason === "cut_off" ? "The architect's reply for this table alone was still cut off, so nothing partial was kept" : "The architect's reply for this table alone could not be read, so nothing was kept",
      });
    }
  };
  await go(items);
  return { results, left, leftItems, splits };
}

/** Order tables so related ones sit together: by area (submodel), then walking relationships from each start. */
export function relatedOrder<T extends { id: number }>(items: T[], links: { a: number; b: number }[], area: (t: T) => string): T[] {
  const adj = new Map<number, number[]>();
  for (const l of links) {
    if (!adj.has(l.a)) adj.set(l.a, []);
    if (!adj.has(l.b)) adj.set(l.b, []);
    adj.get(l.a)!.push(l.b);
    adj.get(l.b)!.push(l.a);
  }
  const byId = new Map(items.map((t) => [t.id, t]));
  const groups = new Map<string, T[]>();
  for (const t of items) {
    const k = area(t);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(t);
  }
  const seen = new Set<number>();
  const out: T[] = [];
  for (const [, members] of groups) {
    const inArea = new Set(members.map((m) => m.id));
    for (const start of members) {
      if (seen.has(start.id)) continue;
      const queue = [start.id];
      seen.add(start.id);
      while (queue.length) {
        const id = queue.shift()!;
        out.push(byId.get(id)!);
        for (const n of adj.get(id) ?? []) {
          if (seen.has(n) || !inArea.has(n)) continue;
          seen.add(n);
          queue.push(n);
        }
      }
    }
  }
  return out;
}
