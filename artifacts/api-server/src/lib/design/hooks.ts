import { logger } from "../logger";
import { syncLineageFindings } from "./problems";
import { proposeForChanges } from "./run";

/**
 * Call after sources or demand changed: target marks are brought up to date at once; new fields and demand items
 * become proposals in the background (the user's edits to the target are never changed here).
 */
export async function afterSourcesChanged(modelId: number | null | undefined) {
  if (!modelId) return;
  await syncLineageFindings(modelId);
  void proposeForChanges(modelId, { ai: true }).catch((err) => logger.error({ err, modelId }, "proposing changes failed"));
}
