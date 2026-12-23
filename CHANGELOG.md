# Data Architect Studio — versions

The version shows in the browser title bar and at the bottom of the sidebar (`artifacts/data-architect/src/version.ts`).
New functionality bumps the minor number; fixes bump the patch number.

## 1.23.0 — 2026-12-22
- Create confirmed, single-field or composite links on Sources. Review and delete your links on List or Diagram. Update logical model uses the link, and deleting it flags dependent joins.

## 1.22.6 — 2026-12-22
- The empty Workspace explains all four ways to start a model and links to New model.

## 1.22.5 — 2026-12-22
- Every demand file picker now offers .pgsql and .tsql alongside .sql and .hql.

## 1.22.4 — 2026-12-22
- AWS Bedrock now uses the saved Base URL for model requests and Test connection. Leave it blank for the regional default.

## 1.22.3 — 2026-12-22
- Physical builds and updates stay marked as running across a server restart, including while waiting for the next step. Stopped work no longer suggests deleting or regenerating the diagram.

## 1.22.2 — 2026-12-22
- Clarified sample retention on the model and Sources pages: samples help display values and suggest links, never go to AI, and are cleared when switched off.

## 1.22.1 — 2026-12-22
- The model page and diagram now share the same Stop confirmation. Finished steps are kept in the physical model and the remaining steps can be continued later.

## 1.22.0 — 2026-12-18
- Search and filter Submodels, Views, Tables / Entities, Relationships and Domains independently. Jump to any search, see matching counts and clear all explorer filters without changing the diagram.

## 1.21.0 — 2026-12-18
- Side panes can be hidden, collapsed, maximized, resized, floated and docked. AI chat and Decisions open independently. Use Panes to restore a drawer or reset the layout.

## 1.20.0 — 2026-12-18
- Collapse and expand Tables or Entities in the explorer. In Processes, select all, only search matches, or none. None hides all tables; Show all tables restores the current scope and saved layout.

## 1.19.0 — 2026-12-18
- Restored Processes in logical and physical diagrams. Search and combine bus-matrix processes within the current diagram, view, submodel or layer. Sort by name, table count or demand served.
- Focus opens a temporary constellation. Show all discards moves and layout changes, Keep layout saves positions in the current scope, and Save as view creates a separate arrangement.

## 1.18.0 — 2026-12-14
- Three new design styles for the logical model, each with its own architect (persona, naming conventions and practices editable under Architects):
  - Time series: measurement tables keyed by series and time, with tags (low-cardinality series identifiers) kept apart from fields (the measured values), retention and downsampling notes, rollups at the intervals the demand reads, and series tables for descriptive data.
  - Document: collections that embed or reference sub-documents based on the access patterns in the demand. Embedded objects and arrays are members under their parent field (`customer.email`, `lines.sku`).
  - Key-value: item types designed from the access patterns, with partition and sort key formats (for example `CUSTOMER#<cust_no>` / `ORDER#<order_date>#<order_no>`), the item shape per pattern and secondary indexes.
- The logical diagram shows nested structures: members are indented under their parent field, and embedded objects are marked `{}` and arrays `[]`.
- The design page overview shows each style's own summary: measurements, rollups and series with their keys, tags, fields, retention and downsampling; collections as field trees with their access patterns and references; key-value tables with each item type's keys and indexes, plus every access pattern. Table details list the style's options.
- Each style has its own checks, which also appear as findings on the logical diagram. Time series checks cover a missing time column or series key, tags that are measured values, no fields, missing retention or downsampling, and rollups without a source, an interval or demand. Document checks cover missing access patterns, members without an object or array parent, empty structures, arrays that are also collections and embedding without a reason. Key-value checks cover a missing or constant partition key, hot partitions, key parts that are not attributes and missing access patterns or table.
- DDL does not apply to these styles, so the design page has an Output tab and Export offers a logical description instead: a JSON description of measurements, rollups and series for time series, a JSON Schema per collection for document, and a JSON access model (tables, item types, keys, indexes and access patterns) for key-value.
- Generate physical implements these models on the relational platforms as designed (no physical targets for document or key-value databases).

## 1.17.0 — 2026-12-14
- Two new design styles for the logical model, each with its own architect (persona, naming conventions and practices editable under Architects):
  - Lakehouse: a raw layer that lands each source table as-is, a cleaned layer of conformed entities with their merge keys, partitioning and history (none, SCD2 or append), and a serving layer modeled for its consumers from the demand (star schemas or consumer-shaped tables).
  - Data lake: a raw zone of file-oriented datasets landed exactly as the sources send them, with file formats, load-date partitioning and schema-on-read notes, and a curated zone of typed, partitioned datasets for the demand.
- Lineage, assumptions, automatic updates and the logical chat work as for the other styles. Bronze, silver and gold names are read as the matching zone.
- The design page overview shows the layers or zones with each table's format, merge keys, partitioning, history and consumers, plus the style's own checks: tables without a zone, raw tables that are reshaped or keyed, partition or merge-key columns that do not exist, partitioning by a key, missing formats or schema-on-read notes, cleaned tables without merge keys or history, SCD2 tables without effective dates and serving tables that serve no one. The checks also appear as findings on the logical diagram.
- Physical conversion implements both styles as designed, keeping partitioning and merge keys; in a medallion, raw becomes bronze, cleaned or curated silver, and serving gold.

## 1.16.0 — 2026-12-14
- Amazon Athena and Amazon EMR are new platforms for "Generate physical model" (tables on S3, registered in the AWS Glue Data Catalog), each with its own architect and an editable knowledge pack in Settings: naming, type mappings, table formats (Iceberg, Parquet, ORC), partitioning, S3 locations, keys that are not enforced, file sizes and maintenance, plus the Kimball implementation practices. Both offer the bronze/silver/gold medallion option like OneLake, and their architects convert, chat, review and work with Compare like the other platforms.
- Athena DDL output: CREATE DATABASE for each Glue database, Iceberg tables (CREATE TABLE ... 'table_type' = 'ICEBERG' with partition transforms such as day(col) or bucket(16, col)) and CREATE EXTERNAL TABLE for Parquet and ORC (partition columns in PARTITIONED BY, with a reminder to register partitions), S3 locations, compression and column comments.
- EMR outputs: Spark SQL DDL (USING iceberg, parquet or orc, with the Glue and Iceberg settings to run it) and a PySpark script that builds the Spark session and creates every database and table. Keys, foreign keys, checks and indexes are listed as comments in all S3 scripts.
- On Athena and EMR diagrams, Properties has an "S3 table" section to set each table's format, partitioning, S3 location and compression.
- Review flags S3 lake problems: types the engine lacks, names that are not lowercase (the Glue catalog lowercases them), Athena reserved words, table options it cannot use, partitioning by the primary key, and indexes and checks that are not enforced.

## 1.15.1 — 2026-12-14
- Dragging tables on very large diagrams is smoother: zoomed out, relationship lines are drawn as thin plain lines without their end marks or dashes (they come back when you zoom in or select a line), and moving a table no longer redraws the panels and dialogs around the diagram.

## 1.15.0 — 2026-12-14
- Export button in the diagram toolbar: download the diagram's DDL in any of its formats (PostgreSQL DDL; Redshift DDL; for OneLake: Spark SQL, PySpark notebook or Warehouse T-SQL; for a logical model: ANSI SQL DDL).
- With a view, submodel or medallion layer open, Export offers just its tables (relationships to tables outside it are left out) as well as the whole diagram. The Output panel also shows only the open view's or submodel's tables.
- Each physical model on the model page has its own Export button with the same format choice.
- Downloaded files are named after the model, diagram, view or submodel (if any) and format, e.g. `sales-sales-postgres-gold-postgres-ddl.sql`.

## 1.14.0 — 2026-12-14
- Versions (toolbar): save a diagram as a named version with an optional note, and go back to it later. The list shows each version's name, date, table and relationship count.
- A version keeps tables, columns, keys, indexes, checks, relationships, positions and submodels (and transformations on medallion diagrams).
- Restoring replaces the diagram's content as one step in History; Undo puts the previous content back. The restored changes count as your edits in compare/sync and on the logical model.
- A version that relies on something that is gone (a deleted domain, logical tables a physical version traces to, removed source fields or demand items) can't be restored and says why.
- Versions can be renamed and deleted.

## 1.13.0 — 2026-12-14
- Design styles: when you generate or redesign the logical model you choose its style. Star schema (OLAP) is the default and works as before, designed by the Kimball architect. OLTP (normalized) is designed by the new OLTP architect: a third-normal-form model of entities with surrogate and natural keys, unique keys, reference tables for coded values, associative entities for many-to-many relationships and auditing columns, built from the same sources and demand with the same lineage, assumptions and automatic updates.
- The OLTP architect has its own persona, naming conventions and practices, editable under Architects like the Kimball architect.
- The style shows on the model page, the design page and the diagram toolbar. Updates keep the model's style; changing it means redesigning from scratch.
- The design page overview adapts: star schemas show the bus matrix and business processes; OLTP models show their subject areas and normalization issues (repeating groups, entities without a natural key, attributes copied from a parent, missing auditing columns, star roles in a normalized model). These checks also appear as findings on the logical diagram; a fact without a grain is flagged on star schemas.
- Physical conversion (single and medallion) implements an OLTP model as normalized: keys, unique constraints, foreign keys and audit defaults, with silver holding the normalized entities in a medallion.

## 1.12.0 — 2026-12-14
- Layout is now a menu: Constellation, Grid, Alphabetical and Left-to-right flow. The tick shows the last layout you chose, and L repeats it (remembered in this browser).
- Constellation draws one star per business process from the bus matrix: the process's fact or facts in the middle, its dimensions, bridges and outriggers around them. Conformed dimensions sit between the stars that share them, and tables in no process go below. Physical diagrams use the processes of the logical facts their tables came from; diagrams without a bus matrix work the processes out from their facts. A diagram with no facts gets the left-to-right flow.
- Grid puts the tables in an even, compact grid in their current reading order; Alphabetical does the same ordered by name.
- Large diagrams still lay out in the background with the busy indicator, whichever layout you choose.

## 1.11.0 — 2026-12-14
- Views: your own collections of tables, next to submodels. A table can be in any number of views, e.g. every table of a business process, plus its bronze and silver feeder tables.
- A view belongs to one model: the logical model or one physical model (a medallion model with all its layers counts as one). Tables of another model can't be added; the explorer and the model page say which model each view belongs to.
- Create, rename, delete and nest views in the explorer's Views section or in the new Views section on the model page. Nesting only organizes; deleting a view keeps its tables and moves nested views up.
- Opening a view shows just its tables and the relationships between them, with its own layout. Edits there are real edits to the tables; a new table created there joins the view.
- Add tables by dragging them (from the explorer or the canvas) onto a view, with "Add to view" on selected tables, or with "Add related" (tables linked by a relationship) and, on medallion models, "Add feeders" (the bronze and silver tables that load them through transformations).
- Deleting a table takes it out of every view; undo puts it back.

## 1.10.0 — 2026-12-14
- Amazon Redshift is a new platform for "Generate physical model", with its own architect and an editable knowledge pack in Settings: naming, type mappings to Redshift types, distribution styles and keys, sort keys, column encoding, compact types and informational constraints, plus the Kimball implementation practices. The Redshift architect converts, chats, reviews, and pushes and pulls through Compare like the other platforms.
- Redshift DDL output (download and export): CREATE SCHEMA and CREATE TABLE with DISTSTYLE, DISTKEY, compound or interleaved SORTKEY and ENCODE, informational primary, unique and foreign keys, and table and column comments. Types from other platforms are translated (text becomes VARCHAR(65535), uuid CHAR(36), json SUPER). Checks and indexes, which Redshift does not have, are listed as comments; a partitionBy option becomes the sort key.
- On Redshift diagrams, Properties has a "Redshift distribution & sort" section to set the distribution style and key, sort key and style, and column encodings for a table.
- Review flags Redshift problems: types Redshift lacks (TEXT cutting values at 256), reserved and mixed-case names, distribution or sort keys that name missing columns, indexes and check constraints.

## 1.9.0 — 2026-12-14
- A "Lines" control in the diagram toolbar chooses which relationship lines show: all relationships, relationships between the tables in view, relationships of the selected tables only, or none. A relationship you pick in the explorer or properties always shows. The choice is remembered per diagram while the app is open.
- Selecting a table anywhere (on the canvas, by lasso, in the model explorer, or from a properties or findings link) selects it everywhere: the canvas and the explorer highlight the same tables.
- With "selected tables only", the tables related to the selection slide next to it without overlapping other tables. Leaving the mode or changing the selection puts them back, unless you moved them yourself. The move is not saved; "Keep this arrangement" saves it as the diagram's layout.

## 1.8.0 — 2026-12-14
- The diagram stays responsive on large models (hundreds of tables, thousands of columns): selecting, dragging, panning and zooming redraw only the tables and lines that change.
- Zoomed out, tables show their name, markers and column count; zoomed out further they become named boxes. Full column lists come back once you zoom in far enough to read them.
- Tables with many columns show their keys and the first 20 other columns, with "+N more" to show the rest (remembered while the diagram is open). A selected column always stays visible.
- Layout (L) on a large diagram runs in the background with a busy indicator, and can't be started twice.
- The overview map starts hidden on diagrams with more than 250 tables; the map button in the toolbar shows or hides it.

## 1.7.0 — 2026-12-13
- Layout (L) draws dimensional models as stars: each fact in the middle of its dimensions, spread around it to stay compact. Dimensions shared by several facts sit between the facts that use them, and facts that share the most dimensions sit next to each other. Bridges and outriggers sit just outside their dimension. Works on Kimball logical models, gold layers and physical star schemas; other diagrams keep the left-to-right layout.

## 1.6.0 — 2026-12-13
- When a real file takes over a table worked out from demand, the update's review lets you choose the column types: use the file's types, keep the guessed types, or widen types the file worked out from few rows (under 1,000 values) to a standard size that is never smaller than the guess. Each column shows its guessed type, the file's type (and how many values it came from) and the widened type.
- The type choice is part of the update: undoing the update puts the guessed types back, and a column whose type you changed since keeps your type.

## 1.5.0 — 2026-12-13
- Big conversions run faster: more steps run side by side (starting at 8 and growing while the AI provider keeps up), and the first step, which runs alone, is smaller.
- When the AI provider is throttling requests, the architect waits (as long as the provider asks), runs fewer steps at once and tries the throttled step again instead of failing the job.
- The estimate shown before a job starts, and the time left while it runs, are worked out from how long earlier steps of the same kind of job really took.

## 1.4.0 — 2026-12-13
- The architect works on models of any size, with any AI model chosen in Settings. Conversion to physical, pushing logical changes, updating a physical model, and designing the logical model from sources run in steps sized to the AI model's limits.
- Each finished step is saved. Stop keeps what is done; Continue picks up from the last finished step, also after a server restart. Re-running skips steps whose inputs did not change.
- While a job runs you see the estimate it started with, the current step, steps left and time left; progress survives closing the page.
- A reply that was cut off is never applied, saved or shown: the work is retried in smaller steps, and you are told if a table still could not be done. Chat says plainly when it could not finish (nothing is changed), and live review shows when it could not review an edit, with Retry.
- The architect sees a summary of the whole model plus full detail for the part in hand, and can look up any other table, so it does not guess about tables it has not seen. Every recorded decision and active design assumption reaches every job, however many there are.
- After a job you can see what it covered: table counts, and which tables were left out and why. After a stepped job a consistency check raises findings for the same thing designed twice under two names, a source field mapped two ways, and mixed naming or type choices.
- Large models stay responsive: the explorer and compare lists render as you scroll, the diagram draws only what is on screen, and compare matching no longer slows down with model size.
- Unchanged source and demand files are not read again.

## 1.3.0 — 2026-12-11
- When a real source file takes over a table that was worked out from demand, the logical model moves over to it: tables and columns now trace to the real fields, guessed column types are replaced by the file's types, and the change shows under Changes as one update to accept or undo, with a review of what moved (fields carried over, fields still from demand, new fields in the file).
- Keeping the tables apart, or removing the real file, moves the logical model back to the table built from demand.

## 1.2.0 — 2026-12-11
- A new model can start from demand files alone (reports, SQL, dashboards): the tables are worked out from them, and the logical model can be generated without any source file.

## 1.1.0 — 2026-12-11
- Tables that are out of sync with the logical model are marked on the physical diagram.
- A change handed to the sources can be taken back from the diagram ("Make mine win again").

## 1.0.0 — 2026-12-11
Starting point for version numbers. Includes:
- Model page in three steps: sources and demand → generate/update logical model (or redesign from scratch) → generate/update a physical model per platform (PostgreSQL, OneLake single, OneLake medallion).
- Sources, demand, Kimball logical design with automatic flagged updates, manual changes that win over sources (lock badges, Your changes in Properties).
- Physical architects, compare and merge, DDL output, medallion layers and transformations.
