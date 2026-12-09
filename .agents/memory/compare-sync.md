---
name: Compare/sync drift rules
description: How logical↔physical compare decides real drift vs by-design differences, and what undo must restore.
---
- Drift = a property that changed (per change log, actors other than import/system) after max(lastSyncedAt, per-object sync mark). Unchanged-since-baseline differences are treated as the architect's deliberate choice.
  **Why:** the architect renames, retypes and restructures on purpose; comparing raw values would flag nearly everything.
  **How to apply:** any new edit path must log changes, or its edits will never show as drift. Pull logs as `system` so its own edits don't re-flag.
- Undoing a push/pull batch must restore the sync marks AND any lineage links the pull set directly (they aren't in the change log); both are stored per batch in syncState.batches.
  **Why:** without it, an undone pull left dangling lineage that showed as "deleted from logical".
- summarizeDiagram computes outOfSyncCount by running a full compare per physical diagram; fine at current sizes, cache it if models get big.
- Tests run against a separate `<db>_test` database; fixtures write the seeded model straight to the tables (no change-log rows), so only edits made after seeding count as drift.
  **Why:** a seed that goes through modelStore would log `user` changes and make everything look like drift.
  **How to apply:** sync marks have millisecond resolution; wait a few ms before an edit that has to land after a mark.
