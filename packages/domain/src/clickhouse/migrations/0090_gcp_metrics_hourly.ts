import type { BackfillSpec } from "../backfill"

// Migration 0090: `gcp_metrics_hourly`, the Google Cloud poller's `gcp.*` points per series and hour,
// backfilled over the raw tables' 90 days in day chunks before its views exist (the 0048 order, as
// 0066). Frozen v90 DDL: never re-derive it from a later snapshot.
const GCP_METRICS_HOURLY_COLUMNS = [
	"OrgId",
	"MetricType",
	"MetricName",
	"Hour",
	"ServiceName",
	"Resource",
	"Attributes",
	"Total",
	"Samples",
	"DatabaseMinutes",
	"RetentionDays",
]

/** Positional: a chunked backfill sets `prefer_column_name_to_alias`, see 0048. */
const GCP_METRICS_HOURLY_GROUP_BY = "1, 2, 3, 4, 5, 6, 7, 11"

const backfill = (from: "metrics_sum" | "metrics_gauge", select: string): BackfillSpec => ({
	kind: "backfill",
	target: "gcp_metrics_hourly",
	columns: GCP_METRICS_HOURLY_COLUMNS,
	from,
	tsColumn: "TimeUnix",
	select,
	where: "startsWith(MetricName, 'gcp.') AND NOT startsWith(MetricName, 'gcp.cloud_sql.query.statement.')",
	groupBy: GCP_METRICS_HOURLY_GROUP_BY,
})

export const migration_0090_gcp_metrics_hourly = {
	version: 90,
	description:
		"Create gcp_metrics_hourly and its views from metrics_sum and metrics_gauge: hourly Google Cloud series for the infra pages",
	requiredForIngest: false,
	statements: [
		"DROP VIEW IF EXISTS gcp_metrics_hourly_sum_mv",
		"DROP VIEW IF EXISTS gcp_metrics_hourly_gauge_mv",
		"CREATE TABLE IF NOT EXISTS gcp_metrics_hourly (\n    OrgId LowCardinality(String),\n    MetricType LowCardinality(String),\n    MetricName LowCardinality(String),\n    Hour DateTime,\n    ServiceName LowCardinality(String),\n    Resource Map(LowCardinality(String), String),\n    Attributes Map(LowCardinality(String), String),\n    Total SimpleAggregateFunction(sum, Float64),\n    Samples SimpleAggregateFunction(sum, UInt64),\n    DatabaseMinutes AggregateFunction(uniqIf, DateTime, UInt8),\n    RetentionDays UInt16 DEFAULT 90\n)\nENGINE = AggregatingMergeTree\nPARTITION BY toDate(Hour)\nORDER BY (OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays)\nTTL toDate(Hour) + INTERVAL 90 DAY",
		"ALTER TABLE gcp_metrics_hourly MODIFY SETTING ttl_only_drop_parts = 1",
		"TRUNCATE TABLE IF EXISTS gcp_metrics_hourly",
		backfill(
			"metrics_sum",
			"\n          OrgId,\n          'sum' AS MetricType,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          ServiceName,\n          mapFilter((k, v) -> has(['service.name', 'cloud.account.id', 'cloud.region', 'k8s.container.name', 'k8s.namespace.name', 'k8s.cluster.name', 'gcp.resource.labels.location', 'host.name', 'cloud.availability_zone', 'gcp.resource.labels.database_id', 'gcp.resource.labels.subscription_id', 'gcp.resource.labels.url_map_name', 'gcp.resource.labels.backend_target_name'], k), ResourceAttributes) AS Resource,\n          Attributes,\n          sum(Value) AS Total,\n          count() AS Samples,\n          uniqIfState(toDateTime(TimeUnix), Attributes['gcp.metric.labels.database'] != '') AS DatabaseMinutes,\n          RetentionDays",
		),
		backfill(
			"metrics_gauge",
			"\n          OrgId,\n          'gauge' AS MetricType,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          ServiceName,\n          mapFilter((k, v) -> has(['service.name', 'cloud.account.id', 'cloud.region', 'k8s.container.name', 'k8s.namespace.name', 'k8s.cluster.name', 'gcp.resource.labels.location', 'host.name', 'cloud.availability_zone', 'gcp.resource.labels.database_id', 'gcp.resource.labels.subscription_id', 'gcp.resource.labels.url_map_name', 'gcp.resource.labels.backend_target_name'], k), ResourceAttributes) AS Resource,\n          Attributes,\n          sum(Value) AS Total,\n          count() AS Samples,\n          uniqIfState(toDateTime(TimeUnix), Attributes['gcp.metric.labels.database'] != '') AS DatabaseMinutes,\n          RetentionDays",
		),
		"CREATE MATERIALIZED VIEW IF NOT EXISTS gcp_metrics_hourly_sum_mv TO gcp_metrics_hourly AS\nSELECT\n          OrgId,\n          'sum' AS MetricType,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          ServiceName,\n          mapFilter((k, v) -> has(['service.name', 'cloud.account.id', 'cloud.region', 'k8s.container.name', 'k8s.namespace.name', 'k8s.cluster.name', 'gcp.resource.labels.location', 'host.name', 'cloud.availability_zone', 'gcp.resource.labels.database_id', 'gcp.resource.labels.subscription_id', 'gcp.resource.labels.url_map_name', 'gcp.resource.labels.backend_target_name'], k), ResourceAttributes) AS Resource,\n          Attributes,\n          sum(Value) AS Total,\n          count() AS Samples,\n          uniqIfState(toDateTime(TimeUnix), Attributes['gcp.metric.labels.database'] != '') AS DatabaseMinutes,\n          RetentionDays\n        FROM metrics_sum\n        WHERE startsWith(MetricName, 'gcp.') AND NOT startsWith(MetricName, 'gcp.cloud_sql.query.statement.')\n        GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays",
		"CREATE MATERIALIZED VIEW IF NOT EXISTS gcp_metrics_hourly_gauge_mv TO gcp_metrics_hourly AS\nSELECT\n          OrgId,\n          'gauge' AS MetricType,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          ServiceName,\n          mapFilter((k, v) -> has(['service.name', 'cloud.account.id', 'cloud.region', 'k8s.container.name', 'k8s.namespace.name', 'k8s.cluster.name', 'gcp.resource.labels.location', 'host.name', 'cloud.availability_zone', 'gcp.resource.labels.database_id', 'gcp.resource.labels.subscription_id', 'gcp.resource.labels.url_map_name', 'gcp.resource.labels.backend_target_name'], k), ResourceAttributes) AS Resource,\n          Attributes,\n          sum(Value) AS Total,\n          count() AS Samples,\n          uniqIfState(toDateTime(TimeUnix), Attributes['gcp.metric.labels.database'] != '') AS DatabaseMinutes,\n          RetentionDays\n        FROM metrics_gauge\n        WHERE startsWith(MetricName, 'gcp.') AND NOT startsWith(MetricName, 'gcp.cloud_sql.query.statement.')\n        GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays",
	],
} as const
