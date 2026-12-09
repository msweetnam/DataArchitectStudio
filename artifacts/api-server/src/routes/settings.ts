import { Router, type IRouter } from "express";
import { db, aiSettingsTable } from "@workspace/db";
import {
  GetAiSettingsResponse,
  UpdateAiSettingsBody,
  UpdateAiSettingsResponse,
  ListAiProvidersResponse,
  TestAiSettingsResponse,
} from "@workspace/api-zod";
import { PROVIDERS, DEFAULT_SETTINGS, loadAiSettings, isConfigured, quickPing, describeAiError } from "../lib/ai";
import { encryptSecret } from "../lib/crypto";
import { body } from "./util";

const router: IRouter = Router();

async function current() {
  const row = await loadAiSettings();
  return {
    provider: (row?.provider ?? DEFAULT_SETTINGS.provider) as "replit",
    model: row?.model ?? DEFAULT_SETTINGS.model,
    configured: isConfigured(row),
    hasApiKey: !!row?.apiKeyEnc,
    apiKeyHint: row?.apiKeyHint ?? null,
    baseUrl: row?.baseUrl ?? null,
    awsRegion: row?.awsRegion ?? null,
    hasAwsCredentials: !!row?.awsAccessKeyIdEnc && !!row?.awsSecretAccessKeyEnc,
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

router.get("/settings/ai", async (_req, res): Promise<void> => {
  res.json(GetAiSettingsResponse.parse(await current()));
});

router.put("/settings/ai", async (req, res): Promise<void> => {
  const input = body(UpdateAiSettingsBody, req, res);
  if (!input) return;
  const existing = await loadAiSettings();
  const values = {
    id: 1,
    provider: input.provider,
    model: input.model.trim(),
    baseUrl: input.baseUrl?.trim() || null,
    awsRegion: input.awsRegion?.trim() || null,
    apiKeyEnc: existing?.apiKeyEnc ?? null,
    apiKeyHint: existing?.apiKeyHint ?? null,
    awsAccessKeyIdEnc: existing?.awsAccessKeyIdEnc ?? null,
    awsSecretAccessKeyEnc: existing?.awsSecretAccessKeyEnc ?? null,
  };
  // A key belongs to the provider it was entered for; drop it when switching providers.
  if (existing && existing.provider !== input.provider) {
    values.apiKeyEnc = null;
    values.apiKeyHint = null;
  }
  if (input.apiKey?.trim()) {
    values.apiKeyEnc = encryptSecret(input.apiKey.trim());
    values.apiKeyHint = input.apiKey.trim().slice(-4);
  }
  if (input.awsAccessKeyId?.trim()) values.awsAccessKeyIdEnc = encryptSecret(input.awsAccessKeyId.trim());
  if (input.awsSecretAccessKey?.trim()) values.awsSecretAccessKeyEnc = encryptSecret(input.awsSecretAccessKey.trim());
  await db.insert(aiSettingsTable).values(values).onConflictDoUpdate({ target: aiSettingsTable.id, set: values });
  req.log.info({ provider: values.provider, model: values.model }, "AI settings updated");
  res.json(UpdateAiSettingsResponse.parse(await current()));
});

router.get("/settings/ai/providers", (_req, res) => {
  res.json(ListAiProvidersResponse.parse(PROVIDERS));
});

router.post("/settings/ai/test", async (req, res): Promise<void> => {
  const start = Date.now();
  try {
    const text = await quickPing();
    res.json(
      TestAiSettingsResponse.parse({
        ok: true,
        message: `Connected. The model replied: "${text.trim().slice(0, 60)}"`,
        latencyMs: Date.now() - start,
      }),
    );
  } catch (err) {
    req.log.warn({ err }, "AI connection test failed");
    res.json(TestAiSettingsResponse.parse({ ok: false, message: describeAiError(err), latencyMs: null }));
  }
});

export default router;
