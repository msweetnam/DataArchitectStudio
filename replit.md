# Data Architect Studio

An ER/Studio-style data modeling tool: import a logical model (DDL or Excel), edit it as an ER diagram, and have an AI "target architect" per platform (PostgreSQL, Azure OneLake/Fabric) convert it to a physical model that you edit together, with live review, chat and DDL output.

## Run & Operate

- Workflows: `artifacts/api-server: API Server` (Express, `/api`) and `artifacts/data-architect: web` (Vite, `/`)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL`, `SESSION_SECRET` (encrypts stored AI keys), `AI_INTEGRATIONS_ANTHROPIC_*` (built-in AI provider)

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9, Express 5, PostgreSQL + Drizzle, Zod v4, Orval codegen
- Frontend: React + Vite, React Query, `@xyflow/react` (ER canvas), `@dagrejs/dagre` (auto layout)
- AI: Vercel AI SDK (`ai`, `@ai-sdk/anthropic|openai|amazon-bedrock`)

## Where things live

- API contract: `lib/api-spec/openapi.yaml`; DB schema: `lib/db/src/schema/`
- Server logic: `artifacts/api-server/src/lib/` — `architect.ts` (conversion, chat, live review), `ai.ts` (provider factory), `targetPacks.ts` (seeded knowledge packs + output formats per family), `generators.ts` (DDL output), `lint.ts` (rule-based findings), `modelStore.ts` (edits, change log, undo), `importers/` (DDL + Excel)
- Frontend: `artifacts/data-architect/src/pages/` and `src/components/wb/` (workbench)

## Architecture decisions

- AI is provider-agnostic: the model returns JSON (`reply`, `operations`, `decisions`, `findings`) and the server applies operations itself. No native tool calling, so Anthropic/OpenAI/Bedrock behave the same.
- Every edit writes a change_log row with before/after snapshots; undo replays the snapshot. User edits start `reviewed=false`; the frontend calls `/diagrams/:id/review` after ~4s idle and the architect pushes back on questionable edits.
- Target knowledge (persona, naming, type mappings, practices) is data and editable in the UI. Output generators are code, keyed by target `family` (`postgres`, `fabric`); a new family needs a generator.
- Physical conversion runs in-process in the background; diagrams stuck in `converting` are marked failed on server start.
- Keys/indexes/checks live in `diagram_constraints` (kind `ak` | `ie` | `check`); column-level checks and allowed values sit on the attribute. Deleting an attribute strips it from constraints and drops AK/IE left with no columns.
- Domains are model-level. Editing a domain pushes nullability/default/check/allowed values to every bound attribute, but data type only to logical attributes (physical columns keep their mapped type). Domain changes are logged on the logical diagram.
- Submodels are view-only subsets of a diagram with their own member positions; they are not in the change log or undo. Conversion copies submodels to the physical diagram.

## Product

- Import DDL (Postgres/SQL Server/MySQL/Oracle-ish) or Excel (downloadable template); sample "Retail Orders" model is seeded.
- ER workbench: crow's-foot notation, key migration on relationship create, findings overlay, history/undo, output panel.
- Alternate keys (AK), inversion entries (IE), check constraints and allowed-value lists; reusable domains; submodels (subject-area views with their own layout).
- Targets: PostgreSQL DDL; OneLake → Lakehouse Spark SQL, Lakehouse PySpark notebook, Warehouse T-SQL.
- Settings: built-in Replit AI (Anthropic, billed to Replit credits), or own Anthropic/OpenAI keys, or AWS Bedrock.

## User preferences

- Single user, no login.

## Gotchas

- `zod` must stay external in `artifacts/api-server/build.mjs`: bundling mixes `zod`, `zod/v4` and `zod/v4/mini` (from the AI SDK) and crashes at startup with "Class2 is not a constructor".
