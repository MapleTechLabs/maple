/**
 * Migration 0082: `trace_index` gains `SpanCount`, `HasRoot` and `AllSpansCounted`, and `span_links`
 * is created. Nothing is backfilled: older rows read `AllSpansCounted = 0`, which readers take as
 * unknown. `failureIsFatal` because it drops the view it recreates. Frozen v82 DDL.
 */
export const migration_0082_trace_index_span_count_and_links = {
	version: 82,
	description:
		"Count spans and mark a stored root per trace_index row, and create span_links, the linked-from locator",
	requiredForIngest: false,
	failureIsFatal: true,
	statements: [
		"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS SpanCount SimpleAggregateFunction(sum, UInt64)",
		"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS HasRoot SimpleAggregateFunction(max, UInt8)",
		"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS AllSpansCounted SimpleAggregateFunction(min, UInt8)",
		"DROP VIEW IF EXISTS trace_index_mv",
		"CREATE MATERIALIZED VIEW IF NOT EXISTS trace_index_mv TO trace_index AS\nSELECT\n          OrgId,\n          TraceId,\n          ServiceName,\n          toStartOfFiveMinutes(Timestamp) AS Bucket,\n          min(Timestamp) AS MinTimestamp,\n          max(Timestamp) AS MaxTimestamp,\n          RetentionDays,\n          count() AS SpanCount,\n          max(ParentSpanId = '') AS HasRoot,\n          toUInt8(1) AS AllSpansCounted\n        FROM traces\n        GROUP BY OrgId, TraceId, ServiceName, Bucket, RetentionDays",
		"DROP VIEW IF EXISTS span_links_mv",
		"CREATE TABLE IF NOT EXISTS span_links (\n    OrgId LowCardinality(String),\n    LinkedTraceId String,\n    LinkedSpanId String,\n    Timestamp DateTime64(9),\n    TraceId String,\n    SpanId String,\n    ServiceName LowCardinality(String),\n    SpanName LowCardinality(String),\n    SpanKind LowCardinality(String),\n    RetentionDays UInt16 DEFAULT 30\n)\nENGINE = MergeTree\nPARTITION BY toDate(Timestamp)\nORDER BY (OrgId, LinkedTraceId, LinkedSpanId, Timestamp)\nTTL toDate(Timestamp) + INTERVAL 30 DAY",
		"ALTER TABLE span_links MODIFY SETTING ttl_only_drop_parts = 1",
		"CREATE MATERIALIZED VIEW IF NOT EXISTS span_links_mv TO span_links AS\nSELECT\n          OrgId,\n          tupleElement(Link, 1) AS LinkedTraceId,\n          tupleElement(Link, 2) AS LinkedSpanId,\n          Timestamp,\n          TraceId,\n          SpanId,\n          ServiceName,\n          SpanName,\n          SpanKind,\n          RetentionDays\n        FROM traces\n        ARRAY JOIN arraySlice(arrayZip(LinksTraceId, arrayResize(LinksSpanId, length(LinksTraceId))), 1, 128) AS Link\n        WHERE notEmpty(LinksTraceId)\n          AND tupleElement(Link, 1) != ''",
	],
} as const
