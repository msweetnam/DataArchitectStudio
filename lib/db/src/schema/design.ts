import { pgTable, serial, text, integer, timestamp, jsonb, index, boolean } from "drizzle-orm/pg-core";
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
  /** Logical design style: star (Kimball star schema, the default) | oltp (normalized 3NF). */
  style: text("style").notNull().default("star"),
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
 * A real source file took over a table built from demand, and the logical model's lineage was moved over to it
 * ("to_real"), or the takeover ended and the lineage went back ("to_demand"). Kept with the update so the user can
 * review exactly what moved, and so the swap can be reversed by the same field map.
 */
export type SourceSwap = {
  direction: "to_real" | "to_demand";
  demandTableId: number;
  realTableId: number;
  demandTableName: string;
  realTableName: string;
  fileName: string;
  /** Fields carried over: the guessed field and the real one, with both types. */
  fields: { demandFieldId: number; realFieldId: number; demandName: string; realName: string; guessedType: string; realType: string }[];
  /** Fields demand uses that the real file does not have: they still come from demand. */
  stillFromDemand: string[];
  /** Fields of the real file nothing in the model uses yet (the architect is asked about them). */
  notUsed: { fieldId: number; name: string }[];
  /**
   * Target columns whose guessed type differs from the real file's type. `from` is the type before the swap (the
   * guess), `to` the type the column has now (per typeChoice); `real` is the file's type and `widened` a wider type
   * when the file's type was worked out from few rows (null when widening changes nothing).
   */
  retyped: { column: string; from: string; to: string; real?: string; widened?: string | null; rows?: number | null }[];
  /** Which column types the user chose for this swap: the file's (default), the guessed ones, or widened sample types. */
  typeChoice?: "real" | "guessed" | "widen";
  /** Target tables and columns whose lineage moved. */
  targets: string[];
  /** Set when the app reversed this swap itself (the takeover ended): "undone" or "swapped_back". A user undo leaves it unset. */
  reversal?: "undone" | "swapped_back";
  /** The user asked for the real file again after undoing this swap, so it no longer blocks a new one. */
  cleared?: boolean;
};

/**
 * A change to the logical model after sources or demand changed. The architect applies it at once ("auto") and flags
 * the tables and columns it touched; the user accepts it (clears the flags) or undoes it (reverts exactly its change
 * rows). "pending" rows are proposals from before updates were automatic; the user applies or dismisses them.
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
    /** auto | accepted | undone | failed, or (older proposals) pending | applied | dismissed */
    status: text("status").notNull().default("pending"),
    result: text("result"),
    /** The logical diagram the update was applied to. */
    diagramId: integer("diagram_id"),
    /** Change-log rows the update wrote (undo reverts exactly these). */
    changeIds: jsonb("change_ids").$type<number[]>().notNull().default([]),
    /** Tables and columns the update touched (flagged in the model until accepted or undone). */
    entityIds: jsonb("entity_ids").$type<number[]>().notNull().default([]),
    attributeIds: jsonb("attribute_ids").$type<number[]>().notNull().default([]),
    /** Set when the update swapped a table built from demand for the real file that took it over (or back). */
    swap: jsonb("swap").$type<SourceSwap | null>(),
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

/** Names that locate a manual change's object again after its ids changed (a full redesign rebuilds the tables). */
export type ManualMeta = {
  table?: string;
  newTable?: string;
  column?: string;
  newColumn?: string;
  parent?: string;
  child?: string;
  pairs?: [string, string][];
  constraint?: string;
  columns?: string[];
};

/**
 * A change the user made to the logical model (directly in the diagram, or by asking the architect in chat). These
 * form the model's "Manual changes" source. A locked change wins over the other sources: when an automatic update
 * disagrees, the user's value stays and a conflict is recorded. Unlocking lets the sources decide.
 */
export const manualChangesTable = pgTable(
  "manual_changes",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    diagramId: integer("diagram_id").notNull(),
    /** The change-log row this came from (undoing that row drops the entry). */
    changeId: integer("change_id").notNull(),
    /** create | update | delete */
    action: text("action").notNull(),
    /** entity | attribute | relationship | constraint */
    objectType: text("object_type").notNull(),
    objectId: integer("object_id"),
    /** The table the change belongs to (child table for a relationship). */
    entityId: integer("entity_id"),
    summary: text("summary").notNull(),
    /** For an update: the properties the user changed, with the values they set and the ones before. */
    properties: jsonb("properties").$type<string[]>().notNull().default([]),
    values: jsonb("values").$type<Record<string, unknown>>().notNull().default({}),
    previous: jsonb("previous").$type<Record<string, unknown>>().notNull().default({}),
    /** Row snapshot (after a create, before a delete) to rebuild the object. */
    snapshot: jsonb("snapshot").$type<Record<string, unknown> | null>(),
    meta: jsonb("meta").$type<ManualMeta>().notNull().default({}),
    locked: boolean("locked").notNull().default(true),
    /** active | replaced (a source's value took over) | undone */
    status: text("status").notNull().default("active"),
    replacedByUpdateId: integer("replaced_by_update_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("manual_changes_model_idx").on(t.modelId)],
);

/**
 * A source change that disagreed with a locked manual change. The user's value was kept; they can keep it (the flag
 * clears) or use the source's value (the manual change is unlocked and the source's value applied).
 */
export const manualConflictsTable = pgTable(
  "manual_conflicts",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    diagramId: integer("diagram_id").notNull(),
    manualChangeId: integer("manual_change_id").notNull(),
    /** property: the source wanted another value; removed: the source dropped the object; added: the source brought back what the user deleted. */
    kind: text("kind").notNull(),
    objectType: text("object_type").notNull(),
    objectId: integer("object_id"),
    entityId: integer("entity_id"),
    attributeId: integer("attribute_id"),
    property: text("property"),
    mine: jsonb("mine").$type<unknown>(),
    theirs: jsonb("theirs").$type<unknown>(),
    /** For "added": the rows the source wanted to add, to add them if the user lets the source win. */
    theirsSnapshot: jsonb("theirs_snapshot").$type<Record<string, unknown> | null>(),
    title: text("title").notNull().default(""),
    reason: text("reason").notNull().default(""),
    /** open | kept | used_source | dropped */
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("manual_conflicts_model_idx").on(t.modelId)],
);

export type ManualChangeRow = typeof manualChangesTable.$inferSelect;
export type ManualConflictRow = typeof manualConflictsTable.$inferSelect;
