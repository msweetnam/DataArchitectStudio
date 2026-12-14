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
