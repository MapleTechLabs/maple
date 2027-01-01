import type { BackfillSpec } from "../backfill"

// Migration 0093: `span_calls_hourly`, the span-metrics calls counter per series and hour. A staging
// table is backfilled over the raw 90 days and then renamed: reads take raw points until the table
// exists, so a half-filled or abandoned backfill never answers a chart. `span_metrics_calls_hourly`
// stays until no deployed version reads it. Frozen v93 DDL: never re-derive it from a later snapshot.
const backfill: BackfillSpec = {
	kind: "backfill",
	target: "span_calls_hourly__v93",
	columns: [
		"OrgId",
		"MetricName",
		"Hour",
		"ServiceName",
		"ServiceNamespace",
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
	select: "\n          OrgId,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          ServiceName,\n          ResourceAttributes['service.namespace'] AS ServiceNamespace,\n          Attributes['span.kind'] AS SpanKind,\n          cityHash64(ScopeName, ScopeVersion) AS ScopeHash,\n          cityHash64(mapKeys(Attributes), mapValues(Attributes)) AS AttributesHash,\n          cityHash64(mapKeys(ResourceAttributes), mapValues(ResourceAttributes)) AS ResourceHash,\n          toUInt8(AggregationTemporality = 1) AS IsDelta,\n          if(AggregationTemporality = 1, toDateTime64(0, 9), StartTimeUnix) AS CounterStart,\n          argMinState(Value, TimeUnix) AS FirstValue,\n          argMaxState(Value, TimeUnix) AS LastValue,\n          max(Value) AS Peak,\n          sum(Value) AS Total,\n          count() AS Samples,\n          min(TimeUnix) AS FirstSeen,\n          max(TimeUnix) AS LastSeen,\n          RetentionDays",
	where: "MetricName IN ('traces.span.metrics.calls', 'span.metrics.calls', 'calls') AND bitAnd(Flags, 1) = 0",
	// Positional: a chunked backfill sets `prefer_column_name_to_alias`, see 0048.
	groupBy: "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 19",
}

export const migration_0093_span_calls_hourly = {
	version: 93,
	description:
		"Create span_calls_hourly and its view from metrics_sum: hourly span-metrics calls that count restarts, new series and delta points",
	requiredForIngest: false,
	// A table renamed into place without its view would read as no traffic.
	failureIsFatal: true,
	statements: [
		"DROP VIEW IF EXISTS span_calls_hourly_mv",
		"DROP TABLE IF EXISTS span_calls_hourly__v93",
		"CREATE TABLE IF NOT EXISTS span_calls_hourly__v93 (\n    OrgId LowCardinality(String),\n    MetricName LowCardinality(String),\n    Hour DateTime,\n    ServiceName LowCardinality(String),\n    ServiceNamespace LowCardinality(String),\n    SpanKind LowCardinality(String),\n    ScopeHash UInt64,\n    AttributesHash UInt64,\n    ResourceHash UInt64,\n    IsDelta UInt8,\n    CounterStart DateTime64(9),\n    FirstValue AggregateFunction(argMin, Float64, DateTime64(9)),\n    LastValue AggregateFunction(argMax, Float64, DateTime64(9)),\n    Peak SimpleAggregateFunction(max, Float64),\n    Total SimpleAggregateFunction(sum, Float64),\n    Samples SimpleAggregateFunction(sum, UInt64),\n    FirstSeen SimpleAggregateFunction(min, DateTime64(9)),\n    LastSeen SimpleAggregateFunction(max, DateTime64(9)),\n    RetentionDays UInt16 DEFAULT 90\n)\nENGINE = AggregatingMergeTree\nPARTITION BY toDate(Hour)\nORDER BY (OrgId, MetricName, Hour, ServiceName, ServiceNamespace, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, RetentionDays)\nTTL toDate(Hour) + INTERVAL 90 DAY",
		backfill,
		"DROP TABLE IF EXISTS span_calls_hourly",
		"RENAME TABLE span_calls_hourly__v93 TO span_calls_hourly",
		"ALTER TABLE span_calls_hourly MODIFY SETTING ttl_only_drop_parts = 1",
		"CREATE MATERIALIZED VIEW IF NOT EXISTS span_calls_hourly_mv TO span_calls_hourly AS\nSELECT\n          OrgId,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          ServiceName,\n          ResourceAttributes['service.namespace'] AS ServiceNamespace,\n          Attributes['span.kind'] AS SpanKind,\n          cityHash64(ScopeName, ScopeVersion) AS ScopeHash,\n          cityHash64(mapKeys(Attributes), mapValues(Attributes)) AS AttributesHash,\n          cityHash64(mapKeys(ResourceAttributes), mapValues(ResourceAttributes)) AS ResourceHash,\n          toUInt8(AggregationTemporality = 1) AS IsDelta,\n          if(AggregationTemporality = 1, toDateTime64(0, 9), StartTimeUnix) AS CounterStart,\n          argMinState(Value, TimeUnix) AS FirstValue,\n          argMaxState(Value, TimeUnix) AS LastValue,\n          max(Value) AS Peak,\n          sum(Value) AS Total,\n          count() AS Samples,\n          min(TimeUnix) AS FirstSeen,\n          max(TimeUnix) AS LastSeen,\n          RetentionDays\n        FROM metrics_sum\n        WHERE MetricName IN ('traces.span.metrics.calls', 'span.metrics.calls', 'calls') AND bitAnd(Flags, 1) = 0\n        GROUP BY OrgId, MetricName, Hour, ServiceName, ServiceNamespace, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, RetentionDays",
	],
} as const
