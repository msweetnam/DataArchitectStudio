import app from "./app";
import { logger } from "./lib/logger";
import { seed } from "./lib/seed";
import { backfillConstraintLineage } from "./lib/compare";
import { resumeRunningJobs } from "./lib/jobs/engine";
import "./lib/jobs/handlers";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

seed()
  .catch((err) => logger.error({ err }, "Seeding failed"))
  .then(() =>
    backfillConstraintLineage()
      .then((n) => n && logger.info({ linked: n }, "Backfilled constraint lineage"))
      .catch((err) => logger.error({ err }, "Constraint lineage backfill failed")),
  )
  .then(() =>
    resumeRunningJobs()
      .then((n) => n && logger.info({ jobs: n }, "Resumed architect jobs left running by the last server"))
      .catch((err) => logger.error({ err }, "Resuming architect jobs failed")),
  )
  .finally(() => {
app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
});
  });
