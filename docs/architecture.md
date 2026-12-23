# Architecture

## Stopping physical conversions

The model page and workbench use one Stop confirmation and send the same diagram cancellation request. The server requests a stop asynchronously, interrupts in-flight work and assembles completed steps into the physical diagram. The job records the remaining tables as not converted yet. The diagram can be ready for inspection while the conversion job is stopped. Continue resumes the same job without rerunning finished steps.

## Source samples and AI requests

With retention enabled, Sources displays a few samples per field and link suggestions compare value fingerprints locally. Disabling retention clears saved samples, fingerprints and value ranges, including those of removed files, and recalculates suggestions. Structure and counts remain available. Demand matching sends source field names, not samples. Logical design, lookup, revision and update requests use source metadata, not samples. The privacy regression test inspects serialized provider requests for synthetic source markers in both settings.

## Physical job recovery

Startup preserves converting and updating status when the diagram has a matching running job. This keeps polling active even if the next step is waiting for provider capacity. Recovery queues unfinished steps after seeding and lineage backfill. A stale busy flag without a running job is cleared without deleting tables or saved steps. A stopped job remains available for manual continuation when steps remain.

## Bedrock endpoint selection

The shared Bedrock client uses the saved, trimmed Base URL for both streaming and non-streaming requests, including Test connection. When the setting is empty, the SDK selects its normal endpoint for the configured region.

## Upload filters

Tests compare both picker extension lists against the source and demand readers and check the bindings on New model, both model sections, the dedicated pages and source Re-read. Legacy .xls is intentionally offered for conversion guidance.

## Empty Workspace

An empty model list shows the same New model route as the Workspace header. Loading and request errors are separate states.

## Manual source links

Source link creation validates ordered pairs of distinct fields on two active tables in one model. Only links with user origin can be deleted. User decisions on suggested or declared links do not change their origin. Both Sources tabs read the same query.

The architect reads confirmed manual links alongside other confirmed links. Explicit logical updates also check for new links when no fields or demand items changed. They attach matching joins or create missing inner joins for logical tables using both sources, keeping alternative joins and respecting locked changes. Updates use the usual change history and review flow. Deletion preserves logical joins and flags their missing link through lineage findings.
