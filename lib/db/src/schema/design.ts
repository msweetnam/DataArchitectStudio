import { pgTable, serial, text, integer, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { modelsTable, diagramsTable } from "./models";

/** A business process the design covers, with the fact table that records it and its grain. */
export type DesignProcess = { name: string; grain: string; factTable: string; description: string };

/**
 * The target design the architect made from a model's sources and demand. The design itself lives in the model's
 * logical diagram (fact/dimension roles, lineage on tables and columns); this row holds the run state and what the
 * design was made from, so later changes to sources or demand can be proposed instead of applied.
 */
export const designsTable = pgTable("designs", {
  id: serial("id").primaryKey(),
  modelId: integer("model_id")
    .notNull()
    .unique()
    .references(() => modelsTable.id, { onDelete: "cascade" }),
  diagramId: integer("diagram_id").references(() => diagramsTable.id, { onDelete: "set null" }),
  /** idle | designing | revising | proposing | ready | failed | cancelled */
  status: text("status").notNull().default("idle"),
  statusMessage: text("status_message"),
  summary: text("summary").notNull().default(""),
  processes: jsonb("processes").$type<DesignProcess[]>().notNull().default([]),
  /** Source fields and demand items the design has seen; anything new is a change to propose. */
  knownFieldIds: jsonb("known_field_ids").$type<number[]>().notNull().default([]),
  knownItemIds: jsonb("known_item_ids").$type<number[]>().notNull().default([]),
  designedAt: timestamp("designed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

/** What an assumption shaped, by target object id and demand item id. */
export type AssumptionAffects = { entityIds: number[]; attributeIds: number[]; demandItemIds: number[]; sourceTableIds: number[] };

/**
 * A call the architect made without asking: combining overlapping sources, reading demand one way, leaving a demand
 * item out. The user can reverse it or say what to assume instead; the target then changes to match.
 */
export const designAssumptionsTable = pgTable(
  "design_assumptions",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    /** merge | interpretation | left_out | other */
    kind: text("kind").notNull().default("other"),
    title: text("title").notNull(),
    reason: text("reason").notNull().default(""),
    affects: jsonb("affects").$type<AssumptionAffects>().notNull().default({ entityIds: [], attributeIds: [], demandItemIds: [], sourceTableIds: [] }),
    /** active | reversed | replaced */
    status: text("status").notNull().default("active"),
    /** What the user told the architect to assume instead. */
    instead: text("instead"),
    /** The assumption this one replaced (the user said what to assume instead). */
    replacesId: integer("replaces_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("design_assumptions_model_idx").on(t.modelId)],
);

/**
 * A change the architect proposes after sources or demand changed. Nothing is applied until the user applies it, so
 * the user's own edits to the target are never replaced silently.
 */
export const designProposalsTable = pgTable(
  "design_proposals",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    reason: text("reason").notNull().default(""),
    /** Architect operations (same format as chat), applied in order. */
    operations: jsonb("operations").$type<unknown[]>().notNull().default([]),
    /** What changed: source field ids and demand item ids that prompted it. */
    trigger: jsonb("trigger").$type<{ fieldIds: number[]; itemIds: number[] }>().notNull().default({ fieldIds: [], itemIds: [] }),
    /** pending | applied | dismissed */
    status: text("status").notNull().default("pending"),
    result: text("result"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("design_proposals_model_idx").on(t.modelId)],
);

/** One-off app flags, e.g. which sample models were seeded (so a deleted sample does not come back). */
export const appFlagsTable = pgTable("app_flags", {
  key: text("key").primaryKey(),
  setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
});

export type DesignRow = typeof designsTable.$inferSelect;
export type DesignAssumptionRow = typeof designAssumptionsTable.$inferSelect;
export type DesignProposalRow = typeof designProposalsTable.$inferSelect;
