import {
  pgTable,
  serial,
  text,
  integer,
  boolean,
  doublePrecision,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/** How a target table is built from the sources (logical design only). Ids are source table, field and link ids. */
export type TableLineage = {
  sourceTableIds: number[];
  joins: { leftFieldIds: number[]; rightFieldIds: number[]; kind: string; linkId: number | null; note: string }[];
  filters: { expression: string; fieldIds: number[] }[];
  notes: string;
  demandItemIds: number[];
};
/** Which source fields a target column comes from, and how. */
export type ColumnLineage = { fieldIds: number[]; expression: string; demandItemIds: number[] };

export const modelsTable = pgTable("models", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  sourceType: text("source_type"),
  /** Keep a few sample values per source field (and send them to the AI). Off = structure and counts only. */
  keepSampleValues: boolean("keep_sample_values").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type SyncPair = { kind: "entity" | "attribute" | "constraint"; logicalId: number; physicalId: number; unpaired?: boolean };
/** A push or pull batch: which change rows it wrote and the sync marks it replaced, so undoing it restores the drift. */
export type SyncBatch = {
  changeIds: number[];
  prevMarks: Record<string, string | null>;
  /** Lineage links a pull set directly on physical objects, with the previous value. */
  lineage?: { table: "entity" | "attribute" | "constraint"; id: number; prev: number | null }[];
  at: string;
};
export type SyncState = { ignored?: string[]; pairs?: SyncPair[]; marks?: Record<string, string>; batches?: SyncBatch[] };

export const diagramsTable = pgTable("diagrams", {
  id: serial("id").primaryKey(),
  modelId: integer("model_id")
    .notNull()
    .references(() => modelsTable.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // logical | physical
  targetId: text("target_id"),
  sourceDiagramId: integer("source_diagram_id"),
  name: text("name").notNull(),
  status: text("status").notNull().default("ready"), // ready | converting | failed | cancelled
  statusMessage: text("status_message"),
  outputFormat: text("output_format"),
  /** Physical diagrams: "single" (one consumption model) or "medallion" (bronze/silver/gold layers with tracked transformations). */
  architecture: text("architecture").notNull().default("single"),
  /** Physical diagrams: when the last conversion finished. Compare treats changes after this (or a per-object sync mark) as drift. */
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
  /** Physical diagrams: compare/merge state against the logical source (ignored differences, manual pairings, per-object sync marks). */
  syncState: jsonb("sync_state").$type<SyncState>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const entitiesTable = pgTable("diagram_entities", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  schemaName: text("schema_name"),
  definition: text("definition").notNull().default(""),
  role: text("role").notNull().default("entity"),
  x: doublePrecision("x").notNull().default(0),
  y: doublePrecision("y").notNull().default(0),
  color: text("color"),
  sourceEntityId: integer("source_entity_id"),
  options: jsonb("options").$type<Record<string, string>>().notNull().default({}),
  /** Logical design built from sources: how this table is built from them. */
  lineage: jsonb("lineage").$type<TableLineage | null>(),
}, (t) => [index("diagram_entities_diagramId_idx").on(t.diagramId)]);

export const attributesTable = pgTable("diagram_attributes", {
  id: serial("id").primaryKey(),
  entityId: integer("entity_id")
    .notNull()
    .references(() => entitiesTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  dataType: text("data_type").notNull(),
  nullable: boolean("nullable").notNull().default(true),
  isPrimaryKey: boolean("is_primary_key").notNull().default(false),
  isUnique: boolean("is_unique").notNull().default(false),
  defaultValue: text("default_value"),
  definition: text("definition").notNull().default(""),
  ordinal: integer("ordinal").notNull().default(0),
  sourceAttributeId: integer("source_attribute_id"),
  checkExpression: text("check_expression"),
  allowedValues: jsonb("allowed_values").$type<string[]>().notNull().default([]),
  domainId: integer("domain_id"),
  /** Logical design built from sources: the source fields this column comes from. */
  lineage: jsonb("lineage").$type<ColumnLineage | null>(),
}, (t) => [index("diagram_attributes_entityId_idx").on(t.entityId)]);

/** Named keys and indexes on a table: ak = alternate key (unique), ie = inversion entry (non-unique index), check = table check. */
export const constraintsTable = pgTable("diagram_constraints", {
  id: serial("id").primaryKey(),
  entityId: integer("entity_id")
    .notNull()
    .references(() => entitiesTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  kind: text("kind").notNull(), // ak | ie | check
  attributeIds: jsonb("attribute_ids").$type<number[]>().notNull().default([]),
  expression: text("expression"),
  sourceConstraintId: integer("source_constraint_id"),
}, (t) => [index("diagram_constraints_entityId_idx").on(t.entityId)]);

/** Model-level reusable column definitions. */
export const domainsTable = pgTable("model_domains", {
  id: serial("id").primaryKey(),
  modelId: integer("model_id")
    .notNull()
    .references(() => modelsTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  dataType: text("data_type").notNull(),
  nullable: boolean("nullable").notNull().default(true),
  defaultValue: text("default_value"),
  checkExpression: text("check_expression"),
  allowedValues: jsonb("allowed_values").$type<string[]>().notNull().default([]),
  definition: text("definition").notNull().default(""),
});

/** Subject-area views of a diagram with their own member list and layout. */
export const submodelsTable = pgTable("diagram_submodels", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  definition: text("definition").notNull().default(""),
  sourceSubmodelId: integer("source_submodel_id"),
  /** Medallion diagrams: the layer this submodel shows (bronze | silver | gold). */
  layer: text("layer"),
  /** Nested submodels: the parent always holds every table of its children. Null = child of the main diagram. */
  parentId: integer("parent_id"),
}, (t) => [index("diagram_submodels_diagramId_idx").on(t.diagramId)]);

export const submodelMembersTable = pgTable("diagram_submodel_members", {
  id: serial("id").primaryKey(),
  submodelId: integer("submodel_id")
    .notNull()
    .references(() => submodelsTable.id, { onDelete: "cascade" }),
  entityId: integer("entity_id")
    .notNull()
    .references(() => entitiesTable.id, { onDelete: "cascade" }),
  x: doublePrecision("x").notNull().default(0),
  y: doublePrecision("y").notNull().default(0),
}, (t) => [index("diagram_submodel_members_submodelId_idx").on(t.submodelId)]);

/**
 * Views: free-form collections of tables from one diagram (the logical model, or one physical model with all its
 * layers), with their own layout. Unlike submodels, a table can be in any number of views. Nesting only organizes.
 */
export const viewsTable = pgTable("diagram_views", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  definition: text("definition").notNull().default(""),
  /** Parent view (organizing only). Null = top level. */
  parentId: integer("parent_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("diagram_views_diagramId_idx").on(t.diagramId)]);

export const viewMembersTable = pgTable("diagram_view_members", {
  id: serial("id").primaryKey(),
  viewId: integer("view_id")
    .notNull()
    .references(() => viewsTable.id, { onDelete: "cascade" }),
  /** Deleting a table removes it from every view. */
  entityId: integer("entity_id")
    .notNull()
    .references(() => entitiesTable.id, { onDelete: "cascade" }),
  x: doublePrecision("x").notNull().default(0),
  y: doublePrecision("y").notNull().default(0),
}, (t) => [uniqueIndex("diagram_view_members_view_entity_idx").on(t.viewId, t.entityId), index("diagram_view_members_entityId_idx").on(t.entityId)]);

export type ColumnMappingRow = { column: string; expression: string };

/**
 * Medallion diagrams: how data moves into a table from the layer before it (source -> bronze -> silver -> gold).
 * Kept as design metadata for now; later iterations generate dbt or pipeline code from it.
 */
export const transformationsTable = pgTable("diagram_transformations", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  fromLayer: text("from_layer").notNull(), // source | bronze | silver
  toLayer: text("to_layer").notNull(), // bronze | silver | gold
  targetEntityId: integer("target_entity_id").references(() => entitiesTable.id, { onDelete: "set null" }),
  sourceEntityIds: jsonb("source_entity_ids").$type<number[]>().notNull().default([]),
  /** Free text for upstream systems when fromLayer is "source" (e.g. "CRM.customers API"). */
  sourceSystem: text("source_system"),
  loadPattern: text("load_pattern").notNull().default("merge"), // append | overwrite | merge | scd2 | incremental
  logic: text("logic").notNull().default(""),
  columnMappings: jsonb("column_mappings").$type<ColumnMappingRow[]>().notNull().default([]),
  ordinal: integer("ordinal").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type ColumnPairRow = { parentAttributeId: number; childAttributeId: number };

export const relationshipsTable = pgTable("diagram_relationships", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  name: text("name").notNull().default(""),
  parentEntityId: integer("parent_entity_id")
    .notNull()
    .references(() => entitiesTable.id, { onDelete: "cascade" }),
  childEntityId: integer("child_entity_id")
    .notNull()
    .references(() => entitiesTable.id, { onDelete: "cascade" }),
  identifying: boolean("identifying").notNull().default(false),
  cardinality: text("cardinality").notNull().default("zero-or-more"),
  parentOptional: boolean("parent_optional").notNull().default(false),
  columnPairs: jsonb("column_pairs").$type<ColumnPairRow[]>().notNull().default([]),
}, (t) => [index("diagram_relationships_diagramId_idx").on(t.diagramId)]);

export const changesTable = pgTable("diagram_changes", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  actor: text("actor").notNull(), // user | architect | import | system
  action: text("action").notNull(), // create | update | delete | undo
  objectType: text("object_type").notNull(),
  objectId: integer("object_id"),
  objectName: text("object_name").notNull(),
  summary: text("summary").notNull(),
  before: jsonb("before"),
  after: jsonb("after"),
  reviewed: boolean("reviewed").notNull().default(false),
  undone: boolean("undone").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("diagram_changes_diagramId_idx").on(t.diagramId)]);

export type Model = typeof modelsTable.$inferSelect;
export type DiagramRow = typeof diagramsTable.$inferSelect;
export type EntityRow = typeof entitiesTable.$inferSelect;
export type AttributeRow = typeof attributesTable.$inferSelect;
export type RelationshipRow = typeof relationshipsTable.$inferSelect;
export type ChangeRow = typeof changesTable.$inferSelect;
export type ConstraintRow = typeof constraintsTable.$inferSelect;
export type DomainRow = typeof domainsTable.$inferSelect;
export type SubmodelRow = typeof submodelsTable.$inferSelect;
export type SubmodelMemberRow = typeof submodelMembersTable.$inferSelect;
export type ViewRow = typeof viewsTable.$inferSelect;
export type ViewMemberRow = typeof viewMembersTable.$inferSelect;
export type TransformationRow = typeof transformationsTable.$inferSelect;

/** What a saved diagram version holds: the diagram's own rows (with their ids) plus names of the outside things it uses. */
export type DiagramVersionContent = {
  entities: EntityRow[];
  attributes: AttributeRow[];
  constraints: ConstraintRow[];
  relationships: RelationshipRow[];
  submodels: SubmodelRow[];
  members: SubmodelMemberRow[];
  transformations: Omit<TransformationRow, "updatedAt">[];
  /** Names at save time, so a version that can no longer be restored can say what is gone. */
  refs: { domains: Record<string, string>; logicalEntities: Record<string, string>; demandItems: Record<string, string> };
};

/** A named snapshot of a diagram's content the user saved and can go back to. */
export const diagramVersionsTable = pgTable("diagram_versions", {
  id: serial("id").primaryKey(),
  diagramId: integer("diagram_id")
    .notNull()
    .references(() => diagramsTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  note: text("note").notNull().default(""),
  tableCount: integer("table_count").notNull().default(0),
  relationshipCount: integer("relationship_count").notNull().default(0),
  content: jsonb("content").$type<DiagramVersionContent>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("diagram_versions_diagramId_idx").on(t.diagramId)]);

export type DiagramVersionRow = typeof diagramVersionsTable.$inferSelect;
