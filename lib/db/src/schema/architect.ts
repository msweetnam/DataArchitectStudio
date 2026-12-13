import {
  pgTable,
  serial,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  index,
} from "drizzle-orm/pg-core";
import { diagramsTable } from "./models";

export const findingsTable = pgTable("diagram_findings", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  entityId: integer("entity_id"),
  attributeId: integer("attribute_id"),
  severity: text("severity").notNull(), // info | warning | critical
  source: text("source").notNull(), // lint | architect
  ruleId: text("rule_id"),
  message: text("message").notNull(),
  suggestion: text("suggestion"),
  status: text("status").notNull().default("open"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("diagram_findings_diagramId_idx").on(t.diagramId)]);

export const architectMessagesTable = pgTable("architect_messages", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  role: text("role").notNull(), // user | assistant | event
  content: text("content").notNull(),
  actions: jsonb("actions").$type<string[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("architect_messages_diagramId_idx").on(t.diagramId)]);

export const decisionsTable = pgTable("architect_decisions", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  entityId: integer("entity_id"),
  attributeId: integer("attribute_id"),
  objectName: text("object_name").notNull(),
  title: text("title").notNull(),
  rationale: text("rationale").notNull(),
  practiceRef: text("practice_ref"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("architect_decisions_diagramId_idx").on(t.diagramId)]);

export type TypeMappingRow = { logicalType: string; physicalType: string; notes?: string };

export const targetsTable = pgTable("targets", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  family: text("family").notNull(),
  description: text("description").notNull().default(""),
  persona: text("persona").notNull().default(""),
  namingConventions: text("naming_conventions").notNull().default(""),
  typeMappings: jsonb("type_mappings").$type<TypeMappingRow[]>().notNull().default([]),
  ordinal: integer("ordinal").notNull().default(0),
});

export const practicesTable = pgTable("target_practices", {
  id: serial("id").primaryKey(),
  targetId: text("target_id")
    .notNull()
    .references(() => targetsTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  category: text("category").notNull().default("general"),
  content: text("content").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  ordinal: integer("ordinal").notNull().default(0),
});

export const aiSettingsTable = pgTable("ai_settings", {
  id: integer("id").primaryKey(), // singleton row id = 1
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  apiKeyEnc: text("api_key_enc"),
  apiKeyHint: text("api_key_hint"),
  baseUrl: text("base_url"),
  awsRegion: text("aws_region"),
  awsAccessKeyIdEnc: text("aws_access_key_id_enc"),
  awsSecretAccessKeyEnc: text("aws_secret_access_key_enc"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type FindingRow = typeof findingsTable.$inferSelect;
export type ArchitectMessageRow = typeof architectMessagesTable.$inferSelect;
export type DecisionRow = typeof decisionsTable.$inferSelect;
export type TargetRow = typeof targetsTable.$inferSelect;
export type PracticeRow = typeof practicesTable.$inferSelect;
export type AiSettingsRow = typeof aiSettingsTable.$inferSelect;
