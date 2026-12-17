/**
 * Migration 0085: what the SDK dropped and the span flags on `traces`, and the observed time, the
 * event name and the dropped attribute count on `logs`.
 *  - The counts, `Flags` and `ObservedTimestamp` are Nullable: a row from before reads NULL
 *    (unknown), where a default of 0 would claim nothing was dropped.
 *  - `logs.EventName` is computed from the `event.name` attribute the gateway already stores, so
 *    rows from before read their name too.
 * Each statement only adds a column: parts written before hold no file for it and nothing is
 * rewritten. No sorting key, view, TTL or existing column changes.
 *
 * `requiredForIngest: false`: the gateway's self-managed insert names none of these columns
 * (`GATEWAY_SELF_MANAGED_OMITTED_COLUMNS` in `tinybird/ingest-token.ts`), so a cluster below 85
 * keeps ingesting. Frozen v85 DDL: never re-derive it from a later snapshot.
 */
export const migration_0085_span_log_fidelity = {
	version: 85,
	description:
		"Add span flags and dropped counts to traces, and the observed time, event name and dropped attribute count to logs",
	requiredForIngest: false,
	statements: [
		"ALTER TABLE traces ADD COLUMN IF NOT EXISTS Flags Nullable(UInt32)",
		"ALTER TABLE traces ADD COLUMN IF NOT EXISTS DroppedAttributesCount Nullable(UInt32)",
		"ALTER TABLE traces ADD COLUMN IF NOT EXISTS DroppedEventsCount Nullable(UInt32)",
		"ALTER TABLE traces ADD COLUMN IF NOT EXISTS DroppedLinksCount Nullable(UInt32)",
		"ALTER TABLE logs ADD COLUMN IF NOT EXISTS ObservedTimestamp Nullable(DateTime64(9))",
		"ALTER TABLE logs ADD COLUMN IF NOT EXISTS EventName LowCardinality(String) DEFAULT LogAttributes['event.name']",
		"ALTER TABLE logs ADD COLUMN IF NOT EXISTS DroppedAttributesCount Nullable(UInt32)",
	],
} as const
