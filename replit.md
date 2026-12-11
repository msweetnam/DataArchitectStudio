# Data Architect Studio

An ER/Studio-style data modeling tool: import a logical model (DDL or Excel), edit it as an ER diagram, and have an AI "target architect" per platform (PostgreSQL, Azure OneLake/Fabric) convert it to a physical model that you edit together, with live review, chat and DDL output.

## Run & Operate

- Workflows: `artifacts/api-server: API Server` (Express, `/api`) and `artifacts/data-architect: web` (Vite, `/`)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `pnpm --filter @workspace/api-server test` — compare/sync tests (node:test + tsx) against a separate `<db>_test` database the runner creates and schema-pushes; seed fixtures in `artifacts/api-server/test/fixtures.ts`
- Required env: `DATABASE_URL`, `SESSION_SECRET` (encrypts stored AI keys), `AI_INTEGRATIONS_ANTHROPIC_*` (built-in AI provider)

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9, Express 5, PostgreSQL + Drizzle, Zod v4, Orval codegen
- Frontend: React + Vite, React Query, `@xyflow/react` (ER canvas), `@dagrejs/dagre` (auto layout)
- AI: Vercel AI SDK (`ai`, `@ai-sdk/anthropic|openai|amazon-bedrock`)

## Where things live

- API contract: `lib/api-spec/openapi.yaml`; DB schema: `lib/db/src/schema/`
- Server logic: `artifacts/api-server/src/lib/` — `architect.ts` (conversion, chat, live review), `ai.ts` (provider factory), `targetPacks.ts` (seeded knowledge packs + output formats per family), `generators.ts` (DDL output), `lint.ts` (rule-based findings), `modelStore.ts` (edits, change log, undo), `compare.ts` (logical ↔ physical matching and diff), `sync.ts` (push/pull/undo of compare batches), `importers/` (DDL + Excel), `sources/` (source file readers, link suggestions, source store), `demand/` (demand readers: SQL parser, Tableau/Power BI, AI read of reports/documents; matching; demand store), `design/` (target design from sources + demand: run/revise/propose, lineage problems, design view)
- Frontend: `artifacts/data-architect/src/pages/` and `src/components/wb/` (workbench)

## Architecture decisions

- AI is provider-agnostic: the model returns JSON (`reply`, `operations`, `decisions`, `findings`) and the server applies operations itself. No native tool calling, so Anthropic/OpenAI/Bedrock behave the same.
- Every edit writes a change_log row with before/after snapshots; undo replays the snapshot. User edits start `reviewed=false`; the frontend calls `/diagrams/:id/review` after ~4s idle and the architect pushes back on questionable edits.
- Target knowledge (persona, naming, type mappings, practices) is data and editable in the UI. Output generators are code, keyed by target `family` (`postgres`, `fabric`); a new family needs a generator.
- Physical conversion runs in-process in the background; diagrams stuck in `converting` are marked failed on server start.
- Keys/indexes/checks live in `diagram_constraints` (kind `ak` | `ie` | `check`); column-level checks and allowed values sit on the attribute. Deleting an attribute strips it from constraints and drops AK/IE left with no columns.
- Domains are model-level. Editing a domain pushes nullability/default/check/allowed values to every bound attribute, but data type only to logical attributes (physical columns keep their mapped type). Domain changes are logged on the logical diagram.
- Compare/merge: physical objects carry lineage (`sourceEntityId` / `sourceAttributeId` / `sourceConstraintId`) to logical ids. Matching is manual pair → lineage → normalized name (keys also by column set). A difference is "by design" when neither side changed that property since `diagrams.lastSyncedAt` (set when a conversion finishes) or the object's sync mark, or when it is only a naming/type-mapping difference. Ignores, pairs, marks and undo batches live in `diagrams.syncState`; ignore keys include a hash of the values so they lapse when values change.
- Push goes through the target architect (preview, then apply with decisions/findings); pull is deterministic (logical naming style and types inferred from the logical model) and logged as actor `system`.
- Medallion (lake targets, `supportsMedallion` by family): `diagrams.architecture = medallion`. Each table's layer is `options.layer` plus the layer as schema; Bronze/Silver/Gold submodels carry `layer`. Transformations (`diagram_transformations`) record each hop (source→bronze→silver→gold) with load pattern, logic and column mappings; they are design metadata outside the change log/undo (future: dbt generation). Medallion guidance lives in code (`medallion.ts`), not the editable target pack. Compare/sync matches the logical model against the silver layer only. Lint checks layer consistency (table with no loading transformation, unmapped or stale column mappings, bronze columns not used downstream), and the architect is told to ripple every change through the transformations and later layers.
- Submodels are view-only subsets of a diagram with their own member positions; they are not in the change log or undo. Conversion copies submodels (and their nesting) to the physical diagram.
- Sources (`lib/sources/`): files are streamed to the server and read, never stored — only structure, counts and (unless the model's `keepSampleValues` is off) a few samples and value fingerprints. Delimited files: the browser sends at most 64 MB and the server profiles up to 200k rows; JSON/Excel/DDL are read whole up to 100 MB, XML scanned to 64 MB. Each file is "stated" (DDL, JSON Schema, XSD, template, data dictionary) or "inferred". Tables/fields carry an `origKey` from the file; corrections are stored by origKey so a re-read updates in place and re-applies them. Suggested links (name + type group + value-fingerprint overlap) stay `suggested` until the user decides; a user decision is never re-suggested or changed. Removing a source is a soft delete (undo = restore).
- Demand (`lib/demand/`): files that show how data is used (analyst SQL, Tableau/Power BI, PDFs/screenshots/Office docs read by the AI — the AI gets only table.column names, never values). Items (measure/attribute/filter/grain/join/kpi) are keyed by what they compute (measure = aggregation + field ids), so the same measure from several files is one item with several refs. Names match tolerating schema prefix, plurals and case; unsure matches are assumptions. A field no source has is built from demand in a source file with `origin = demand`, shared across demand files by table name; a real source with the same table name takes over at read time (`replacedByTableId`), reversible via `keepSeparate`. Demand files and items are soft-deleted.
- Target design (`lib/design/`): the architect designs into the model's logical diagram through the change log. Tables/columns carry `lineage` (source tables, joins, filters, source fields, expression, demand items served); the AI references data only by handles (T/F/L/D ids) and file text sits inside `<<<DATA ... DATA>>>` as data only. Bus matrix, conformed dimensions, coverage and problems are computed at read time; problems (removed source, rejected/deleted link, missing field) are synced into findings with source `lineage` on every sources/demand change, relint and undo. Assumptions (merge/interpretation/left_out) can be reversed or replaced, which runs a revision. Later source/demand changes only create proposals (new field in a table a target is built from → deterministic add_column; the rest via AI); nothing changes until the user applies one.
- Submodel hierarchy (`lib/submodels.ts`): submodels nest via `parentId`; the main diagram holds every table, a parent holds every table of its children, and siblings never share a table (adding moves the table out of siblings and adds it to all ancestors; removing also removes from descendants). At the top level, medallion layer submodels do not compete with plain submodels. A layer submodel and everything under it only accept tables of that layer. Deleting a submodel moves its children up.

## Product

- Import DDL (Postgres/SQL Server/MySQL/Oracle-ish) or Excel (downloadable template); sample "Retail Orders" model is seeded.
- ER workbench: Shift-drag lasso selection (move, move to submodel, copy to another diagram/model, delete, chat focus on the whole selection); drag tables from the canvas or explorer onto submodel rows; crow's-foot notation, key migration on relationship create, findings overlay, history/undo, output panel.
- Findings: "Resolve" sends the finding to the architect chat to fix (architect findings are marked resolved only if it applied a change; lint findings clear on re-lint); "Dismiss" just hides it.
- Alternate keys (AK), inversion entries (IE), check constraints and allowed-value lists; reusable domains; submodels (subject-area views with their own layout).
- Compare & merge (`/models/:id/compare/:physicalId`): push logical changes to physical through the architect, pull physical changes to logical, ignore, pair/unpair, undo a batch. Physical tabs show an out-of-sync count.
- Sources (`/models/:id/sources`, plus a Sources section on the model page): add CSV/delimited, Excel, DDL, JSON, XML by browsing or drop; List and Diagram views grouped by file; field corrections, link confirm/reject with evidence, re-read with a change summary, remove with preview and undo. Fixtures in `artifacts/api-server/test/sources/`, tests in `test/sources.test.ts`.
- Demand (`/models/:id/demand`, plus a Demand section on the model page): add files with a Cancel button; Together (each item once, most-used first), By file, Assumptions (change or confirm a match, reverse a takeover) and Unused data views; rename, merge, split, remove, mark important. Sources built from demand show a badge, the demand files that use each table, and a View script action. Fixtures in `artifacts/api-server/test/demand/`, tests in `test/demand.test.ts` (AI tests skip when AI is not configured).
- Target design (`/models/:id/design`, plus a section on the model page): start with Cancel and progress, Overview (summary, bus matrix, processes), Tables (lineage with editable joins, column sources), Demand coverage, Assumptions (reverse / assume instead), Changes (problems, proposals to apply or dismiss). The workbench properties panel shows a table's sources and a column's source fields (physical columns trace through their logical column). Seeded sample "Retail sources and demand". Tests in `test/design.test.ts` (fixed design + real-AI test that skips without AI).
- Medallion option for OneLake conversions: bronze/silver/gold layers, layer switcher on the canvas, Transformations tab (editable; architect chat keeps them in step).
- Targets: PostgreSQL DDL; OneLake → Lakehouse Spark SQL, Lakehouse PySpark notebook, Warehouse T-SQL.
- Settings: built-in Replit AI (Anthropic, billed to Replit credits), or own Anthropic/OpenAI keys, or AWS Bedrock.

## User preferences

- Single user, no login.

## Gotchas

- Generated DDL: every constraint/index name goes through the per-script name registry in `generators.ts` (unique across the script, cut to 63 bytes / 128 chars with a hash). The PySpark notebook embeds statements built from the model (never split SQL text) in escaped triple-quoted strings; Spark string literals escape backslashes. `test/ddl.test.ts` runs the generated PostgreSQL DDL inside BEGIN/ROLLBACK and executes the notebook under Python with a stub `spark`.

- `zod` must stay external in `artifacts/api-server/build.mjs`: bundling mixes `zod`, `zod/v4` and `zod/v4/mini` (from the AI SDK) and crashes at startup with "Class2 is not a constructor".
