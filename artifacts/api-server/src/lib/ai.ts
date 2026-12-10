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
        accessKeyId: decryptSecret(row!.awsAccessKeyIdEnc!),
        secretAccessKey: decryptSecret(row!.awsSecretAccessKeyEnc!),
      })(model);
  }
}

export async function complete(opts: {
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  /** Called with the text generated so far, at most every few seconds. */
  onProgress?: (textSoFar: string) => void;
  /** Aborts the AI request (used to cancel a running conversion). */
  abortSignal?: AbortSignal;
}): Promise<string> {
  const model = await getLanguageModel();
  // Stream so long generations (large conversions) don't hit idle timeouts.
  let streamError: unknown = null;
  const result = streamText({
    model,
    system: opts.system,
    prompt: opts.prompt,
    maxOutputTokens: opts.maxOutputTokens ?? 8192,
    maxRetries: 2,
    abortSignal: opts.abortSignal,
    onError: ({ error }: { error: unknown }) => {
      streamError = error;
    },
  });
  let text = "";
  try {
    if (opts.onProgress) {
      let last = 0;
      for await (const chunk of result.textStream) {
        text += chunk;
        if (Date.now() - last > 3000) { last = Date.now(); opts.onProgress(text); }
      }
    } else {
      text = await result.text;
    }
  } catch (err) {
    throw streamError ?? err;
  }
  if (streamError) throw streamError;
  return text;
}

export async function quickPing(): Promise<string> {
  const model = await getLanguageModel();
  const r = await generateText({ model, prompt: "Reply with the single word: ready", maxOutputTokens: 16, maxRetries: 0 });
  return r.text;
}

export function describeAiError(err: unknown): string {
  if (err instanceof AiNotConfiguredError) return err.message;
  const e = err as { message?: string; statusCode?: number; responseBody?: string };
  let msg = e?.message ?? String(err);
  if (e?.statusCode === 401 || e?.statusCode === 403) msg = `Authentication failed (${e.statusCode}). Check the API key in Settings.`;
  else if (e?.statusCode === 404) msg = `Model not found (404). Check the model name in Settings. ${msg}`;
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
