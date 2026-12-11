# Data Architect Studio — versions

The version shows in the browser title bar and at the bottom of the sidebar (`artifacts/data-architect/src/version.ts`).
New functionality bumps the minor number; fixes bump the patch number.

## 1.0.0 — 2026-12-11
Starting point for version numbers. Includes:
- Model page in three steps: sources and demand → generate/update logical model (or redesign from scratch) → generate/update a physical model per platform (PostgreSQL, OneLake single, OneLake medallion).
- Sources, demand, Kimball logical design with automatic flagged updates, manual changes that win over sources (lock badges, Your changes in Properties).
- Physical architects, compare and merge, DDL output, medallion layers and transformations.
