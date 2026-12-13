---
name: Logical model from sources (user decisions)
description: User rules for how the logical model is made and changed — Kimball architect, sources only, automatic flagged updates.
---
- The logical model is never uploaded directly; it is designed by the Kimball logical architect from sources + demand. Uploaded logical-model DDL and the Excel template are just sources. Old imported models were converted to a source.
  **Why:** the user asked for it (Dec 2026).
- Kimball knowledge is editable in Settings like the platform packs. Physical architects implement the Kimball model "properly in the target platform, whatever that entails" — no Kimball switch on conversion.
- Source/demand changes update the model automatically, flagged, and the user can accept or undo each update (user's words: "update the model automatically, but flag them in the model and allow the user to undo those changes or accept them (or not)").
  **How to apply:** never revert to proposal-only updates; undo must revert only that update's changes.
- Manual changes (user's request Dec 2026): the user's own logical-model edits are a "Manual changes" source that wins over other sources. User answers: locked by default; only diagram edits and chat edits the user asked for count (pulls from physical do NOT); re-apply locked changes after a full redesign. User wanted it "easily understood… not clunky" — one card, lock per change/table/all, Keep mine / Use source on conflicts.
  **How to apply:** any new architect write path must run inside `notManual` and then `protectManual`; system restores use actor `system` so they don't re-record.
- Findings `source` enum in the OpenAPI spec must list every source the server writes (lint, architect, lineage, update, manual) or the findings list fails response validation.
- Model flow (user's words, Dec 2026): "identify all the sources, click a 'generate logical model' button, once there's a logical model, then the option to push the generate physical button. they can be pushed any time to update the specific model, though the physical requires a logical." User choices: re-generating logical = update (only what's new) with redesign-from-scratch optional; re-generating physical for the same platform+architecture = update that model, never a second one; keep the 3 platform options (PostgreSQL, OneLake single, OneLake medallion) selectable. New-model creation does NOT auto-start the logical design.
  **How to apply:** keep the server-side guards (no physical without logical tables; 409 on duplicate platform+architecture) in step with the UI.
- Architect write paths are tested deterministically by feeding fixed operations through the real path (applyDesign, applyUpdate, applyProposal, reviseAssumption(...).apply). Keep AI calls separate from the apply step so new paths stay testable without AI.
- Known gap: protectManual's "re-added" check covers tables and columns only; a relationship or constraint the user deleted can be brought back by the architect.
- Demand-only models are valid (user, Dec 2026: "i don't actually need a source or ddl, it can just use the files that are in the Demand"). Tables come from the demand-built source path; never require a real source before generating the logical model.
- Real file taking over a demand-built table: lineage moves as one flagged "swap" update; a swap the user undid must not be redone automatically until they pick the real file again; real fields nobody used go to the architect, not auto-added.
  **Why:** auto-adding every column of a newly arrived file would bloat dimensions; re-applying an undone swap would fight the user.
- Real-file takeover column types: default is the file's types; the user can keep guesses or widen "sample-sized" types (inferred from <1000 values). Later type changes for an update are appended to that update's change rows so its undo also reverts them.
  **Why:** undo must put the model back exactly; a separate update would block the swap's undo as a "later edit".
