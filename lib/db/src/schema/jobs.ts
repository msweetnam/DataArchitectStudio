import { pgTable, serial, text, integer, boolean, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { modelsTable, diagramsTable } from "./models";

/** A table (or other object) a job did not cover, and why. */
export type CoverageGap = { name: string; reason: string };

/** What a job covered: how many objects went in, how many came out, and what was left out with the reason. */
export type JobCoverage = {
  /** What was counted, e.g. "logical tables", "source tables", "changes". */
  unit: string;
  total: number;
  covered: number;
  left: CoverageGap[];
  /** Extra counts worth showing, e.g. { "physical tables": 1040 }. */
  counts?: Record<string, number>;
};

/** The estimate given before a job starts (no confirmation is asked). */
export type JobEstimate = { steps: number; seconds: number };

/**
 * A long architect job (conversion, push plan, update from logical, design, revision, proposal) split into steps that
 * are sized to the AI model's limits. Each finished step's result is kept, so the job resumes from the last finished
 * step after the user stops it or the server restarts.
 */
export const architectJobsTable = pgTable(
  "architect_jobs",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id").references(() => modelsTable.id, { onDelete: "cascade" }),
    diagramId: integer("diagram_id").references(() => diagramsTable.id, { onDelete: "cascade" }),
    /** conversion | push | update | design | revision | proposal */
    kind: text("kind").notNull(),
    /** running | done | failed | stopped */
    status: text("status").notNull().default("running"),
    /** What the job was asked to do (kind-specific). */
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    /** Choices carried from step to step (naming, types, shared objects), kind-specific. */
    state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
    /** The job's outcome when it has one to hand back (e.g. a push plan). */
    result: jsonb("result").$type<Record<string, unknown> | null>(),
    estimate: jsonb("estimate").$type<JobEstimate>().notNull().default({ steps: 0, seconds: 0 }),
    coverage: jsonb("coverage").$type<JobCoverage | null>(),
    /** What the job is doing now, or how it ended. */
    message: text("message"),
    stopRequested: boolean("stop_requested").notNull().default(false),
    /** Whether the job's finishing work (assembly, checks, coverage) has run since the last step finished. */
    finished: boolean("finished").notNull().default(false),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("architect_jobs_diagram_idx").on(t.diagramId), index("architect_jobs_model_idx").on(t.modelId)],
);

/** One step of a job: a batch of tables or changes the architect handles in one request. */
export const architectJobStepsTable = pgTable(
  "architect_job_steps",
  {
    id: serial("id").primaryKey(),
    jobId: integer("job_id")
      .notNull()
      .references(() => architectJobsTable.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    label: text("label").notNull(),
    /** What the step works on (kind-specific: table ids, change keys...). */
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    /** Hash of everything the step depends on; a finished step with the same fingerprint is not redone. */
    fingerprint: text("fingerprint").notNull(),
    /** pending | running | done | failed | reused */
    status: text("status").notNull().default("pending"),
    result: jsonb("result").$type<Record<string, unknown> | null>(),
    /** Whether the step's result was written into the model (separate from the AI reply, so a crash in between is safe). */
    applied: boolean("applied").notNull().default(false),
    error: text("error"),
    /** Estimated output tokens, for the time estimate. */
    weight: integer("weight").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [index("architect_job_steps_job_idx").on(t.jobId)],
);

/**
 * What the AI read from a file, by the file's content hash, so the same file is never sent to the AI twice.
 */
export const aiReadCacheTable = pgTable("ai_read_cache", {
  hash: text("hash").primaryKey(),
  result: jsonb("result").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ArchitectJobRow = typeof architectJobsTable.$inferSelect;
export type ArchitectJobStepRow = typeof architectJobStepsTable.$inferSelect;
