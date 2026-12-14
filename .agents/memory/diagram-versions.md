---
name: Diagram versions restore rules
description: How saved diagram versions restore and undo, and what makes one invalid
---
- Restore keeps the snapshot's original row ids (serial ids are never reused), so physical sourceEntityId links, relationship columnPairs, sync pairs and manual-change objectIds stay coherent.
- Restore writes normal change rows (actor "user") so compare drift and logical manual tracking see them; positions/submodels/transformations are replaced directly and saved on a marker change row (objectType "diagram", before.restore) whose undo reverts the inner rows newest-first.
**Why:** task asked restore to be one undoable History step that keeps drift/manual tracking correct.
**How to apply:** any new diagram-level content that is not in the change log must be added to both the snapshot and the restore marker, or undo of a restore will lose it.
- Invalid = deleted domain, missing logical source tables (physical), lineage problems or removed demand items (logical). Validity is computed on list, not stored.
