import { logger } from "../logger";
import { syncLineageFindings } from "./problems";
import { proposeForChanges } from "./run";

/**
 * Call after sources or demand changed: target marks are brought up to date at once; new fields and demand items
 * update the logical model in the background, each update flagged for the user to accept or undo.
 */
export async function afterSourcesChanged(modelId: number | null | undefined) {
  if (!modelId) return;
  await syncLineageFindings(modelId);
  void proposeForChanges(modelId, { ai: true }).catch((err) => logger.error({ err, modelId }, "updating the model for changes failed"));
}
