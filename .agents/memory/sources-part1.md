---
name: Sources & Demand spec — delivery rules and source-reading quirks
description: How the user wants the Sources/Demand/Architect spec delivered, and non-obvious constraints found while building Sources.
---

- The spec (attached "Sources and Demand") has 3 parts: Sources, Demand, Architect designs the target. The user said: build in order and show each part working before starting the next; prove every "Done when" item with automated tests on real example files.
  **Why:** the user asked. **How to apply:** after Part 1 was shown (2026-12-10), wait for the go-ahead before Part 2.
- Postgres text cannot hold NUL; composite keys stored as text (e.g. table+field correction keys) use `\u001f` as the separator.
- A re-read file is read under the original source's file name (new extension kept), because CSV/JSON table keys come from the file name; otherwise `orders_v2.csv` looks like a new table.
- Key candidates (key-like name or first column) keep every distinct value up to the profiled row cap; a lower cap made big files lose key detection.
- Orval query params collide in the api-zod index, so upload endpoints take fileName/totalBytes as undocumented query params.
- Part 2 (Demand) was built and shown 2026-12-10; wait for the user's go-ahead before Part 3 (Architect designs the target).
- AI-read demand (reports/screenshots) guesses table names, so its fields are matched by column name across all sources first; trusting the guessed table built bogus "orders" tables.
- When a demand file reuses a table built from demand, it must go through the demand-table path so that file is added to the table's and field's demand file lists.
- Part 3 (target design) was built and shown 2026-12-10; the spec is complete after it — stop and wait for the user.
- Design AI tests are nondeterministic: assert structure (facts have grain, merge listed as assumption, reversal splits the sources), never exact table names. The AI may legitimately leave a whole source out (e.g. web orders) if no demand uses it.
- Design results reference data only by handles (T/F/L/D ids); names from files never reach DDL except as quoted identifiers.
- Demand read by the AI is tested deterministically by feeding a fixed AI reply (the JSON the reader asks for) through the reply parser, then the normal add path; keep the AI call separate from parsing.
- A report with a monthly grain but no date field gets a made-up `date` column on its main table, even when that table already has a date field from another file. Realistic fixed replies should name the date field.
