import type { BackfillSpec } from "../backfill"

// Migration 0080: `infra_metrics_hourly` keeps the CPU and memory state under semconv's keys too
// (`system.cpu.state`, `system.memory.state`, as OTel JS host-metrics sends them). Without them a
// host's idle and busy CPU folded into one row and its hours read 0% CPU and memory. The views are
// recreated and the rollup rebuilt over the raw tables' 90 days in day chunks, in 0078's order.
// Frozen v80 DDL: never re-derive it from a later snapshot.
const INFRA_METRICS_HOURLY_COLUMNS = [
	"OrgId",
	"MetricType",
	"MetricName",
	"Hour",
	"Resource",
	"Point",
	"Total",
	"Samples",
	"Peak",
	"Floor",
	"PositiveTotal",
	"PositiveSamples",
	"PositiveFloor",
	"FirstSeen",
	"LastSeen",
	"Earliest",
	"Latest",
	"PeakAt",
	"RetentionDays",
]

/** Positional: a chunked backfill sets `prefer_column_name_to_alias`, see 0048. */
const INFRA_METRICS_HOURLY_GROUP_BY = "1, 2, 3, 4, 5, 6, 19"

const backfill = (from: "metrics_sum" | "metrics_gauge", select: string): BackfillSpec => ({
	kind: "backfill",
	target: "infra_metrics_hourly",
	columns: INFRA_METRICS_HOURLY_COLUMNS,
	from,
	tsColumn: "TimeUnix",
	select,
	where: "MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.allocatable_memory', 'k8s.container.restarts', 'k8s.deployment.desired', 'k8s.deployment.available', 'k8s.statefulset.desired_pods', 'k8s.statefulset.ready_pods', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.ready_nodes', 'k8s.job.desired_successful_pods', 'k8s.job.successful_pods', 'k8s.job.failed_pods', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count')",
	groupBy: INFRA_METRICS_HOURLY_GROUP_BY,
})

export const migration_0080_infra_rollup_semconv_state = {
	version: 80,
	description:
		"Keep system.cpu.state and system.memory.state in infra_metrics_hourly: recreate its views and rebuild it from metrics_sum and metrics_gauge",
	requiredForIngest: false,
	statements: [
		"DROP VIEW IF EXISTS infra_metrics_hourly_sum_mv",
		"DROP VIEW IF EXISTS infra_metrics_hourly_gauge_mv",
		"TRUNCATE TABLE IF EXISTS infra_metrics_hourly",
		backfill(
			"metrics_sum",
			"\n          OrgId,\n          'sum' AS MetricType,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          mapFilter((k, v) -> has(['host.name', 'host.arch', 'os.type', 'cloud.provider', 'cloud.region', 'maple_source_id', 'deployment.environment', 'deployment.environment.name', 'k8s.cluster.name', 'k8s.namespace.name', 'k8s.node.name', 'k8s.node.uid', 'k8s.pod.name', 'k8s.pod.uid', 'k8s.pod.qos_class', 'k8s.pod.start_time', 'k8s.deployment.name', 'k8s.statefulset.name', 'k8s.daemonset.name', 'k8s.job.name', 'k8s.container.name', 'k8s.container.status.last_terminated_reason', 'eks.amazonaws.com/compute-type', 'container.id', 'container.name', 'container.image.name', 'container.runtime', 'container.runtime.name', 'compose.project', 'compose.service'], k), ResourceAttributes) AS Resource,\n          mapFilter((k, v) -> has(['state', 'system.cpu.state', 'system.memory.state', 'system.filesystem.state', 'mountpoint', 'system.filesystem.mountpoint', 'type', 'system.filesystem.type', 'device', 'system.device'], k), Attributes) AS Point,\n          sum(Value) AS Total,\n          count() AS Samples,\n          max(Value) AS Peak,\n          min(Value) AS Floor,\n          sumIf(Value, Value > 0) AS PositiveTotal,\n          countIf(Value > 0) AS PositiveSamples,\n          min(if(Value > 0, Value, inf)) AS PositiveFloor,\n          min(TimeUnix) AS FirstSeen,\n          max(TimeUnix) AS LastSeen,\n          argMinState(Value, TimeUnix) AS Earliest,\n          argMaxState(Value, TimeUnix) AS Latest,\n          argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt,\n          RetentionDays",
		),
		backfill(
			"metrics_gauge",
			"\n          OrgId,\n          'gauge' AS MetricType,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          mapFilter((k, v) -> has(['host.name', 'host.arch', 'os.type', 'cloud.provider', 'cloud.region', 'maple_source_id', 'deployment.environment', 'deployment.environment.name', 'k8s.cluster.name', 'k8s.namespace.name', 'k8s.node.name', 'k8s.node.uid', 'k8s.pod.name', 'k8s.pod.uid', 'k8s.pod.qos_class', 'k8s.pod.start_time', 'k8s.deployment.name', 'k8s.statefulset.name', 'k8s.daemonset.name', 'k8s.job.name', 'k8s.container.name', 'k8s.container.status.last_terminated_reason', 'eks.amazonaws.com/compute-type', 'container.id', 'container.name', 'container.image.name', 'container.runtime', 'container.runtime.name', 'compose.project', 'compose.service'], k), ResourceAttributes) AS Resource,\n          mapFilter((k, v) -> has(['state', 'system.cpu.state', 'system.memory.state', 'system.filesystem.state', 'mountpoint', 'system.filesystem.mountpoint', 'type', 'system.filesystem.type', 'device', 'system.device'], k), Attributes) AS Point,\n          sum(Value) AS Total,\n          count() AS Samples,\n          max(Value) AS Peak,\n          min(Value) AS Floor,\n          sumIf(Value, Value > 0) AS PositiveTotal,\n          countIf(Value > 0) AS PositiveSamples,\n          min(if(Value > 0, Value, inf)) AS PositiveFloor,\n          min(TimeUnix) AS FirstSeen,\n          max(TimeUnix) AS LastSeen,\n          argMinState(Value, TimeUnix) AS Earliest,\n          argMaxState(Value, TimeUnix) AS Latest,\n          argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt,\n          RetentionDays",
		),
		"CREATE MATERIALIZED VIEW IF NOT EXISTS infra_metrics_hourly_sum_mv TO infra_metrics_hourly AS\nSELECT\n          OrgId,\n          'sum' AS MetricType,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          mapFilter((k, v) -> has(['host.name', 'host.arch', 'os.type', 'cloud.provider', 'cloud.region', 'maple_source_id', 'deployment.environment', 'deployment.environment.name', 'k8s.cluster.name', 'k8s.namespace.name', 'k8s.node.name', 'k8s.node.uid', 'k8s.pod.name', 'k8s.pod.uid', 'k8s.pod.qos_class', 'k8s.pod.start_time', 'k8s.deployment.name', 'k8s.statefulset.name', 'k8s.daemonset.name', 'k8s.job.name', 'k8s.container.name', 'k8s.container.status.last_terminated_reason', 'eks.amazonaws.com/compute-type', 'container.id', 'container.name', 'container.image.name', 'container.runtime', 'container.runtime.name', 'compose.project', 'compose.service'], k), ResourceAttributes) AS Resource,\n          mapFilter((k, v) -> has(['state', 'system.cpu.state', 'system.memory.state', 'system.filesystem.state', 'mountpoint', 'system.filesystem.mountpoint', 'type', 'system.filesystem.type', 'device', 'system.device'], k), Attributes) AS Point,\n          sum(Value) AS Total,\n          count() AS Samples,\n          max(Value) AS Peak,\n          min(Value) AS Floor,\n          sumIf(Value, Value > 0) AS PositiveTotal,\n          countIf(Value > 0) AS PositiveSamples,\n          min(if(Value > 0, Value, inf)) AS PositiveFloor,\n          min(TimeUnix) AS FirstSeen,\n          max(TimeUnix) AS LastSeen,\n          argMinState(Value, TimeUnix) AS Earliest,\n          argMaxState(Value, TimeUnix) AS Latest,\n          argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt,\n          RetentionDays\n        FROM metrics_sum\n        WHERE MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.allocatable_memory', 'k8s.container.restarts', 'k8s.deployment.desired', 'k8s.deployment.available', 'k8s.statefulset.desired_pods', 'k8s.statefulset.ready_pods', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.ready_nodes', 'k8s.job.desired_successful_pods', 'k8s.job.successful_pods', 'k8s.job.failed_pods', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count')\n        GROUP BY OrgId, MetricType, MetricName, Hour, Resource, Point, RetentionDays",
		"CREATE MATERIALIZED VIEW IF NOT EXISTS infra_metrics_hourly_gauge_mv TO infra_metrics_hourly AS\nSELECT\n          OrgId,\n          'gauge' AS MetricType,\n          MetricName,\n          toStartOfHour(toDateTime(TimeUnix)) AS Hour,\n          mapFilter((k, v) -> has(['host.name', 'host.arch', 'os.type', 'cloud.provider', 'cloud.region', 'maple_source_id', 'deployment.environment', 'deployment.environment.name', 'k8s.cluster.name', 'k8s.namespace.name', 'k8s.node.name', 'k8s.node.uid', 'k8s.pod.name', 'k8s.pod.uid', 'k8s.pod.qos_class', 'k8s.pod.start_time', 'k8s.deployment.name', 'k8s.statefulset.name', 'k8s.daemonset.name', 'k8s.job.name', 'k8s.container.name', 'k8s.container.status.last_terminated_reason', 'eks.amazonaws.com/compute-type', 'container.id', 'container.name', 'container.image.name', 'container.runtime', 'container.runtime.name', 'compose.project', 'compose.service'], k), ResourceAttributes) AS Resource,\n          mapFilter((k, v) -> has(['state', 'system.cpu.state', 'system.memory.state', 'system.filesystem.state', 'mountpoint', 'system.filesystem.mountpoint', 'type', 'system.filesystem.type', 'device', 'system.device'], k), Attributes) AS Point,\n          sum(Value) AS Total,\n          count() AS Samples,\n          max(Value) AS Peak,\n          min(Value) AS Floor,\n          sumIf(Value, Value > 0) AS PositiveTotal,\n          countIf(Value > 0) AS PositiveSamples,\n          min(if(Value > 0, Value, inf)) AS PositiveFloor,\n          min(TimeUnix) AS FirstSeen,\n          max(TimeUnix) AS LastSeen,\n          argMinState(Value, TimeUnix) AS Earliest,\n          argMaxState(Value, TimeUnix) AS Latest,\n          argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt,\n          RetentionDays\n        FROM metrics_gauge\n        WHERE MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.allocatable_memory', 'k8s.container.restarts', 'k8s.deployment.desired', 'k8s.deployment.available', 'k8s.statefulset.desired_pods', 'k8s.statefulset.ready_pods', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.ready_nodes', 'k8s.job.desired_successful_pods', 'k8s.job.successful_pods', 'k8s.job.failed_pods', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count')\n        GROUP BY OrgId, MetricType, MetricName, Hour, Resource, Point, RetentionDays",
	],
} as const
