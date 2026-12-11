---
name: Logical model from sources (user decisions)
description: User rules for how the logical model is made and changed — Kimball architect, sources only, automatic flagged updates.
---
- The logical model is never uploaded directly; it is designed by the Kimball logical architect from sources + demand. Uploaded logical-model DDL and the Excel template are just sources. Old imported models were converted to a source.
  **Why:** the user asked for it (Dec 2026).
- Kimball knowledge is editable in Settings like the platform packs. Physical architects implement the Kimball model "properly in the target platform, whatever that entails" — no Kimball switch on conversion.
- Source/demand changes update the model automatically, flagged, and the user can accept or undo each update (user's words: "update the model automatically, but flag them in the model and allow the user to undo those changes or accept them (or not)").
  **How to apply:** never revert to proposal-only updates; undo must revert only that update's changes.
