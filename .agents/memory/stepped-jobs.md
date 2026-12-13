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
- Restart triggers must not depend on timing: steps run concurrently after the first, so "restart when N steps are done" can miss and the test hangs. Hold the other in-flight AI calls until N steps are done, then restart (large.test has a helper).
- Demand AI readings are cached by file bytes across tests: tests needing a fresh read must make the bytes unique.
- Step concurrency is one process-wide adaptive limit (AI provider rate limits are shared): add-one after clean runs, halve + pause on 429/529/overloaded; a throttled step goes back to pending and is retried, not failed. A handler's `concurrency` is only a per-job cap.
- Estimates are calibrated from recorded step times of the same job kind; step `weight` is the only size input, so keep weights proportional to real work when adding a job kind.
- Stubbed test steps are partly CPU-bound (prompt building), so concurrency tests need a stub delay of a few hundred ms to see real overlap.
