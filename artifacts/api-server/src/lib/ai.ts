import { generateText, streamText, type LanguageModel } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { eq } from "drizzle-orm";
import { db, aiSettingsTable, type AiSettingsRow } from "@workspace/db";
import { decryptSecret } from "./crypto";

export type ProviderId = "replit" | "anthropic" | "openai" | "bedrock";

export const PROVIDERS: {
  id: ProviderId;
  name: string;
  description: string;
  requiresApiKey: boolean;
  requiresAws: boolean;
  suggestedModels: string[];
}[] = [
  {
    id: "replit",
    name: "Built-in (Replit AI)",
    description:
      "Claude models through Replit AI Integrations. No API key needed; usage is billed to your Replit credits.",
    requiresApiKey: false,
    requiresAws: false,
    suggestedModels: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    description: "Claude models with your own Anthropic API key.",
    requiresApiKey: true,
    requiresAws: false,
    suggestedModels: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
  },
  {
    id: "openai",
    name: "OpenAI",
    description: "OpenAI models with your own API key. Set a base URL for Azure OpenAI or compatible gateways.",
    requiresApiKey: true,
    requiresAws: false,
    suggestedModels: ["gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna"],
  },
  {
    id: "bedrock",
    name: "AWS Bedrock",
    description:
      "Models hosted in your AWS account via Amazon Bedrock. Use the Bedrock model ID or inference profile ID enabled in your region.",
    requiresApiKey: false,
    requiresAws: true,
    suggestedModels: [],
  },
];

export const DEFAULT_SETTINGS = { provider: "replit" as ProviderId, model: "claude-sonnet-5-5" };

export async function loadAiSettings(): Promise<AiSettingsRow | null> {
  const [row] = await db.select().from(aiSettingsTable).where(eq(aiSettingsTable.id, 1));
  return row ?? null;
}

function replitAvailable(): boolean {
  return !!process.env["AI_INTEGRATIONS_ANTHROPIC_BASE_URL"] && !!process.env["AI_INTEGRATIONS_ANTHROPIC_API_KEY"];
}

export function isConfigured(row: AiSettingsRow | null): boolean {
  if (stub) return true;
  const provider = (row?.provider ?? DEFAULT_SETTINGS.provider) as ProviderId;
  switch (provider) {
    case "replit":
      return replitAvailable();
    case "anthropic":
    case "openai":
      return !!row?.apiKeyEnc;
    case "bedrock":
      return !!row?.awsRegion && !!row?.awsAccessKeyIdEnc && !!row?.awsSecretAccessKeyEnc;
  }
}

export class AiNotConfiguredError extends Error {}

export async function getLanguageModel(): Promise<LanguageModel> {
  const row = await loadAiSettings();
  const provider = (row?.provider ?? DEFAULT_SETTINGS.provider) as ProviderId;
  const model = row?.model ?? DEFAULT_SETTINGS.model;
  if (!isConfigured(row)) {
    throw new AiNotConfiguredError(
      `The AI provider (${provider}) is not fully configured. Open Settings to add credentials.`,
    );
  }
  switch (provider) {
    case "replit": {
      const base = process.env["AI_INTEGRATIONS_ANTHROPIC_BASE_URL"]!.replace(/\/$/, "");
      return createAnthropic({
        baseURL: `${base}/v1`,
        apiKey: process.env["AI_INTEGRATIONS_ANTHROPIC_API_KEY"]!,
      })(model);
    }
    case "anthropic":
      return createAnthropic({
        apiKey: decryptSecret(row!.apiKeyEnc!),
        ...(row!.baseUrl ? { baseURL: row!.baseUrl } : {}),
      })(model);
    case "openai":
      return createOpenAI({
        apiKey: decryptSecret(row!.apiKeyEnc!),
        ...(row!.baseUrl ? { baseURL: row!.baseUrl } : {}),
      })(model);
    case "bedrock":
      return createAmazonBedrock({
        region: row!.awsRegion!,
        ...(row!.baseUrl?.trim() ? { baseURL: row!.baseUrl.trim() } : {}),
        accessKeyId: decryptSecret(row!.awsAccessKeyIdEnc!),
        secretAccessKey: decryptSecret(row!.awsSecretAccessKeyEnc!),
      })(model);
  }
}

// ---------------- request size ----------------

/** What one request to a model can hold, in tokens. */
export type ModelLimits = { input: number; output: number };

/** Known limits by model name. Unknown models get a safe default that works on any current model. */
const KNOWN_LIMITS: [RegExp, ModelLimits][] = [
  [/claude.*(opus|sonnet)/i, { input: 200_000, output: 64_000 }],
  [/claude.*haiku/i, { input: 200_000, output: 32_000 }],
  [/claude/i, { input: 200_000, output: 32_000 }],
  [/^(gpt-6|gpt-5|o\d)/i, { input: 272_000, output: 64_000 }],
  [/^gpt-4\.1/i, { input: 1_000_000, output: 32_000 }],
  [/^gpt-4o/i, { input: 128_000, output: 16_000 }],
  [/(anthropic\.|us\.anthropic\.)/i, { input: 200_000, output: 32_000 }],
  [/(llama|mistral|nova|titan)/i, { input: 32_000, output: 4_000 }],
];
export const DEFAULT_LIMITS: ModelLimits = { input: 100_000, output: 16_000 };

export function limitsForModel(model: string): ModelLimits {
  for (const [re, l] of KNOWN_LIMITS) if (re.test(model)) return l;
  return DEFAULT_LIMITS;
}

let sizeOverride: Partial<ModelLimits> | null = null;

/** Tests only: lower what one request may hold so small models run in many steps. Pass null to reset. */
export function setRequestSizeOverride(o: Partial<ModelLimits> | null) {
  sizeOverride = o;
}

/** The per-request budget for the model chosen in Settings (or the test override, or ARCHITECT_REQUEST_TOKENS). */
export async function requestLimits(): Promise<ModelLimits> {
  const row = await loadAiSettings();
  const base = limitsForModel(row?.model ?? DEFAULT_SETTINGS.model);
  const env = Number(process.env["ARCHITECT_REQUEST_TOKENS"]);
  const o = sizeOverride ?? (Number.isFinite(env) && env > 0 ? { input: env, output: Math.max(1000, Math.round(env / 4)) } : null);
  return { input: Math.min(base.input, o?.input ?? base.input), output: Math.min(base.output, o?.output ?? base.output) };
}

/** Rough token count of a text (about 3.5 characters per token for English, JSON and DDL). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

// ---------------- the call ----------------

export type AiUsage = { inputTokens: number | null; outputTokens: number | null };
export type AiReply = { text: string; finishReason: string; usage: AiUsage };
export type AiRequest = { system: string; prompt: string; maxOutputTokens: number };

/**
 * A reply that was cut off (the model hit its output limit) or could not be read as JSON. It is never applied, saved or
 * shown as whole; callers split the work into smaller steps and try again.
 */
export class IncompleteReplyError extends Error {
  constructor(
    readonly reason: "cut_off" | "unparseable",
    readonly reply: AiReply,
  ) {
    super(reason === "cut_off" ? "The architect's reply was cut off before it finished." : "The architect's reply could not be read.");
  }
}

/** Tests only: answer AI requests with a stand-in instead of the provider. Pass null to use the provider again. */
type AiStub = (req: AiRequest) => Promise<Partial<AiReply> & { text: string }> | (Partial<AiReply> & { text: string });
let stub: AiStub | null = null;
export function setAiStub(fn: AiStub | null) {
  stub = fn;
}
export function aiStubbed(): boolean {
  return !!stub;
}

/** The shared AI call: the reply text, why the model stopped, and the tokens used. */
export async function completeFull(opts: {
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  /** Called with the text generated so far, at most every few seconds. */
  onProgress?: (textSoFar: string) => void;
  /** Aborts the AI request (used to stop a running job). */
  abortSignal?: AbortSignal;
}): Promise<AiReply> {
  const maxOutputTokens = opts.maxOutputTokens ?? 8192;
  if (stub) {
    if (opts.abortSignal?.aborted) throw opts.abortSignal.reason ?? new Error("aborted");
    const r = await stub({ system: opts.system, prompt: opts.prompt, maxOutputTokens });
    if (opts.abortSignal?.aborted) throw opts.abortSignal.reason ?? new Error("aborted");
    opts.onProgress?.(r.text);
    return { text: r.text, finishReason: r.finishReason ?? "stop", usage: r.usage ?? { inputTokens: estimateTokens(opts.system + opts.prompt), outputTokens: estimateTokens(r.text) } };
  }
  const model = await getLanguageModel();
  // Stream so long generations don't hit idle timeouts.
  let streamError: unknown = null;
  const result = streamText({
    model,
    system: opts.system,
    prompt: opts.prompt,
    maxOutputTokens,
    maxRetries: 2,
    abortSignal: opts.abortSignal,
    onError: ({ error }: { error: unknown }) => {
      streamError = error;
    },
  });
  let text = "";
  try {
    let last = 0;
    for await (const chunk of result.textStream) {
      text += chunk;
      if (opts.onProgress && Date.now() - last > 3000) {
        last = Date.now();
        opts.onProgress(text);
      }
    }
  } catch (err) {
    throw streamError ?? err;
  }
  if (streamError) throw streamError;
  let finishReason = "stop";
  let usage: AiUsage = { inputTokens: null, outputTokens: null };
  try {
    finishReason = await result.finishReason;
    const u = await result.usage;
    usage = { inputTokens: u.inputTokens ?? null, outputTokens: u.outputTokens ?? null };
  } catch {
    // some providers do not report these; the JSON check below still catches a broken reply
  }
  return { text, finishReason, usage };
}

/** The reply text. A reply cut off by the output limit throws IncompleteReplyError. */
export async function complete(opts: Parameters<typeof completeFull>[0]): Promise<string> {
  const r = await completeFull(opts);
  if (r.finishReason === "length") throw new IncompleteReplyError("cut_off", r);
  return r.text;
}

/** Ask for a JSON reply. A cut-off or unreadable reply throws IncompleteReplyError; nothing partial is returned. */
export async function askJson<T>(opts: Parameters<typeof completeFull>[0]): Promise<{ value: T; reply: AiReply }> {
  const r = await completeFull(opts);
  if (r.finishReason === "length") throw new IncompleteReplyError("cut_off", r);
  const value = extractJson<T>(r.text);
  if (value === null || typeof value !== "object") throw new IncompleteReplyError("unparseable", r);
  return { value, reply: r };
}

export async function quickPing(): Promise<string> {
  const model = await getLanguageModel();
  const r = await generateText({ model, prompt: "Reply with the single word: ready", maxOutputTokens: 16, maxRetries: 0 });
  return r.text;
}

export function describeAiError(err: unknown): string {
  if (err instanceof AiNotConfiguredError) return err.message;
  if (err instanceof IncompleteReplyError) return `${err.message} The work was too big for one reply even in smaller steps; try a model with a larger output limit in Settings.`;
  const e = err as { message?: string; statusCode?: number; responseBody?: string };
  let msg = e?.message ?? String(err);
  if (e?.statusCode === 401 || e?.statusCode === 403) msg = `Authentication failed (${e.statusCode}). Check the API key in Settings.`;
  else if (e?.statusCode === 404) msg = `Model not found (404). Check the model name in Settings. ${msg}`;
  else if (e?.statusCode === 429 || e?.statusCode === 529) msg = `The AI provider kept limiting requests (${e.statusCode}) after several waits. Continue the job in a few minutes. ${msg}`;
  return msg.slice(0, 500);
}

/** Extract the first JSON object from a model response (handles ```json fences). */
export function extractJson<T>(text: string): T | null {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fence?.[1], text];
  for (const c of candidates) {
    if (!c) continue;
    const start = c.indexOf("{");
    const end = c.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      return JSON.parse(c.slice(start, end + 1)) as T;
    } catch {
      // try next
    }
  }
  return null;
}
