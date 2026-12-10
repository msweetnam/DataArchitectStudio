---
name: Submodel hierarchy rules
description: User-confirmed rules for nested submodels, drag/drop semantics, and medallion layer locking.
---
- Main diagram holds all tables; parent holds all of its children's tables; a table may sit in only one child of a given parent. Adding = move (leave siblings, join ancestors). Removing cascades to descendants.
- Dropping tables on a parent (or Main) of the open submodel removes them from the branch below that parent. Users also get right-click "Remove from submodel".
- Bronze/Silver/Gold (and anything nested under them) only accept tables of their own layer. Top-level layer submodels do not compete with plain top-level submodels for exclusivity.
- Lasso stays Shift+drag (user choice); "transfer" means both move into submodel and copy to another diagram/model.
**Why:** the user specified these rules on 2026-12-09.
**How to apply:** keep enforcement server-side so the API, the UI and any architect operations all follow the same rules.
