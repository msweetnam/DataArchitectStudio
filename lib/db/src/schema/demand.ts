import { pgTable, serial, text, integer, boolean, timestamp, jsonb, bigint, doublePrecision, index } from "drizzle-orm/pg-core";
import { modelsTable } from "./models";
import { sourceFieldsTable, type SourceProblem } from "./sources";

/**
 * A file that shows how people use the data: analyst SQL, a report export (PDF, screenshot, workbook), a BI report
 * definition, or a document describing needs. The file is not kept, only what the app read from it.
 */
export const demandFilesTable = pgTable(
  "demand_files",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    fileName: text("file_name").notNull(),
    /** sql | report | bi | document */
    kind: text("kind").notNull(),
    /** e.g. "PostgreSQL", "PDF report", "Screenshot", "Tableau workbook", "Power BI template", "Requirements" */
    format: text("format"),
    /** parsed: read by the app's own reader; ai: read by the AI */
    readBy: text("read_by").notNull(),
    summary: text("summary").notNull().default(""),
    bytesTotal: bigint("bytes_total", { mode: "number" }).notNull().default(0),
    problems: jsonb("problems").$type<SourceProblem[]>().notNull().default([]),
    problemCount: integer("problem_count").notNull().default(0),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("demand_files_model_idx").on(t.modelId)],
);

/**
 * One thing the demand asks for: a measure, an attribute people group or filter by, a filter, a time grain, a join or
 * a named KPI. It appears once however many files ask for it; each file's mention is a ref.
 */
export const demandItemsTable = pgTable(
  "demand_items",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    /** measure | attribute | filter | grain | join | kpi */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    /** Identity used to recognise the same item in another file (kind + source fields + calculation). */
    matchKey: text("match_key").notNull(),
    /** Keys of items merged into this one, so later files asking for them land here too. */
    aliasKeys: jsonb("alias_keys").$type<string[]>().notNull().default([]),
    /** sum | avg | count | count_distinct | min | max | calculated | none */
    aggregation: text("aggregation"),
    calculation: text("calculation").notNull().default(""),
    /** Grain level (day, week, month, quarter, year) or date part for an attribute. */
    level: text("level"),
    important: boolean("important").notNull().default(false),
    renamed: boolean("renamed").notNull().default(false),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("demand_items_model_idx").on(t.modelId), index("demand_items_key_idx").on(t.modelId, t.matchKey)],
);

/** Where a demand file asks for an item, with the words it used. */
export const demandRefsTable = pgTable(
  "demand_refs",
  {
    id: serial("id").primaryKey(),
    itemId: integer("item_id")
      .notNull()
      .references(() => demandItemsTable.id, { onDelete: "cascade" }),
    demandFileId: integer("demand_file_id")
      .notNull()
      .references(() => demandFilesTable.id, { onDelete: "cascade" }),
    /** Where in the file: statement and line, page, sheet, worksheet. */
    place: text("place").notNull().default(""),
    /** The item as the file writes it. */
    text: text("text").notNull().default(""),
    /** For attributes: group | filter | slicer | column. For filters: the condition. */
    role: text("role"),
    detail: text("detail").notNull().default(""),
  },
  (t) => [index("demand_refs_item_idx").on(t.itemId), index("demand_refs_file_idx").on(t.demandFileId)],
);

/**
 * A source field that supplies a demand item. A match the app is not sure of (names differ, or several fields fit) is
 * an assumption the user can change.
 */
export const demandBindingsTable = pgTable(
  "demand_bindings",
  {
    id: serial("id").primaryKey(),
    itemId: integer("item_id")
      .notNull()
      .references(() => demandItemsTable.id, { onDelete: "cascade" }),
    sourceFieldId: integer("source_field_id")
      .notNull()
      .references(() => sourceFieldsTable.id, { onDelete: "cascade" }),
    /** The field as the demand file names it, e.g. finance.cost_ledger.unit_cost */
    asNamed: text("as_named").notNull(),
    /** exact | close | assumed | demand (a field built from demand) | user */
    match: text("match").notNull(),
    confidence: doublePrecision("confidence").notNull().default(1),
    note: text("note").notNull().default(""),
    /** Other fields that would also fit. */
    alternatives: jsonb("alternatives").$type<number[]>().notNull().default([]),
    ordinal: integer("ordinal").notNull().default(0),
  },
  (t) => [index("demand_bindings_item_idx").on(t.itemId), index("demand_bindings_field_idx").on(t.sourceFieldId)],
);

export type DemandFileRow = typeof demandFilesTable.$inferSelect;
export type DemandItemRow = typeof demandItemsTable.$inferSelect;
export type DemandRefRow = typeof demandRefsTable.$inferSelect;
export type DemandBindingRow = typeof demandBindingsTable.$inferSelect;
