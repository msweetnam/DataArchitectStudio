# Data Architect Studio — versions

The version shows in the browser title bar and at the bottom of the sidebar (`artifacts/data-architect/src/version.ts`).
New functionality bumps the minor number; fixes bump the patch number.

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
