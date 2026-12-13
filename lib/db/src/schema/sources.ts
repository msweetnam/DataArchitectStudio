import { pgTable, serial, text, integer, boolean, doublePrecision, timestamp, jsonb, bigint, index } from "drizzle-orm/pg-core";
import { modelsTable } from "./models";

/** Something the reader could not read, with where it is in the file. The rest of the file still comes in. */
export type SourceProblem = { place: string; message: string };

export type SourceKey = { kind: "primary" | "unique"; name: string | null; fields: string[] };

/** Simple counts over the values read, backing up what the app decided about a field. */
export type FieldStats = {
  values: number; // non-empty values read
  empty: number; // empty / null values read
  distinct: number; // distinct non-empty values read (capped)
  distinctCapped?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: string;
  max?: string;
  /** How many values matched each candidate type, e.g. { integer: 120, text: 3 }. */
  kinds?: Record<string, number>;
};

/**
 * A file that describes data the user has (CSV, workbook, DDL, JSON, XML). The file itself is not kept: only its
 * structure, counts and (if the model allows) a few sample values per field.
 */
export const sourceFilesTable = pgTable(
  "source_files",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    fileName: text("file_name").notNull(),
    /** csv | excel | ddl | json | xml */
    kind: text("kind").notNull(),
    /** DDL dialect or other detail about the format, e.g. "SQL Server", "JSON Schema", "data dictionary". */
    format: text("format"),
    /** stated: the file declares its structure; inferred: the app worked it out from data; mixed: some of each. */
    structure: text("structure").notNull(),
    bytesTotal: bigint("bytes_total", { mode: "number" }).notNull().default(0),
    bytesRead: bigint("bytes_read", { mode: "number" }).notNull().default(0),
    rowsRead: integer("rows_read").notNull().default(0),
    problems: jsonb("problems").$type<SourceProblem[]>().notNull().default([]),
    problemCount: integer("problem_count").notNull().default(0),
    /** file: a real file the user added; demand: built by the app from what demand files use (no real file yet). */
    origin: text("origin").notNull().default("file"),
    /** For a source built from demand: the demand file it is named after. */
    demandFileId: integer("demand_file_id"),
    /** How many times the file was re-read from a newer version. */
    version: integer("version").notNull().default(1),
    /** Hash of the file's bytes when it was last read; the same bytes are not read again. */
    contentHash: text("content_hash"),
    /** Soft delete, so removing a source can be undone. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("source_files_model_idx").on(t.modelId)],
);

/** A table or record type in a source file. Nested JSON/XML record types point at their parent. */
export const sourceTablesTable = pgTable(
  "source_tables",
  {
    id: serial("id").primaryKey(),
    sourceFileId: integer("source_file_id")
      .notNull()
      .references(() => sourceFilesTable.id, { onDelete: "cascade" }),
    /** Stable key from the file (sheet name, schema.table, record path). Corrections and re-reads match on it. */
    origKey: text("orig_key").notNull(),
    name: text("name").notNull(),
    schemaName: text("schema_name"),
    /** Where in the file: sheet name, JSON path, XML element path. */
    path: text("path"),
    parentTableId: integer("parent_table_id"),
    definition: text("definition").notNull().default(""),
    /** stated | inferred */
    structure: text("structure").notNull(),
    rowCount: integer("row_count"),
    /** Keys the file states or the app found: primary and unique, by field origKey. */
    keys: jsonb("keys").$type<SourceKey[]>().notNull().default([]),
    ordinal: integer("ordinal").notNull().default(0),
    /** Built from demand: every demand file that uses this table. */
    demandFileIds: jsonb("demand_file_ids").$type<number[]>().notNull().default([]),
    /** Built from demand: the real source table that took over (same name), while that table is in the model. */
    replacedByTableId: integer("replaced_by_table_id"),
    /** The user reversed the take-over: keep this table even though a real table has the same name. */
    keepSeparate: boolean("keep_separate").notNull().default(false),
  },
  (t) => [index("source_tables_file_idx").on(t.sourceFileId)],
);

export const sourceFieldsTable = pgTable(
  "source_fields",
  {
    id: serial("id").primaryKey(),
    sourceTableId: integer("source_table_id")
      .notNull()
      .references(() => sourceTablesTable.id, { onDelete: "cascade" }),
    origKey: text("orig_key").notNull(),
    name: text("name").notNull(),
    ordinal: integer("ordinal").notNull().default(0),
    /** The type the file declares, or the one the app worked out (see typeOrigin). */
    sourceType: text("source_type").notNull(),
    typeOrigin: text("type_origin").notNull(), // declared | inferred
    /** Neutral logical type: String(40), Decimal(12,2), Integer, Date, Timestamp, Boolean ... */
    logicalType: text("logical_type").notNull(),
    nullable: boolean("nullable").notNull().default(true),
    isKey: boolean("is_key").notNull().default(false),
    /** How sure the app is about the type and key, 0..1, with the reason. */
    confidence: doublePrecision("confidence").notNull().default(1),
    confidenceNote: text("confidence_note").notNull().default(""),
    samples: jsonb("samples").$type<string[]>().notNull().default([]),
    stats: jsonb("stats").$type<FieldStats | null>(),
    /** Short hashes of distinct values read (id-like fields only), to measure overlap for suggested links. */
    valueHashes: jsonb("value_hashes").$type<string[]>().notNull().default([]),
    definition: text("definition").notNull().default(""),
    /** Built from demand: every demand file that uses this field. */
    demandFileIds: jsonb("demand_file_ids").$type<number[]>().notNull().default([]),
  },
  (t) => [index("source_fields_table_idx").on(t.sourceTableId)],
);

/**
 * A link between source tables: child fields point at parent fields. Declared links come from the file (DDL foreign
 * keys), nested links from JSON/XML nesting, suggested links from the app's matching. The user can confirm or reject.
 */
export const sourceLinksTable = pgTable(
  "source_links",
  {
    id: serial("id").primaryKey(),
    modelId: integer("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    childTableId: integer("child_table_id")
      .notNull()
      .references(() => sourceTablesTable.id, { onDelete: "cascade" }),
    parentTableId: integer("parent_table_id")
      .notNull()
      .references(() => sourceTablesTable.id, { onDelete: "cascade" }),
    childFieldIds: jsonb("child_field_ids").$type<number[]>().notNull().default([]),
    parentFieldIds: jsonb("parent_field_ids").$type<number[]>().notNull().default([]),
    /** declared | nested | suggested | user | demand (two fields joined in a demand file) */
    origin: text("origin").notNull(),
    /** suggested | confirmed | rejected */
    status: text("status").notNull(),
    /** Who set the status last: app | user. A user decision is never overwritten by re-suggesting. */
    decidedBy: text("decided_by").notNull().default("app"),
    score: doublePrecision("score").notNull().default(0),
    evidence: jsonb("evidence").$type<string[]>().notNull().default([]),
    /** For a link from demand: the demand files that join these fields. */
    demandFileIds: jsonb("demand_file_ids").$type<number[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("source_links_model_idx").on(t.modelId)],
);

/**
 * A user correction to something the app worked out, keyed by the object's origKey so it can be applied again when
 * the file is re-read.
 */
export const sourceCorrectionsTable = pgTable(
  "source_corrections",
  {
    id: serial("id").primaryKey(),
    sourceFileId: integer("source_file_id")
      .notNull()
      .references(() => sourceFilesTable.id, { onDelete: "cascade" }),
    /** table | field */
    objectKind: text("object_kind").notNull(),
    /** table origKey, or "tableOrigKey\u001ffieldOrigKey" for a field */
    objectKey: text("object_key").notNull(),
    property: text("property").notNull(),
    value: jsonb("value").$type<unknown>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("source_corrections_file_idx").on(t.sourceFileId)],
);

export type SourceFileRow = typeof sourceFilesTable.$inferSelect;
export type SourceTableRow = typeof sourceTablesTable.$inferSelect;
export type SourceFieldRow = typeof sourceFieldsTable.$inferSelect;
export type SourceLinkRow = typeof sourceLinksTable.$inferSelect;
export type SourceCorrectionRow = typeof sourceCorrectionsTable.$inferSelect;
