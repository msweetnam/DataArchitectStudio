---
name: Compare/sync drift rules
description: How logical↔physical compare decides real drift vs by-design differences, and what undo must restore.
---
- Drift = a property that changed (per change log, actors other than import/system) after max(lastSyncedAt, per-object sync mark). Unchanged-since-baseline differences are treated as the architect's deliberate choice.
  **Why:** the architect renames, retypes and restructures on purpose; comparing raw values would flag nearly everything.
  **How to apply:** any new edit path must log changes, or its edits will never show as drift. Pull logs as `system` so its own edits don't re-flag.
- Undoing a push/pull batch must restore the sync marks AND any lineage links the pull set directly (they aren't in the change log); both are stored per batch in syncState.batches.
  **Why:** without it, an undone pull left dangling lineage that showed as "deleted from logical".
- The out-of-sync count is cached per physical diagram behind a SQL fingerprint (change logs, ids+lineage both sides, domains, type mappings, sync state).
  **Why:** a full compare per diagram on every summary was slow on 300-table models.
  **How to apply:** if compare starts depending on new data (new table/column), add it to the fingerprint or the badge will go stale.
- Tests run against a separate `<db>_test` database; fixtures write the seeded model straight to the tables (no change-log rows), so only edits made after seeding count as drift.
  **Why:** a seed that goes through modelStore would log `user` changes and make everything look like drift.
  **How to apply:** sync marks have millisecond resolution; wait a few ms before an edit that has to land after a mark.
- Two drift measures exist on purpose: outOfSyncCount (tab badge, model detail) counts only logical-origin real diffs; canvas markers show every real diff (either origin), matching Compare's "to resolve".
  **Why:** the badge means "logical changes not yet pushed"; canvas markers should also surface physical edits the user may want to pull.
  **How to apply:** keep wording on badges as "logical changes not yet in this physical model"; don't "fix" the numbers to match.
## Medallion diagrams
Compare/sync looks at one mirror layer: whichever layer has most tables traced to logical entities (gold for Kimball-era diagrams, silver for older ones; silver wins ties). Push prompts show the full model and ask the architect to carry changes through bronze/gold and transformations.
**Why:** comparing all layers would flag every bronze/gold copy as drift.
