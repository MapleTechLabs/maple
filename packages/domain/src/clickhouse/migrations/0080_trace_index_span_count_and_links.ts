/**
 * Migration 0080: the trace index counts spans and knows whether a trace stores its root, and
 * `span_links` answers which spans link to a trace.
 *
 * `trace_index` gains `SpanCount` and `HasRoot`, two measures on the existing grain, so this is
 * additive ALTERs plus the view rebuilt from columns it already reads. NOTHING IS BACKFILLED: a
 * row written before this migration reads `SpanCount = 0`, which readers take as unknown, never
 * as "no spans" or "no root" (the index-paged `traceListQuery` skips such traces). Refilling the locator would
 * mean truncating the table every trace-id read seeks through.
 *
 * `span_links` starts empty and fills from the migration on: links recorded before it are not in
 * the lookup until their spans have aged out.
 *
 * `requiredForIngest: false`: both are MV-populated, the gateway writes neither. Frozen v80 DDL:
 * never re-derive it from a later snapshot.
 */
export const migration_0080_trace_index_span_count_and_links = {
	version: 80,
	description:
		"Count spans and mark a stored root per trace_index row, and create span_links, the linked-from locator",
	requiredForIngest: false,
	statements: [
		"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS SpanCount SimpleAggregateFunction(sum, UInt64)",
		"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS HasRoot SimpleAggregateFunction(max, UInt8)",
		"DROP VIEW IF EXISTS trace_index_mv",
		"CREATE MATERIALIZED VIEW IF NOT EXISTS trace_index_mv TO trace_index AS\nSELECT\n          OrgId,\n          TraceId,\n          ServiceName,\n          toStartOfFiveMinutes(Timestamp) AS Bucket,\n          min(Timestamp) AS MinTimestamp,\n          max(Timestamp) AS MaxTimestamp,\n          RetentionDays,\n          count() AS SpanCount,\n          max(ParentSpanId = '') AS HasRoot\n        FROM traces\n        GROUP BY OrgId, TraceId, ServiceName, Bucket, RetentionDays",
		"DROP VIEW IF EXISTS span_links_mv",
		"CREATE TABLE IF NOT EXISTS span_links (\n    OrgId LowCardinality(String),\n    LinkedTraceId String,\n    LinkedSpanId String,\n    Timestamp DateTime64(9),\n    TraceId String,\n    SpanId String,\n    ServiceName LowCardinality(String),\n    SpanName LowCardinality(String),\n    SpanKind LowCardinality(String),\n    RetentionDays UInt16 DEFAULT 30\n)\nENGINE = MergeTree\nPARTITION BY toDate(Timestamp)\nORDER BY (OrgId, LinkedTraceId, LinkedSpanId, Timestamp)\nTTL toDate(Timestamp) + INTERVAL 30 DAY",
		"ALTER TABLE span_links MODIFY SETTING ttl_only_drop_parts = 1",
		"CREATE MATERIALIZED VIEW IF NOT EXISTS span_links_mv TO span_links AS\nSELECT\n          OrgId,\n          tupleElement(Link, 1) AS LinkedTraceId,\n          tupleElement(Link, 2) AS LinkedSpanId,\n          Timestamp,\n          TraceId,\n          SpanId,\n          ServiceName,\n          SpanName,\n          SpanKind,\n          RetentionDays\n        FROM traces\n        ARRAY JOIN arraySlice(arrayZip(LinksTraceId, arrayResize(LinksSpanId, length(LinksTraceId))), 1, 128) AS Link\n        WHERE notEmpty(LinksTraceId)\n          AND tupleElement(Link, 1) != ''",
	],
} as const
