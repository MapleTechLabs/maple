import { Array as Arr } from "effect"

/**
 * What `infra_metrics_hourly` keeps: the infra pages' metrics and the attribute keys they read. The query
 * engine types its rollup reads to these lists, so reading anything else does not compile.
 */

/** Host metrics (hostmetrics receiver, or a Prometheus-shaped shipper writing gauges). */
export const INFRA_HOST_METRICS = [
	"system.cpu.utilization",
	"system.cpu.load_average.15m",
	"system.cpu.logical.count",
	"system.memory.utilization",
	"system.memory.usage",
	"system.filesystem.utilization",
	"system.filesystem.usage",
] as const

/** Kubernetes pod, node, container and workload metrics (kubeletstats and k8s_cluster receivers). */
export const INFRA_K8S_METRICS = [
	"k8s.pod.cpu.usage",
	"k8s.pod.cpu_limit_utilization",
	"k8s.pod.cpu_request_utilization",
	"k8s.pod.memory_limit_utilization",
	"k8s.pod.memory_request_utilization",
	"k8s.pod.memory.usage",
	"k8s.node.cpu.usage",
	"k8s.node.uptime",
	"k8s.node.memory.working_set",
	"k8s.node.allocatable_cpu",
	"k8s.node.allocatable_memory",
	"k8s.container.restarts",
	"k8s.deployment.desired",
	"k8s.deployment.available",
	"k8s.statefulset.desired_pods",
	"k8s.statefulset.ready_pods",
	"k8s.daemonset.desired_scheduled_nodes",
	"k8s.daemonset.ready_nodes",
	"k8s.job.desired_successful_pods",
	"k8s.job.successful_pods",
	"k8s.job.failed_pods",
] as const

/** Docker container metrics (docker_stats receiver). */
export const INFRA_CONTAINER_METRICS = [
	"container.cpu.utilization",
	"container.memory.percent",
	"container.uptime",
	"container.cpu.limit",
	"container.memory.usage.total",
	"container.memory.usage.limit",
	"container.restarts",
	"container.pids.count",
] as const

export const INFRA_ROLLUP_METRICS = [
	...INFRA_HOST_METRICS,
	...INFRA_K8S_METRICS,
	...INFRA_CONTAINER_METRICS,
] as const

/** Resource attributes the rows keep: every key an infra page groups, filters or labels by. */
export const INFRA_ROLLUP_RESOURCE_KEYS = [
	"host.name",
	"host.arch",
	"os.type",
	"cloud.provider",
	"cloud.region",
	"maple_source_id",
	"deployment.environment",
	"deployment.environment.name",
	"k8s.cluster.name",
	"k8s.namespace.name",
	"k8s.node.name",
	"k8s.node.uid",
	"k8s.pod.name",
	"k8s.pod.uid",
	"k8s.pod.qos_class",
	"k8s.pod.start_time",
	"k8s.deployment.name",
	"k8s.statefulset.name",
	"k8s.daemonset.name",
	"k8s.job.name",
	"k8s.container.name",
	"k8s.container.status.last_terminated_reason",
	"eks.amazonaws.com/compute-type",
	"container.id",
	"container.name",
	"container.image.name",
	"container.runtime",
	"container.runtime.name",
	"compose.project",
	"compose.service",
] as const

/**
 * Point attributes the rows keep: the CPU, memory and filesystem state and the filesystem keys, in both
 * spellings (the hostmetrics receiver's bare keys, semconv's `system.*` ones). The per-core `cpu` /
 * `system.cpu.logical_number` attribute is dropped, so each host's CPU states roll up into one row per hour.
 */
export const INFRA_ROLLUP_POINT_KEYS = [
	"state",
	"system.cpu.state",
	"system.memory.state",
	"system.filesystem.state",
	"mountpoint",
	"system.filesystem.mountpoint",
	"type",
	"system.filesystem.type",
	"device",
	"system.device",
] as const

const sqlList = (values: ReadonlyArray<string>) =>
	Arr.join(
		Arr.map(values, (value) => `'${value}'`),
		", ",
	)

/** The lists as SQL, for the views (migration 0078 and the local step hold frozen copies). */
export const INFRA_ROLLUP_METRICS_SQL = sqlList(INFRA_ROLLUP_METRICS)
export const INFRA_ROLLUP_RESOURCE_KEYS_SQL = sqlList(INFRA_ROLLUP_RESOURCE_KEYS)
export const INFRA_ROLLUP_POINT_KEYS_SQL = sqlList(INFRA_ROLLUP_POINT_KEYS)
