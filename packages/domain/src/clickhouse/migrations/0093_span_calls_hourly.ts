import type { BackfillSpec } from "../backfill"

// Migration 0093: `span_calls_hourly`, the span-metrics calls counter per series and hour, backfilled
// over the raw table's 90 days in day chunks before its view exists (the 0048 order, as 0090).
// `span_metrics_calls_hourly` stays until no deployed version reads it. Frozen v93 DDL: never
// re-derive it from a later snapshot.
const backfill: BackfillSpec = {
	kind: "backfill",
	target: "span_calls_hourly",
	columns: [
		"OrgId",
		"MetricName",
		"Hour",
		"ServiceName",
		"SpanKind",
		"ScopeHash",
		"AttributesHash",
		"ResourceHash",
		"IsDelta",
		"CounterStart",
		"FirstValue",
		"LastValue",
		"Peak",
		"Total",
		"Samples",
		"FirstSeen",
		"LastSeen",
		"RetentionDays",
	],
	from: "metrics_sum",
	tsColumn: "TimeUnix",
	select: "\n          OrgId,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          ServiceName,\n          Attributes['span.kind'] AS SpanKind,\n          cityHash64(ScopeName, ScopeVersion) AS ScopeHash,\n          cityHash64(mapKeys(Attributes), mapValues(Attributes)) AS AttributesHash,\n          cityHash64(mapKeys(ResourceAttributes), mapValues(ResourceAttributes)) AS ResourceHash,\n          toUInt8(AggregationTemporality = 1) AS IsDelta,\n          if(AggregationTemporality = 1, toDateTime64(0, 9), StartTimeUnix) AS CounterStart,\n          argMinState(Value, TimeUnix) AS FirstValue,\n          argMaxState(Value, TimeUnix) AS LastValue,\n          max(Value) AS Peak,\n          sum(Value) AS Total,\n          count() AS Samples,\n          min(TimeUnix) AS FirstSeen,\n          max(TimeUnix) AS LastSeen,\n          RetentionDays",
	where: "MetricName IN ('traces.span.metrics.calls', 'span.metrics.calls', 'calls') AND bitAnd(Flags, 1) = 0",
	// Positional: a chunked backfill sets `prefer_column_name_to_alias`, see 0048.
	groupBy: "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 18",
}

export const migration_0093_span_calls_hourly = {
	version: 93,
	description:
		"Create span_calls_hourly and its view from metrics_sum: hourly span-metrics calls that count restarts, new series and delta points",
	requiredForIngest: false,
	statements: [
		"DROP VIEW IF EXISTS span_calls_hourly_mv",
		"CREATE TABLE IF NOT EXISTS span_calls_hourly (\n    OrgId LowCardinality(String),\n    MetricName LowCardinality(String),\n    Hour DateTime,\n    ServiceName LowCardinality(String),\n    SpanKind LowCardinality(String),\n    ScopeHash UInt64,\n    AttributesHash UInt64,\n    ResourceHash UInt64,\n    IsDelta UInt8,\n    CounterStart DateTime64(9),\n    FirstValue AggregateFunction(argMin, Float64, DateTime64(9)),\n    LastValue AggregateFunction(argMax, Float64, DateTime64(9)),\n    Peak SimpleAggregateFunction(max, Float64),\n    Total SimpleAggregateFunction(sum, Float64),\n    Samples SimpleAggregateFunction(sum, UInt64),\n    FirstSeen SimpleAggregateFunction(min, DateTime64(9)),\n    LastSeen SimpleAggregateFunction(max, DateTime64(9)),\n    RetentionDays UInt16 DEFAULT 90\n)\nENGINE = AggregatingMergeTree\nPARTITION BY toDate(Hour)\nORDER BY (OrgId, MetricName, Hour, ServiceName, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, RetentionDays)\nTTL toDate(Hour) + INTERVAL 90 DAY",
		"ALTER TABLE span_calls_hourly MODIFY SETTING ttl_only_drop_parts = 1",
		"TRUNCATE TABLE IF EXISTS span_calls_hourly",
		backfill,
		"CREATE MATERIALIZED VIEW IF NOT EXISTS span_calls_hourly_mv TO span_calls_hourly AS\nSELECT\n          OrgId,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          ServiceName,\n          Attributes['span.kind'] AS SpanKind,\n          cityHash64(ScopeName, ScopeVersion) AS ScopeHash,\n          cityHash64(mapKeys(Attributes), mapValues(Attributes)) AS AttributesHash,\n          cityHash64(mapKeys(ResourceAttributes), mapValues(ResourceAttributes)) AS ResourceHash,\n          toUInt8(AggregationTemporality = 1) AS IsDelta,\n          if(AggregationTemporality = 1, toDateTime64(0, 9), StartTimeUnix) AS CounterStart,\n          argMinState(Value, TimeUnix) AS FirstValue,\n          argMaxState(Value, TimeUnix) AS LastValue,\n          max(Value) AS Peak,\n          sum(Value) AS Total,\n          count() AS Samples,\n          min(TimeUnix) AS FirstSeen,\n          max(TimeUnix) AS LastSeen,\n          RetentionDays\n        FROM metrics_sum\n        WHERE MetricName IN ('traces.span.metrics.calls', 'span.metrics.calls', 'calls') AND bitAnd(Flags, 1) = 0\n        GROUP BY OrgId, MetricName, Hour, ServiceName, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, RetentionDays",
	],
} as const
