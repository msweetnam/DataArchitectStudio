/**
 * Pacing for the architect's stepped jobs: how many AI steps run at once, and how long a job is expected to take.
 *
 * - One limit is shared by every job in the process, because the AI provider's rate limits are shared too. The limit
 *   grows by one after a run of steps without throttling and halves when the provider throttles (429 / overloaded),
 *   with a pause before the next step starts (the provider's Retry-After when it gives one).
 * - The estimate is worked out from recorded step times of the same kind of job (seconds = overhead + weight x rate,
 *   fitted on recent steps), then laid out over the steps the way the engine runs them: the first alone, the rest
 *   side by side up to the current limit.
 */
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { db, architectJobsTable, architectJobStepsTable } from "@workspace/db";

// ---------------- throttling ----------------

/** Whether an error means the AI provider is limiting requests (rate limit, overloaded, too many requests). */
export function isThrottled(err: unknown): boolean {
  return walkErrors(err).some((e) => {
    const code = Number(e["statusCode"] ?? e["status"]);
    if (code === 429 || code === 529 || code === 503) return true;
    const text = `${e["name"] ?? ""} ${e["message"] ?? ""} ${typeof e["type"] === "string" ? e["type"] : ""} ${typeof e["responseBody"] === "string" ? e["responseBody"].slice(0, 500) : ""}`;
    return /rate[ _-]?limit|too many requests|overloaded|throttl/i.test(text);
  });
}

/** The provider's Retry-After (or retry-after-ms) in milliseconds, if it sent one. */
export function retryAfterMs(err: unknown): number | null {
  for (const e of walkErrors(err)) {
    const h = e["responseHeaders"] as Record<string, string> | undefined;
    if (!h) continue;
    const ms = Number(h["retry-after-ms"]);
    if (Number.isFinite(ms) && ms > 0) return ms;
    const raw = h["retry-after"];
    if (raw === undefined) continue;
    const s = Number(raw);
    if (Number.isFinite(s) && s >= 0) return s * 1000;
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  return null;
}

/** The error and the errors it wraps (AI SDK retry errors keep the last error and every attempt; streams nest `error`). */
function walkErrors(err: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  const visit = (e: unknown, depth: number) => {
    if (!e || typeof e !== "object" || seen.has(e) || depth > 4) return;
    seen.add(e);
    const r = e as Record<string, unknown>;
    out.push(r);
    for (const k of ["lastError", "cause", "error"]) visit(r[k], depth + 1);
    if (Array.isArray(r["errors"])) for (const x of r["errors"]) visit(x, depth + 1);
  };
  visit(err, 0);
  return out;
}

// ---------------- the shared limit ----------------

export type LimiterOptions = { initial: number; max: number; backoffMs: number; maxBackoffMs: number };

/** How many AI steps may be in flight at once across all jobs; adapts to throttling (add one / halve). */
export class AdaptiveLimiter {
  limit: number;
  inFlight = 0;
  /** Highest number of steps in flight at once (for tests and logs). */
  peak = 0;
  throttles = 0;
  /** Lowest the limit has been (for tests and logs). */
  lowest: number;
  private okStreak = 0;
  private strikes = 0;
  private pausedUntil = 0;
  private lastCut = 0;
  private waiters = new Set<() => void>();

  constructor(public opts: LimiterOptions) {
    this.limit = Math.max(1, Math.min(opts.initial, opts.max));
    this.lowest = this.limit;
  }

  /** Wait for a free slot (and for any throttle pause to pass). Throws the abort reason when the signal aborts. */
  async acquire(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
      const now = Date.now();
      if (now >= this.pausedUntil && this.inFlight < this.limit) {
        this.inFlight++;
        this.peak = Math.max(this.peak, this.inFlight);
        return;
      }
      await new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | null = null;
        const wake = () => {
          this.waiters.delete(wake);
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        this.waiters.add(wake);
        if (now < this.pausedUntil) timer = setTimeout(wake, this.pausedUntil - now);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
  }

  /** Give the slot back. `ok` grows the limit after a run of successes; `throttled` halves it and pauses new steps. */
  release(outcome: "ok" | "throttled" | "other", err?: unknown) {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const now = Date.now();
    if (outcome === "ok") {
      this.strikes = 0;
      if (++this.okStreak >= this.limit && this.limit < this.opts.max) {
        this.limit++;
        this.okStreak = 0;
      }
    } else if (outcome === "throttled") {
      this.throttles++;
      this.okStreak = 0;
      this.strikes++;
      // several steps in flight are often throttled together: cut once per pause, not once per step
      if (now >= this.lastCut + this.opts.backoffMs) {
        this.limit = Math.max(1, Math.floor(this.limit / 2));
        this.lowest = Math.min(this.lowest, this.limit);
        this.lastCut = now;
      }
      const backoff = Math.min(this.opts.maxBackoffMs, this.opts.backoffMs * 2 ** Math.min(6, this.strikes - 1));
      const wait = Math.max(retryAfterMs(err) ?? 0, backoff) * (0.85 + Math.random() * 0.3);
      this.pausedUntil = Math.max(this.pausedUntil, now + wait);
    }
    for (const w of [...this.waiters]) w();
  }
}

const envNum = (name: string, dflt: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

export const DEFAULT_LIMITER: LimiterOptions = {
  initial: envNum("ARCHITECT_START_CONCURRENCY", 8),
  max: envNum("ARCHITECT_MAX_CONCURRENCY", 16),
  backoffMs: envNum("ARCHITECT_THROTTLE_BACKOFF_MS", 5000),
  maxBackoffMs: 60_000,
};

export let aiLimiter = new AdaptiveLimiter(DEFAULT_LIMITER);

/** Tests: start over with a fresh limit (optionally with other settings). */
export function resetAiLimiter(opts: Partial<LimiterOptions> = {}) {
  aiLimiter = new AdaptiveLimiter({ ...DEFAULT_LIMITER, ...opts });
  return aiLimiter;
}

/** How many steps of a job are expected to run side by side: the job's own cap and the shared limit. */
export function expectedConcurrency(jobCap: number): number {
  return Math.max(1, Math.min(jobCap, aiLimiter.limit));
}

// ---------------- the estimate ----------------

/**
 * Defaults when there is no history: fixed seconds per step and weight units per second. Taken from a real run of
 * the 1,000-table conversion (25 steps of about 40 tables, about 3 minutes each).
 */
export const DEFAULT_RATE = { overhead: 8, perSecond: 110 };

export type StepTiming = { weight: number; seconds: number };
export type Rate = { overhead: number; perWeight: number; samples: number };

/** Fit seconds = overhead + weight x perWeight on recorded steps; too few or odd samples fall back to the defaults. */
export function calibrate(samples: StepTiming[]): Rate {
  const s = samples.filter((x) => x.weight > 0 && x.seconds > 0);
  const dflt: Rate = { overhead: DEFAULT_RATE.overhead, perWeight: 1 / DEFAULT_RATE.perSecond, samples: 0 };
  if (s.length < 3) return dflt;
  const n = s.length;
  const mw = s.reduce((a, x) => a + x.weight, 0) / n;
  const md = s.reduce((a, x) => a + x.seconds, 0) / n;
  const varW = s.reduce((a, x) => a + (x.weight - mw) ** 2, 0) / n;
  const cov = s.reduce((a, x) => a + (x.weight - mw) * (x.seconds - md), 0) / n;
  // a real slope needs weights that differ (at least 20% spread); otherwise scale the fixed part with the mean
  if (varW > (0.2 * mw) ** 2 && cov > 0) {
    const perWeight = cov / varW;
    const overhead = md - perWeight * mw;
    if (overhead >= 0 && overhead <= md) return { overhead, perWeight, samples: n };
  }
  const overhead = Math.min(DEFAULT_RATE.overhead, Math.min(...s.map((x) => x.seconds)) * 0.5);
  return { overhead, perWeight: Math.max(0, md - overhead) / mw, samples: n };
}

export function stepSeconds(rate: Rate, weight: number): number {
  return rate.overhead + weight * rate.perWeight;
}

/**
 * Wall time for steps run the way the engine does: when `firstAlone`, the first step runs alone; the rest are taken in
 * order by `concurrency` workers, each picking the next step when it is free.
 */
export function scheduleSeconds(durations: number[], concurrency: number, firstAlone: boolean): number {
  if (!durations.length) return 0;
  const rest = [...durations];
  let t = 0;
  if (firstAlone) t = rest.shift()!;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, rest.length || 1)) }, () => t);
  for (const d of rest) {
    let i = 0;
    for (let k = 1; k < workers.length; k++) if (workers[k]! < workers[i]!) i = k;
    workers[i] = workers[i]! + d;
  }
  return Math.max(t, ...workers);
}

/** Recent finished steps of this kind of job, newest first (how the estimate learns). */
const SAMPLE_STEPS = 60;
const cache = new Map<string, { at: number; rate: Rate }>();
const CACHE_MS = 30_000;

export async function recordedRate(kind: string): Promise<Rate> {
  const hit = cache.get(kind);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rate;
  const rows = await db
    .select({ weight: architectJobStepsTable.weight, startedAt: architectJobStepsTable.startedAt, endedAt: architectJobStepsTable.endedAt })
    .from(architectJobStepsTable)
    .innerJoin(architectJobsTable, eq(architectJobsTable.id, architectJobStepsTable.jobId))
    .where(and(eq(architectJobsTable.kind, kind), inArray(architectJobStepsTable.status, ["done"]), isNotNull(architectJobStepsTable.startedAt), isNotNull(architectJobStepsTable.endedAt)))
    .orderBy(desc(architectJobStepsTable.id))
    .limit(SAMPLE_STEPS);
  const rate = calibrate(rows.map((r) => ({ weight: r.weight, seconds: (r.endedAt!.getTime() - r.startedAt!.getTime()) / 1000 })));
  cache.set(kind, { at: Date.now(), rate });
  return rate;
}

/** Tests: forget the cached rates so the next estimate reads the recorded steps again. */
export function clearRateCache() {
  cache.clear();
}

/** Seconds a job needs at the end to pull the steps together. */
export const FINISH_SECONDS = 5;
