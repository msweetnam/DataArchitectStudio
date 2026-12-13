---
name: Stepped architect jobs
description: How long architect jobs (conversion, push, design, revision, proposal, update) run, and how tests drive them.
---
All long architect work runs as persisted, resumable jobs split into steps; no in-memory running maps or fire-and-forget promises.
**Why:** the user's clients have models of 1,000+ tables; one-shot requests got cut off and server restarts lost work (user spec "Large models, part 1").
**How to apply:**
- A reply cut off (length) or unparseable is never applied/saved/shown; split the step smaller instead. New AI paths must follow this.
- Every decision (with rationale) goes into every job via a compact digest — never truncate to "last N".
- Step fingerprints decide reuse; anything a step's output depends on must be in its fingerprint.
- Tests must import the job handlers module (handlers register on import) and use the AI stub + request-size override instead of real AI.
- Simulate a restart in a stub by NOT awaiting the forget-active-jobs call (awaiting deadlocks), then resume running jobs.
- Demand AI readings are cached by file bytes across tests: tests needing a fresh read must make the bytes unique.
