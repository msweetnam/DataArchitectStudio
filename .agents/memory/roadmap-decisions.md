---
name: Roadmap decisions (views, design styles)
description: User-stated rules for views and logical design styles, given while planning the Dec 2026 feature list.
---
- Views sit next to submodels; they do not replace them.
- A view's tables come from ONE model only (the logical model, or one physical model incl. all its medallion layers). Never mix e.g. a medallion physical model and an OLTP physical model of the same solution. User noted "model" is overloaded in the app — keep the UI clear about which model.
- View edits are not in the change log/undo (only undoing a table delete restores its view memberships), and views are not copied by logical→physical conversion.
- Logical design styles, in order: Star schema (OLAP, presided over by the existing Kimball architect), then OLTP, Lakehouse, Data lake, Time series, Document, Key-value.
**Why:** the user said so (2026-12-14).
**How to apply:** any work on views or design styles.
- Design style is stored per model design and only changes on generate/redesign (an update keeps it). Each style plugs in via one registry entry (architect pack id, task, result format, roles, revise spec) plus its own lint checks; Star schema prompts and job fingerprints must stay byte-identical so earlier finished steps are reused.
  **Why:** the task required Star schema to behave exactly as before while new styles are added one by one.
- Lake styles (Lakehouse, Data lake) keep their zone/layer in the table option `zone` (raw|cleaned|serving, raw|curated), never `layer`, and use the existing role enum (raw = staging). Style-specific design-result fields are copied into options through the style's `optionFields` list.
  **Why:** `layer` is the medallion bronze/silver/gold option on physical tables; reusing it would confuse conversion. Adding roles would ripple through the API, UI and architect prompts.
  **How to apply:** the Time series / Document / Key-value styles should follow the same pattern.
- NoSQL styles (Time series, Document, Key-value) export only a logical JSON description (no ANSI DDL); Document nesting is dotted member column names under an Object / Array<Object> parent column, not a new schema concept. The Design view shows style options generically via `styleOptions` (key/label/value).
  **Why:** the task said DDL does not apply and physical NoSQL targets are out of scope; dotted names kept the graph schema unchanged.
  **How to apply:** new styles add their option keys to the label map rather than new DesignTable fields.
