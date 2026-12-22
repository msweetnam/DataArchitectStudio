# Data Architect Studio: architecture

This document describes how Data Architect Studio is built and how its parts work together. It describes version 1.22.0 (commit `d2f3801`, 22 December 2026). The code is the authority. Where this document and the code disagree, the code wins and this document needs fixing.

For how to use the app, see the [user guide](user-guide.md).

## Contents

1. [What the app is](#1-what-the-app-is)
2. [Design principles](#2-design-principles)
3. [System at a glance](#3-system-at-a-glance)
4. [Repository layout](#4-repository-layout)
5. [Technology](#5-technology)
6. [Running the app](#6-running-the-app)
7. [The API](#7-the-api)
8. [Data model](#8-data-model)
9. [How the main flows work](#9-how-the-main-flows-work)
10. [AI integration](#10-ai-integration)
11. [Long-running work: stepped jobs](#11-long-running-work-stepped-jobs)
12. [The web client](#12-the-web-client)
13. [Testing](#13-testing)
14. [Security and operations](#14-security-and-operations)
15. [Known limitations and gaps](#15-known-limitations-and-gaps)

## 1. What the app is

Data Architect Studio is a web application for designing data models. You give it two kinds of evidence:

- **Sources** show what data exists: CSV and other delimited text, Excel workbooks, DDL scripts, JSON and XML.
- **Demand** shows how the data is used: analyst SQL, report exports (PDF, screenshots, Excel), Tableau and Power BI reports, and requirement documents.

From this evidence an AI "architect" designs a **logical model** in a design style you choose: star schema, normalized OLTP, lakehouse, data lake, time series, document or key-value. Platform architects then implement the logical model as **physical models** for PostgreSQL, Microsoft Fabric (OneLake), Amazon Redshift, Amazon Athena or Amazon EMR. The app generates DDL, Spark SQL or PySpark code for each physical model. Every designed table and column records where it comes from.

You can edit any model by hand in an ER diagram editor. The AI never writes to a model directly. It returns a list of operations, and the server checks them and applies them through the same change log your own edits use. So every change, yours or the AI's, is recorded and can be undone.

The app is single-user. It has no sign-in.

## 2. Design principles

These rules shape most of the code. They are recorded in `replit.md` and show in the behavior of `lib/design` and `lib/sources`.

1. **The app never forces a decision.** Structure and links it works out from data are marked as worked out or unconfirmed. You confirm, reject or correct them.
2. **Calls the AI makes without asking are recorded as assumptions.** You can reverse one, or say what to assume instead, and the architect changes the model to match.
3. **Removals show what they break first.** Removing a source shows what goes with it, and a toast offers undo.
4. **Your edits win while locked.** Your own edits to the logical model are kept. While locked, they win when the sources disagree.
5. **One change log.** Every change to a model's content is recorded with before and after snapshots. Undo, versions, compare and live review all build on it.
6. **Long AI work survives stops and restarts.** It runs as jobs in steps. Finished steps are saved, and a stopped job can continue.
7. **Source files are not stored.** The app keeps their structure, counts and, if you allow it, a few sample values per field.

## 3. System at a glance

```mermaid
flowchart LR
  B["Browser<br/>React single-page app"] -- "/api: JSON and file uploads" --> A["API server<br/>Node.js and Express"]
  B -- "/: static files" --> W["Web app files<br/>built by Vite"]
  A --> P[("PostgreSQL")]
  A -- "prompts and replies" --> AI["AI provider<br/>built-in, Anthropic,<br/>OpenAI or AWS Bedrock"]
```

- The web app calls the API with relative `/api/...` paths. In the hosted setup a path router sends `/api` to the API server and everything else to the web app. The Vite dev server has no proxy, so any other setup needs a reverse proxy that does the same split.
- The API server keeps all state in PostgreSQL. Running jobs are the one thing held in memory, and they resume when the server starts.
- Only the API server talks to the AI provider. The browser never does.

## 4. Repository layout

The repository is a pnpm workspace.

| Path | What it holds |
|---|---|
| `artifacts/api-server` | The API server. `src/routes` has one file per area, `src/lib` holds the logic, `test` holds the server tests and their fixture files. |
| `artifacts/data-architect` | The web app. `src/pages` has one file per screen, `src/components` holds the parts, grouped by screen. |
| `artifacts/mockup-sandbox` | A preview server for design mockups, served at `/__mockup`. Not part of the product. |
| `lib/api-spec` | `openapi.yaml`, the API contract, and the code generation config. |
| `lib/api-zod` | Generated Zod schemas. The server validates request bodies with them. |
| `lib/api-client-react` | Generated React Query hooks and the fetch wrapper the web app uses. |
| `lib/db` | The database schema (`src/schema`) and connection (`src/index.ts`). |
| `scripts` | Workspace scripts. `post-merge.sh` installs dependencies and pushes the schema. |
| `replit.md` and `.agents/memory` | Build notes kept with the code: decisions, rules and known gaps. |
| `CHANGELOG.md` | Release notes from 1.0.0 to the current version. |

Inside the API server, `src/lib` is organized like this:

| Module | Responsibility |
|---|---|
| `ai.ts`, `crypto.ts` | AI provider clients, request sizing, error descriptions; encryption of stored keys |
| `architect.ts` | The architect chat, live review, and `applyOperations`, which turns AI operations into model changes |
| `modelStore.ts` | Reads and writes model content through the change log; undo |
| `conversion.ts`, `medallion.ts`, `consistency.ts` | Logical to physical conversion, medallion layers, consistency checks after conversion |
| `compare.ts`, `sync.ts`, `pushJob.ts` | Compare logical and physical models, push and pull changes, update from the logical model |
| `jobs/` | The stepped job engine, pacing, batch splitting and job handlers |
| `sources/` | Reading source files, inferring structure and types, suggesting links, corrections |
| `demand/` | Reading demand files (parsed or by the AI), demand items and their bindings to source fields |
| `design/` | Logical design from sources and demand, design styles, assumptions, automatic updates, manual changes, lineage problems |
| `generators.ts`, `nosqlOutput.ts` | DDL, Spark SQL, PySpark and JSON output |
| `lint.ts`, `lintStyles.ts` | Rule-based checks that produce findings |
| `targetPacks.ts` | The architect knowledge packs, seeded on start |
| `submodels.ts`, `views.ts`, `versions.ts`, `copyEntities.ts` | Submodels, views, saved versions, copying tables between diagrams |
| `importers/` | DDL and Excel template parsing, shared by source reading |
| `seed.ts` | Start-up seeding and sample models |

## 5. Technology

| Area | Choice |
|---|---|
| Workspace | pnpm workspaces, Node.js 24, TypeScript 5.9 |
| API server | Express 5, pino logging, Zod 4 validation, bundled with esbuild (`artifacts/api-server/build.mjs`) |
| Database | PostgreSQL 16 with Drizzle ORM. The schema is applied with `drizzle-kit push`. There is no migrations folder. |
| API contract | OpenAPI 3.1 in `lib/api-spec/openapi.yaml`. Orval generates the Zod schemas and the React Query hooks. |
| Web app | React 19, Vite 7, wouter routing, TanStack React Query 5, Tailwind CSS 4, shadcn/ui components |
| Diagram canvas | `@xyflow/react`. Automatic layout uses `@dagrejs/dagre` in a web worker. |
| AI | The `ai` SDK package with its Anthropic, OpenAI and Amazon Bedrock providers |
| File reading | exceljs for Excel, jszip for Office and BI packages, node-sql-parser for SQL, sax for XML |

## 6. Running the app

### 6.1 Hosted setup

The app is set up to run on Replit. The settings are in `.replit` and in each artifact's `.replit-artifact/artifact.toml`.

| Service | Development | Production |
|---|---|---|
| API server | `pnpm --filter @workspace/api-server run dev` on port 8080, serving `/api`. The dev script builds once and starts; it does not watch files. | Build with `pnpm --filter @workspace/api-server run build`. Run `node --enable-source-maps artifacts/api-server/dist/index.mjs` with `PORT=8080`. Start-up health check: `/api/healthz`. |
| Web app | `pnpm --filter @workspace/data-architect run dev` on port 25365 with `BASE_PATH=/`. | Build with `pnpm --filter @workspace/data-architect run build`. Served as static files from `artifacts/data-architect/dist/public`, with every path rewritten to `/index.html`. |

The deployment target is autoscale. After a merge, `scripts/post-merge.sh` runs `pnpm install --frozen-lockfile` and then `pnpm --filter db push` to bring the database schema up to date.

### 6.2 Running somewhere else

You need Linux, Node.js 24, pnpm 10 and PostgreSQL 16.

- `pnpm-workspace.yaml` overrides strip native binaries for platforms other than Linux x64. Installing on Windows or macOS gives a broken install. Use Linux, or a Linux container.
- Apply the schema with `pnpm --filter @workspace/db run push`.
- Put a reverse proxy in front of both services: `/api` to the API server, everything else to the web app. The web app expects to reach the API on the same origin.
- Without an AI provider the app still runs. Reading sources and parsed demand, editing, lint, compare, pull and export all work. Designing, converting, chat, live review, push plans and reading reports need a provider.

### 6.3 Environment variables

| Variable | Read by | Required | Purpose |
|---|---|---|---|
| `DATABASE_URL` | API server, `lib/db` | Yes | PostgreSQL connection string. The connection module throws if it is missing. |
| `PORT` | API server, web app | Yes | Port to listen on. |
| `BASE_PATH` | Web app (Vite) | Yes | Base path the web app is served under, `/` in the hosted setup. |
| `SESSION_SECRET` | API server | To store keys | Key material for encrypting stored AI credentials (AES-256-GCM, key derived with SHA-256). Saving a key fails without it. Changing it makes stored keys unreadable. |
| `AI_INTEGRATIONS_ANTHROPIC_BASE_URL`, `AI_INTEGRATIONS_ANTHROPIC_API_KEY` | API server | For the built-in provider | Endpoint and key behind the "Built-in (Replit AI)" provider. |
| `ARCHITECT_REQUEST_TOKENS` | API server | No | Overrides the per-request token budget worked out from the model name. |
| `ARCHITECT_STEP_CONCURRENCY` | API server | No | How many steps of one job may run at once. Defaults differ by job: conversion 16, push and update 4, design 3. |
| `ARCHITECT_START_CONCURRENCY` | API server | No | Starting number of AI calls in flight across all jobs. Default 8. |
| `ARCHITECT_MAX_CONCURRENCY` | API server | No | Upper bound on AI calls in flight. Default 16. |
| `ARCHITECT_THROTTLE_BACKOFF_MS` | API server | No | Pause after the provider throttles, when it gives no Retry-After. Default 5000. |
| `LOG_LEVEL` | API server | No | pino log level. |
| `NODE_ENV` | Both | No | `production` or `development`. |
| `TEST_DATABASE_URL` | Server tests | No | Database for tests. Without it, the tests use `DATABASE_URL` with `_test` added to the database name. |

### 6.4 What happens at start

`artifacts/api-server/src/index.ts` runs these steps before it listens:

1. `seed()` in `lib/seed.ts`:
   1. Adds any architect knowledge pack that is missing. Packs that exist are left alone, so your edits are kept.
   2. Marks physical models still "converting" as failed, and sets models still "updating" back to ready, because the work was interrupted.
   3. Adds the "Retail sources and demand (sample)" model once. An app flag remembers this, so deleting the sample does not bring it back.
   4. Adds the "Retail Orders (sample)" model, but only when the database has no models at all.
   5. Turns any logical model made before design-from-sources existed into a model whose old logical model is one of its sources.
2. `backfillConstraintLineage()` fills in lineage for keys and checks made before constraints carried it.
3. `resumeRunningJobs()` sets steps that were running back to pending and restarts every job that was running.
4. The server listens on `PORT`.

Step 1.2 runs before step 3. See [section 15](#15-known-limitations-and-gaps) for what that means for a conversion that was running.

## 7. The API

All endpoints sit under `/api`. Requests and responses are JSON, apart from file uploads and the Excel template download.

- **Contract.** `lib/api-spec/openapi.yaml` defines 95 paths and 121 operations. After changing it, run `pnpm --filter @workspace/api-spec run codegen`. That regenerates `lib/api-zod` and `lib/api-client-react` and typechecks the libraries. Change the contract first, then the code.
- **Validation.** Route handlers parse bodies and parameters with the generated Zod schemas.
- **Errors.** A failed request returns a 4xx or 5xx status with a body of `{ "error": "..." }` (`routes/util.ts`). Messages are written for the person using the app.
- **Uploads.** Source, re-read and demand uploads send the raw file as `application/octet-stream`, with `fileName` and `totalBytes` in the query string. The server streams the body. For delimited text over 64 MB the browser sends only the first 64 MB, since the server reads no more than that.
- **Body size.** JSON bodies are capped at 25 MB.
- **Busy models.** Requests that would clash with running AI work are refused with 409, for example editing compare state while a physical model is being updated, or generating a physical model while the logical design is running.

| Area | Route file | Main paths |
|---|---|---|
| Health | `health.ts` | `/healthz` |
| Workspace and models | `models.ts` | `/dashboard/summary`, `/activity/recent`, `/models`, `/models/{id}`, `/models/{id}/physical`, `/models/{id}/domains`, `/models/{id}/views`, `/import/excel-template` |
| Diagrams and editing | `diagrams.ts` | `/diagrams/{id}`, `/layout`, `/entities`, `/attributes`, `/constraints`, `/relationships`, `/submodels`, `/views`, `/transformations`, `/copy-entities`, `/changes`, `/undo`, `/versions`, `/findings`, `/output/{format}` |
| Architect chat and review | `diagrams.ts` | `/diagrams/{id}/messages`, `/review`, `/decisions`, `/cancel` |
| Jobs | `jobs.ts` | `/jobs/{id}`, `/jobs/{id}/stop`, `/jobs/{id}/resume`, `/diagrams/{id}/jobs`, `/models/{id}/jobs` |
| Compare and sync | `compare.ts` | `/diagrams/{id}/compare`, `/compare/ignore`, `/compare/pair`, `/compare/push-preview`, `/compare/push-plan`, `/compare/push-apply`, `/compare/pull`, `/compare/undo`, `/diagrams/{id}/update-from-logical` |
| Sources | `sources.ts` | `/models/{id}/sources`, `/sources/{id}`, `/sources/{id}/reread`, `/remove-preview`, `/restore`, `/source-tables/{id}`, `/source-fields/{id}`, `/models/{id}/source-links`, `/source-links/{id}` |
| Demand | `demand.ts` | `/models/{id}/demand`, `/demand-files/{id}`, `/demand-files/{id}/restore`, `/demand-items/{id}`, `/merge`, `/split`, `/demand-bindings/{id}`, `/source-tables/{id}/takeover`, `/sources/{id}/script` |
| Design | `design.ts` | `/models/{id}/design`, `/design/cancel`, `/design-assumptions/{id}/revise`, `/design-proposals/{id}/apply`, `/dismiss`, `/accept`, `/undo`, `/swap-types`, `/models/{id}/manual-changes`, `/manual-changes/{id}/lock`, `/manual-conflicts/{id}/keep`, `/use-source`, `/entities/{id}/lineage`, `/attributes/{id}/lineage`, `/attributes/{id}/trace` |
| Architects | `targets.ts` | `/targets`, `/targets/{id}`, `/targets/{id}/practices`, `/practices/{id}` |
| AI settings | `settings.ts` | `/settings/ai`, `/settings/ai/providers`, `/settings/ai/test` |

## 8. Data model

The schema lives in `lib/db/src/schema` and has 38 tables. JSON columns (`jsonb`) hold lists and nested values such as column pairs, lineage, options and job plans.

### 8.1 Models and diagram content (`models.ts`)

| Table | Holds |
|---|---|
| `models` | A model: name, description, and the switch for keeping sample values. |
| `diagrams` | One logical diagram per model plus any number of physical diagrams. Kind (`logical` or `physical`), target, architecture (`single` or `medallion`), status (`ready`, `converting`, `updating`, `failed`, `cancelled`), status message, design style, the logical diagram a physical one came from, when it was last synced, and compare state (`syncState`). |
| `diagram_entities` | Tables (called entities in a logical model). Name, schema, role, definition, position, platform options, lineage. |
| `diagram_attributes` | Columns. Type, nullability, primary key, unique, default, allowed values, check expression, bound domain, lineage. |
| `diagram_constraints` | Alternate keys (`ak`), indexes (`ie`) and check constraints (`check`). |
| `diagram_relationships` | Parent, child, identifying or not, cardinality, parent optional, and the parent-to-child column pairs. |
| `model_domains` | Reusable column definitions shared across the model. |
| `diagram_submodels`, `diagram_submodel_members` | Nested subsets of one diagram, each with its own positions. Medallion diagrams have one submodel per layer. |
| `diagram_views`, `diagram_view_members` | Named, nestable subsets of one diagram, each with its own positions. A table can be in many views. |
| `diagram_transformations` | Medallion transformations between layers: load pattern, logic, column mappings. |
| `diagram_changes` | The change log. One row per change, with actor (`user`, `architect`, `import`, `system`), action, summary, before and after snapshots, and whether a user change has been reviewed. |
| `diagram_versions` | Saved snapshots of a diagram, which you can restore. |

### 8.2 Architect state (`architect.ts`)

| Table | Holds |
|---|---|
| `diagram_findings` | Problems and suggestions. Severity (`info`, `warning`, `critical`), source (`lint`, `architect`, `lineage`, `update`, `manual`), rule id, status (`open`, `resolved`, `dismissed`). |
| `architect_messages` | The chat for each diagram: user messages, architect replies with the changes they made, and event lines. |
| `architect_decisions` | Design decisions the architect recorded, with rationale and the practice they follow. |
| `targets`, `target_practices` | The architect knowledge packs: persona, naming conventions, type mappings and best practices. |
| `ai_settings` | One row: provider, model, encrypted credentials, base URL, AWS region. |

### 8.3 Sources (`sources.ts`)

| Table | Holds |
|---|---|
| `source_files` | One per file read: kind, format, structure (`stated`, `inferred`, `mixed`), bytes read of total, rows profiled, problems, version, content hash, origin (a real file, or built from demand), removal time. |
| `source_tables` | Tables found in a file, including nested tables from JSON and XML. Row counts, parent table. |
| `source_fields` | Fields: source type, logical type, nullability, key, confidence, statistics, sample values (when kept), hashes of values for id-like fields. |
| `source_links` | Links between fields: origin (`declared`, `nested`, `suggested`, `user`, `demand`), status (`suggested`, `confirmed`, `rejected`), score and evidence. |
| `source_corrections` | Your corrections to names, types, nullability and keys, keyed so they can be applied again after a re-read. |

### 8.4 Demand (`demand.ts`)

| Table | Holds |
|---|---|
| `demand_files` | One per demand file: kind, format, who read it (the app or the AI), summary, problems, removal time. The file itself is not stored. |
| `demand_items` | What the demand asks for: measures, attributes, filters, grains, joins and KPIs, with aggregation, level and calculation. |
| `demand_refs` | Each place an item is used: file, place, a short excerpt of the text, and role. |
| `demand_bindings` | Which source field each item uses, how sure the match is (`exact`, `close`, `assumed`, `demand`, `user`), and alternatives. |

### 8.5 Design (`design.ts`)

| Table | Holds |
|---|---|
| `designs` | One per model: status (`idle`, `designing`, `revising`, `proposing`, `ready`, `failed`, `cancelled`), design style, summary, business processes, and which source fields and demand items the design already knows about. |
| `design_assumptions` | Calls the architect made: kind (`merge`, `interpretation`, `left_out`, `other`), what they affect, status, and what you said instead. |
| `design_proposals` | Automatic updates (status `auto`, then `accepted` or `undone`) and older proposals (`pending`, `applied`, `dismissed`), each with its operations and change-log ids. |
| `manual_changes`, `manual_conflicts` | Your edits to the logical model, whether each is locked, and where the sources disagree. |
| `app_flags` | One-time markers, such as "the sample was seeded". |

### 8.6 Jobs (`jobs.ts`)

| Table | Holds |
|---|---|
| `architect_jobs` | A stepped job: kind, model or diagram, status, plan, estimate, coverage, message. |
| `architect_job_steps` | Its steps: label, weight, fingerprint, status, result, whether the result has been applied, timing. |
| `ai_read_cache` | What the AI read from a demand file, keyed by a hash of the file content, so the same file is not read twice. |

## 9. How the main flows work

### 9.1 The model lifecycle

```mermaid
flowchart LR
  S["Sources"] --> R["Read and profile<br/>(no AI)"]
  D["Demand"] --> RD["Read demand<br/>(parsed, or by the AI)"]
  R --> L["Logical model<br/>designed by a logical architect"]
  RD --> L
  L --> P["Physical models<br/>converted by platform architects"]
  P --> O["DDL, Spark SQL,<br/>PySpark output"]
  L <-. "compare, push, pull" .-> P
```

1. You add source files and demand files to a model.
2. A logical architect designs the logical model from both, in one design style.
3. You review it on the design page and in the diagram, and edit it.
4. A platform architect converts it into a physical model for one target.
5. Later changes to the logical model are carried over to physical models through compare and merge, or with "Update from the logical model".
6. Later changes to sources and demand update the logical model automatically, with each update flagged for review.

### 9.2 Reading sources

Code: `lib/sources/`.

- **Kinds by file extension.** Delimited text (`csv`, `tsv`, `txt`, `psv`, `dat`, `tab`), Excel (`xlsx`, `xlsm`), DDL (`sql`, `ddl`), JSON (`json`, `jsonl`, `ndjson`) and XML (`xml`, `xsd`). Files with other extensions are sniffed. Old `.xls` files are refused with a request to save as `.xlsx`.
- **Limits.** Delimited text and XML are scanned up to 64 MB. JSON, Excel and DDL files are read whole up to 100 MB. Up to 200,000 rows are profiled per file. A partly read file says how much was read.
- **What is kept.** Files are streamed and hashed, never stored. The app keeps tables, fields, types, nullability, keys, row counts and value counts. When the model keeps samples, it also keeps up to five sample values per field (each cut to 80 characters), each field's smallest and largest value, and, for id-like and key fields, short hashes of up to 2,000 distinct values, used to find links. Turning samples off clears all three. Re-reading a file with exactly the same bytes changes nothing.
- **Structure.** A file either states its structure (DDL, XSD, JSON Schema, the app's Excel template, data dictionaries) or the app works it out from the data. Each field gets a logical type, a confidence score and a note on how sure it is. DDL dialects are recognized: SQL Server, MySQL, PostgreSQL, Oracle, Snowflake, otherwise ANSI SQL.
- **Links.** Declared foreign keys and nesting become links. The app also suggests links from names, type groups and overlapping value hashes. Suggested links stay unconfirmed until you confirm or reject them. Your decisions are never overwritten.
- **Corrections.** Your corrections are stored separately and applied again when the file is re-read.
- **Re-read.** A newer copy of a file is matched to the old one by table and field names. The result lists what changed, which corrections still apply and which no longer do.
- **Remove.** Removal is soft. A preview lists the tables, links and designed objects that will be affected, and the source can be restored.

### 9.3 Reading demand

Code: `lib/demand/`.

- **Parsed by the app, no AI.** SQL (`sql`, `hql`, `pgsql`, `tsql`), Tableau (`twb`, `twbx`) and Power BI (`pbit`, `pbix`, `bim`).
- **Read by the AI.** PDF, images (`png`, `jpg`, `jpeg`, `gif`, `webp`), Excel (`xlsx`, `xlsm`), Word (`docx`), PowerPoint (`pptx`), and text (`txt`, `md`). These need an AI provider.
- **Limits.** A demand file may be up to 40 MB. PDFs up to 30 MB and images up to 5 MB are sent to the provider whole. Excel files are turned into text (the first 300 rows and 40 cells of each sheet). Word and PowerPoint files are turned into text. Text sent to the AI is capped at 300,000 characters. Replies that are cut off are retried in halves.
- **Items.** Each file yields items: measures, attributes, filters, grains, joins and KPIs. Items with the same meaning across files are merged, and you can merge, split, rename, mark important or remove them.
- **Bindings.** Each item is bound to the source fields it uses. A binding records how it was matched: same name, close name, assumed, built from demand, or set by you. Close and assumed matches are listed as assumptions you can confirm or change.
- **Tables built from demand.** When demand uses fields no source has, the app creates a source table "built from demand", with types taken from how the fields are used. When you later add a real file with a table of the same name, it takes over. That takeover is recorded as one reversible automatic update on the design.

### 9.4 Designing the logical model

Code: `lib/design/`.

- **Design styles.** Star schema (OLAP, the default, Kimball architect), OLTP (normalized), Lakehouse, Data lake, Time series, Document and Key-value. Each style has its own logical architect and its own checks. The style is stored with the design. Changing it means redesigning from scratch.
- **Starting.** A design needs an AI provider and at least one source table. Tables built from demand count, so a model with only demand can be designed.
- **Data handles.** The AI never sees database ids. Sources, fields, links and demand items are given to it as handles (`T12`, `F40`, `L3`, `D7`) inside a marked data block that it is told to treat as data only. The server turns handles back into ids.
- **Jobs.** Large inputs are split into linked groups of sources and designed in steps, then merged.
- **Outputs.** Tables and columns with lineage (source tables, joins, filters, source fields, expression, demand items served), business processes, assumptions, and coverage of demand. Demand items the design does not serve are listed as left out.
- **Assumptions.** Reversing an assumption, or saying what to assume instead, starts a revision job that changes the model to match.
- **Automatic updates.** When sources or demand change after a design exists, the model is updated at once. A new field in a source table that feeds exactly one designed table is added as a column without the AI. Everything else goes to an AI job. Each update is one `design_proposals` row with its change-log ids, and the tables it touched are flagged. Accept clears the flags. Undo reverts exactly that update, and is refused if a later edit touched the same objects.
- **Lineage problems.** When a source table, field or link a design uses is removed or rejected, the affected tables and columns get findings with source `lineage`.

### 9.5 Manual changes

Code: `lib/design/manual.ts`.

- Your edits to the logical model, made in the diagram or by asking the architect in chat, are recorded as manual changes. Each is locked by default.
- When the architect later changes the model (automatic update, revision, applied proposal), any locked change it overrode is put back, and a conflict is recorded as a finding with source `manual`.
- For each conflict you choose **Keep mine** (the flag clears) or **Use source** (the sources' value is applied as an automatic update titled "Sources decide: ..."). Locking it again restores your value.
- A full redesign applies your locked changes again by table and column name.
- Changes pulled from a physical model do not count as manual changes.

### 9.6 Converting to a physical model

Code: `lib/conversion.ts`, `lib/medallion.ts`, `lib/targetPacks.ts`.

- **Targets.** PostgreSQL, Azure OneLake (Microsoft Fabric), Amazon Redshift, Amazon Athena (S3 and Glue) and Amazon EMR (Spark on S3 and Glue). Each has a knowledge pack: persona, naming conventions, type mappings and practices.
- **Medallion.** Fabric, Athena and EMR models can be designed as bronze, silver and gold layers, with a transformation for each table. Each layer is a locked submodel.
- **One per target.** A model can have one physical model per target and architecture. A second request is refused with a pointer to update the existing one.
- **Steps.** Logical tables are grouped so related tables travel together. The first step converts up to 12 tables alone and settles naming and type choices. Later steps convert up to 40 tables each, within the model's output budget, in parallel. A finishing step adds relationships, layout, submodels and transformations, then runs a consistency check.
- **Stopping.** A stopped conversion keeps every finished step. If at least one table was converted, the physical model becomes ready and lists what was not converted yet. You can continue it later.

### 9.7 Compare and merge

Code: `lib/compare.ts`, `lib/sync.ts`, `lib/pushJob.ts`.

- **Matching.** Objects on the two sides are matched by a pair you set, then by lineage, then by normalized name. Keys are matched by their column sets.
- **By design differences.** A difference is treated as expected, with a stated reason, when the architect made it at conversion (a date dimension, a derived table, surrogate keys, audit or load columns, performance indexes, or objects folded or dropped), when the platform lacks the feature (no indexes on Redshift or S3 tables, unenforced check constraints), when it is only naming or type mapping, or when neither side has changed since the conversion or the last sync. Expected differences are hidden by default.
- **State.** Ignored differences, pairs, sync marks and the last batches live in `diagrams.syncState`.
- **Push** (logical to physical). The platform architect plans the change as a job in steps. You see the planned operations, decisions and open questions, untick any operation you do not want, and apply.
- **Pull** (physical to logical). No AI. Names are converted to the logical naming style and types are mapped back to logical types. Recorded as `system` changes.
- **Undo.** A push or pull batch can be undone as a whole, which also restores sync marks and lineage.
- **Update from the logical model.** A job that brings every logical change into one physical model. The physical model shows "updating" meanwhile, and compare changes are refused until it finishes.
- **Badges.** The out-of-sync count on a physical model counts real differences that started on the logical side. It is cached behind a fingerprint of the models.

### 9.8 The architect chat and live review

Code: `lib/architect.ts`.

- **Operations.** The architect replies in JSON with a reply text, operations, decisions and findings. Operations include adding, updating and dropping tables, columns and relationships, adding keys, indexes and checks, setting column rules, binding domains, and, on medallion models, transformations. The server applies them through the change log and reports any it could not apply.
- **Relationships migrate keys.** Creating a relationship copies the parent's primary key into the child as foreign key columns, as in ER/Studio.
- **Context size.** The chat tries the full model first. If that does not fit, it sends a summary of the model plus full detail of the tables in focus, and the architect can ask for more tables or a search with a lookup request. Recent history gets about 10% of the input budget.
- **Chat edits on a logical model** count as your manual changes.
- **Live review.** About four seconds after you stop editing, the web app asks the architect to review your unreviewed changes. The review never changes the model. It answers in the chat and may add findings. If it fails, your edits stay unreviewed and the review can be retried.
- **Decisions and findings.** Decisions are stored per object. New architect findings replace earlier open architect findings on the same objects.

### 9.9 Change log, undo and versions

Code: `lib/modelStore.ts`, `lib/versions.ts`.

- Every edit to tables, columns, keys, relationships and domains writes a `diagram_changes` row with before and after snapshots.
- **Undo** reverts the newest change that is not an import and has not been undone. There is one undo stack per diagram and no redo.
- Submodels, views and transformations sit outside the change log.
- A full redesign deletes the old tables and creates the new ones as separate changes, so undoing one takes many steps. A saved version is the quicker way back.
- **Versions** save a snapshot that keeps object ids. Restoring one is a single step in History, so Undo puts the previous content back. A version can no longer be restored if something it relies on is gone.

### 9.10 Findings and lint

Code: `lib/lint.ts`, `lib/lintStyles.ts`.

- Lint runs after every edit and reconciles its findings: new problems are added, fixed ones resolved, dismissed ones stay dismissed.
- **General rules:** missing primary key, duplicate names, foreign key type and nullability mismatches, foreign keys to non-keys, money stored as floating point, identifiers and constraint names too long, indexes or alternate keys that repeat the primary key, columns drifting from their domain.
- **Platform rules:** PostgreSQL (reserved words, naming, `serial`, `char`, `money`, timestamps without time zone, partitioning), Fabric (naming, no indexes, Lakehouse types, Warehouse limits), Redshift, S3 lake formats, Athena reserved words.
- **Medallion rules:** tables without a transformation, unmapped columns, stale mappings, columns not carried to the next layer.
- **Style checks:** facts without a grain, normalization issues, zone and layer rules, and checks for time series, document and key-value models.

### 9.11 Output

Code: `lib/generators.ts`, `lib/nosqlOutput.ts`.

| Diagram | Formats |
|---|---|
| Logical (relational styles) | ANSI SQL DDL |
| Logical (time series) | Time series description (JSON) |
| Logical (document) | JSON Schema per collection |
| Logical (key-value) | Key-value access model (JSON) |
| PostgreSQL | PostgreSQL DDL |
| Microsoft Fabric | Fabric Lakehouse Spark SQL (Delta), Fabric Lakehouse PySpark notebook, Fabric Warehouse T-SQL DDL |
| Amazon Redshift | Amazon Redshift DDL |
| Amazon Athena | Amazon Athena DDL (Glue catalog) |
| Amazon EMR | Amazon EMR Spark SQL, Amazon EMR PySpark script |

- Output can cover the whole diagram, one submodel or layer, one view, or a list of tables.
- Open critical findings are listed as comments at the top of the script.
- Names are kept within each platform's length limits (63 bytes on PostgreSQL, 127 bytes on Redshift, 128 characters on T-SQL, 255 on Glue).
- S3 tables without a location use the placeholder `s3://your-data-lake-bucket`.

## 10. AI integration

Code: `artifacts/api-server/src/lib/ai.ts`.

### 10.1 Providers

| Provider | Credentials | Notes |
|---|---|---|
| Built-in (Replit AI) | None in the app; comes from the two `AI_INTEGRATIONS_ANTHROPIC_*` variables | The default. Default model `claude-sonnet-5-5`. |
| Anthropic | API key | Optional base URL. |
| OpenAI | API key | Optional base URL for Azure OpenAI or compatible gateways. |
| AWS Bedrock | Region, access key id, secret access key | Use a Bedrock model id or inference profile id. |

- Keys are encrypted at rest with AES-256-GCM. The browser only ever sees the last four characters. Switching provider drops the stored key.
- **Test connection** sends a short request with the saved settings and reports the result and latency.

### 10.2 Requests

- **Budgets.** Input and output token limits come from the model name: Claude Opus and Sonnet 200k in and 64k out, other Claude models 200k and 32k, GPT-5, GPT-6 and o-series 272k and 64k, GPT-4.1 1M and 32k, GPT-4o 128k and 16k, Anthropic models on Bedrock 200k and 32k, Llama, Mistral, Nova and Titan 32k and 4k, anything else 100k and 16k. `ARCHITECT_REQUEST_TOKENS` overrides this.
- **Calls** stream the reply and retry twice on failure.
- **Replies** must contain JSON. A reply that is cut off or cannot be parsed is treated as incomplete and never applied.
- **Errors** are turned into plain messages: bad key (401, 403), unknown model (404), rate limit (429) and provider overloaded (529).

### 10.3 What is sent to the AI provider

| Feature | What is sent |
|---|---|
| Logical design, revisions, automatic updates | Source table and field names, logical types, keys, row counts and short notes; links; demand item names, kinds, aggregations, levels, calculations (up to 160 characters) and the fields they use; your guidance. No sample values. |
| Reading a demand report | PDFs and images are sent whole. Excel, Word, PowerPoint and text files are sent as extracted text, up to 300,000 characters. Up to 600 known source field names (`table.column`) are sent with them. |
| Conversion, push plans, updates from the logical model | The logical and physical model content (tables, columns, types, keys, relationships, definitions), the target's knowledge pack, and your extra instructions. |
| Chat, live review, resolving a finding | The model content (all of it, or a summary plus the tables in focus), recent chat, recorded decisions, and your message or unreviewed edits. On a logical model designed from sources, the source and demand data block is included. |

Source files themselves are never sent. Sample values are stored and shown in the app, but no prompt includes them.

## 11. Long-running work: stepped jobs

Code: `artifacts/api-server/src/lib/jobs/`.

- **Kinds.** `design`, `revision`, `proposal`, `conversion`, `push` (push plans) and `update` (update from the logical model).
- **Steps.** A job is planned as steps. Each step has a fingerprint, a hash of everything it depends on. When a job is planned again, finished steps with the same fingerprint are reused instead of run again.
- **Run, then apply.** Steps run with the AI, and their results are applied to the model in plan order, each marked as applied. This makes a crash between steps safe.
- **Concurrency.** The first step runs alone. The rest run in parallel, limited by the job's own concurrency and by one limiter shared by all jobs. The limiter starts at 8 calls in flight, adds one after a run of clean calls up to 16, and halves and pauses when the provider throttles or is overloaded. It honors Retry-After. A throttled step goes back to pending, up to 8 times.
- **Splitting.** When a reply is cut off, the step's batch is halved and retried, down to a single item. If a single item still fails, it is recorded as a coverage gap.
- **Stop and continue.** Stopping keeps finished steps and runs the job's finishing step, so the work done so far lands in the model. A stopped or failed job can continue from where it stopped. Running jobs continue after a server restart.
- **Estimates.** Each job shows an estimate when it starts and the time left while it runs. Estimates are calibrated from recorded step times.
- **Coverage.** A finished job reports how many items it covered and lists what it left out, with the reason.

## 12. The web client

Code: `artifacts/data-architect/src/`.

### 12.1 Screens

| Path | Screen |
|---|---|
| `/` | Workspace: counts, models, recent activity |
| `/models/new` | New model: name, sources, demand, pasted DDL |
| `/models/:modelId` | Model page: sources and demand, logical model, physical models, views |
| `/models/:modelId/sources` | Sources: list and diagram |
| `/models/:modelId/demand` | Demand: items together, by file, assumptions, unused data |
| `/models/:modelId/design` | Target design: overview, tables, demand coverage, assumptions, changes |
| `/models/:modelId/diagrams/:diagramId` | The diagram workbench |
| `/models/:modelId/compare/:diagramId` | Compare and merge for one physical model |
| `/targets`, `/targets/:targetId` | Architects and their knowledge packs |
| `/settings` | AI provider |

### 12.2 Data and state

- All server data goes through the generated React Query hooks. Screens poll while work runs, for example every 2 seconds while a diagram converts or a design runs.
- The left rail checks `/api/healthz` every 30 seconds and shows whether the API is reachable.
- The app version is in `src/version.ts` and shows in the browser title and the left rail.
- The browser stores little: the last layout chosen and the split between canvas and bottom panel (local storage). Pane arrangement and the line mode last only while the page is open.

### 12.3 The workbench

The workbench (`pages/workbench.tsx`, `components/wb/`) is the largest part of the client.

- **Panes.** Processes and Model explorer on the left; Properties, AI chat and Decisions on the right. Each pane can be collapsed, hidden, maximized, floated and docked again.
- **Canvas.** The canvas reads tables from its own store (`canvas-store.tsx`), so dragging and zooming redraw only what changed. Side panes skip redrawing while the canvas moves.
- **Large models.** How much of a table is drawn depends on zoom: the full column list at 45% and above, a header with a column count from 20%, and a named box below that. Tables show 20 non-key columns before a "+N more" control. The overview map starts hidden above 250 tables. Layout runs in a web worker.
- **Scopes.** The canvas shows the whole diagram, one submodel or one view, each with its own saved positions. The Processes pane can narrow any scope to chosen business processes without saving anything.

## 13. Testing

- **Server tests** are in `artifacts/api-server/test`: 15 `*.test.ts` files run with `node:test` through `test/run.mjs`. They cover reading sources, DDL dialects, demand, design and design styles, NoSQL styles, swaps, compare, sync, medallion, versions, views, pacing and large models. Fixture files sit in `test/sources`, `test/demand` and `test/wwi`.
- **The runner** creates a separate database named after `DATABASE_URL` with `_test` added, forces the schema onto it, and runs the files one at a time. It refuses to run against a database whose name does not end in `_test`. Run one area with `node test/run.mjs compare`.
- **AI calls** are replaced by a stub in tests (`setAiStub`), so the tests need no provider.
- **Run them** on Linux with PostgreSQL 16: `pnpm --filter @workspace/api-server test`.
- **Typecheck** everything with `pnpm run typecheck` at the root.
- **Client.** There is one client test file, `components/wb/processes.test.ts`. No package script runs it.

The tests were not run as part of writing this document.

## 14. Security and operations

- **No sign-in.** Anyone who can reach the app can read and change every model and the AI settings. Run it only where that is acceptable.
- **CORS** is open to every origin (`cors()` with defaults).
- **Secrets.** AI keys are encrypted with a key derived from `SESSION_SECRET` and are never returned to the browser. Losing or changing `SESSION_SECRET` means entering the keys again.
- **Data sent outside.** See [section 10.3](#103-what-is-sent-to-the-ai-provider). Report PDFs and screenshots leave the system whole.
- **Logging.** pino writes structured logs. Request logging uses pino-http.
- **Restarts.** Running jobs resume. A conversion or update that was running is marked as interrupted first (see section 15).
- **Database.** All state is in PostgreSQL, so a database backup is a full backup of the app.

## 15. Known limitations and gaps

Found while reviewing the code for this document. Each names the file to look at.

1. **The Cancel message on the model page is wrong.** It says nothing drafted so far is kept. The server keeps every finished step, and a stopped conversion with at least one table becomes a ready physical model. The workbench's own Stop dialog says this correctly. File: `artifacts/data-architect/src/pages/model-detail.tsx`.
2. **Sample values are described as sent to the AI, but they are not.** The "Keep sample values" switch and a schema comment say samples are sent to the AI. No prompt includes them. Files: `artifacts/data-architect/src/components/sources/section.tsx`, the `keepSampleValues` comment in `lib/db/src/schema/models.ts`.
3. **A restart briefly gives wrong advice for running conversions.** At start, physical models still converting are marked failed with "Delete this diagram and try again", and then their conversion jobs resume. The resumed job sets the status back to converting when its next step starts, but until then the diagram looks failed and the advice is wrong. Updates from the logical model get a similar stale message. Files: `artifacts/api-server/src/lib/seed.ts`, `artifacts/api-server/src/index.ts`. This comes from reading the code; it was not reproduced.
4. **Locked deletions of relationships and keys are not protected.** If you delete a table or column, the architect cannot quietly add it back. If you delete a relationship or a key, it can. File: `artifacts/api-server/src/lib/design/manual.ts`.
5. **The Base URL setting is ignored for AWS Bedrock.** Settings shows the field for every provider except the built-in one, but the Bedrock client does not use it. File: `artifacts/api-server/src/lib/ai.ts`.
6. **The demand file picker hides some SQL files.** The server reads `.pgsql` and `.tsql` files, but the Add files dialog does not list them. Dragging them in works. File: `artifacts/data-architect/src/components/demand/hooks.tsx`.
7. **The empty Workspace still describes the old way to start.** It suggests pasting DDL or uploading a spreadsheet of entities, rather than adding sources and demand. File: `artifacts/data-architect/src/pages/home.tsx`.
8. **Undo has no redo,** and submodels, views and transformations are outside Undo.
9. **The app has no sign-in and open CORS.** This is by design for a single user, and it limits where the app can be deployed.
10. **Source links can be made and deleted by hand through the API, but no screen offers it.** The contract has `createSourceLink` and `deleteSourceLink`; the Sources page can only confirm or reject links. Files: `lib/api-spec/openapi.yaml`, `artifacts/data-architect/src/components/sources/dialogs.tsx`.
