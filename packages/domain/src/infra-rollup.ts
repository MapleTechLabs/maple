import { Array as Arr, Record as Rec } from "effect"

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
	"k8s.pod.memory.limit.utilization",
	"k8s.pod.memory.request.utilization",
	"k8s.pod.memory.usage",
	"k8s.pod.memory.working_set",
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

/** The metrics the infra pages read, under the name each query reads them by. */
export const INFRA_METRICS = [
	...INFRA_HOST_METRICS,
	...INFRA_K8S_METRICS,
	...INFRA_CONTAINER_METRICS,
] as const

export type InfraMetric = (typeof INFRA_METRICS)[number]

/**
 * Other names of the Kubernetes metrics read above by the receiver's name: the semconv name (checked
 * against semconv v1.45.0), then deprecated ones. Semconv makes most of these updowncounters, which land
 * in `metrics_sum`, so reads of them span both tables. Reads give every spelling the canonical name.
 */
/** A metric's other spellings, by its canonical name. */
export type InfraMetricAliases = { readonly [M in InfraMetric]?: ReadonlyArray<string> }

export const INFRA_METRIC_ALIASES: InfraMetricAliases = {
	"k8s.pod.cpu_limit_utilization": ["k8s.pod.cpu.limit.utilization"],
	"k8s.pod.cpu_request_utilization": ["k8s.pod.cpu.request.utilization"],
	"k8s.node.allocatable_cpu": ["k8s.node.cpu.allocatable", "k8s.node.allocatable.cpu"],
	"k8s.node.allocatable_memory": ["k8s.node.memory.allocatable", "k8s.node.allocatable.memory"],
	"k8s.container.restarts": ["k8s.container.restart.count", "k8s.container.restart_count"],
	"k8s.deployment.desired": ["k8s.deployment.pod.desired", "k8s.deployment.desired_pods"],
	"k8s.deployment.available": ["k8s.deployment.pod.available", "k8s.deployment.available_pods"],
	"k8s.statefulset.desired_pods": ["k8s.statefulset.pod.desired"],
	"k8s.statefulset.ready_pods": ["k8s.statefulset.pod.ready"],
	"k8s.daemonset.desired_scheduled_nodes": ["k8s.daemonset.node.desired_scheduled"],
	"k8s.daemonset.ready_nodes": ["k8s.daemonset.node.ready"],
	"k8s.job.desired_successful_pods": ["k8s.job.pod.desired_successful"],
	"k8s.job.successful_pods": ["k8s.job.pod.successful"],
	"k8s.job.failed_pods": ["k8s.job.pod.failed"],
}

/**
 * Metrics measuring the same share with another numerator: semconv's pod memory ratios divide the working
 * set, the receiver's the total usage. A share reads both; a limit derived as usage ÷ share pairs each
 * with its own numerator.
 */
export const INFRA_METRIC_VARIANTS: InfraMetricAliases = {
	"k8s.pod.memory_limit_utilization": ["k8s.pod.memory.limit.utilization"],
	"k8s.pod.memory_request_utilization": ["k8s.pod.memory.request.utilization"],
}

/** A metric and the variants of it a share reads. */
export const infraMetricVariants = (metric: InfraMetric): ReadonlyArray<InfraMetric> => [
	metric,
	...Arr.filter(INFRA_METRICS, (other) => Arr.contains(INFRA_METRIC_VARIANTS[metric] ?? [], other)),
]

/** Every name a metric arrives under, its canonical name first. */
export const infraMetricSpellings = (metric: InfraMetric): ReadonlyArray<string> => [
	metric,
	...(INFRA_METRIC_ALIASES[metric] ?? []),
]

/** Every spelling of `metrics`, to filter raw points or rollup rows by. */
export const infraMetricNames = (metrics: ReadonlyArray<InfraMetric>): ReadonlyArray<string> =>
	Arr.dedupe(Arr.flatMap(metrics, infraMetricSpellings))

/** The metrics the rollup keeps, in every spelling. */
export const INFRA_ROLLUP_METRICS: ReadonlyArray<string> = infraMetricNames(INFRA_METRICS)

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
 * Every spelling of each point attribute the host pages read, read in this order: the current semconv
 * key (checked against semconv v1.45.0), its deprecated semconv names, then the hostmetrics receiver's
 * bare key. SDK host-metrics packages send one of the semconv spellings, the receiver the bare one.
 * The per-core label (`CPU_CORE_POINT_ATTRIBUTES`) is not kept, so a host's cores fold per hour.
 */
export const INFRA_POINT_ATTRIBUTES = {
	cpuState: ["cpu.mode", "system.cpu.state", "state"],
	memoryState: ["system.memory.state", "state"],
	filesystemState: ["system.filesystem.state", "state"],
	filesystemMountpoint: ["system.filesystem.mountpoint", "mountpoint"],
	filesystemType: ["system.filesystem.type", "type"],
	filesystemDevice: ["system.device.name", "system.device", "device"],
} as const

/** `system.network.io` is read raw, never from the rollup. */
export const NETWORK_POINT_ATTRIBUTES = {
	networkInterface: ["network.interface.name", "system.device.name", "system.device", "device"],
	networkDirection: ["network.io.direction", "direction"],
} as const

/** `system.disk.io` is read only by custom charts. */
export const DISK_POINT_ATTRIBUTES = {
	diskDirection: ["disk.io.direction", "direction"],
} as const

/**
 * The per-core CPU label, read raw to count a host's cores when it sends no `system.cpu.logical.count`.
 * Not a custom-chart spelling: the receiver's values are `cpu0`, semconv's `0`, so filters differ.
 */
export const CPU_CORE_POINT_ATTRIBUTES = {
	cpuCore: ["cpu.logical_number", "system.cpu.logical_number", "cpu"],
} as const

const POINT_ATTRIBUTE_CONCEPTS: ReadonlyArray<ReadonlyArray<string>> = [
	...Rec.values(INFRA_POINT_ATTRIBUTES),
	...Rec.values(NETWORK_POINT_ATTRIBUTES),
	...Rec.values(DISK_POINT_ATTRIBUTES),
]

/**
 * Each host datapoint key with every spelling of what it names, the key itself first: a custom chart's
 * filter or group-by on `state` also reads `cpu.mode` and `system.memory.state`, and the other way round.
 */
export const DATAPOINT_ATTRIBUTE_SPELLINGS = Rec.fromEntries(
	Arr.map(Arr.dedupe(Arr.flatten(POINT_ATTRIBUTE_CONCEPTS)), (key) => {
		const related = Arr.flatten(
			Arr.filter(POINT_ATTRIBUTE_CONCEPTS, (concept) => Arr.contains(concept, key)),
		)
		return [key, Arr.prepend(Arr.dedupe(Arr.filter(related, (other) => other !== key)), key)] as const
	}),
)

export type InfraPointAttribute = keyof typeof INFRA_POINT_ATTRIBUTES
export type NetworkPointAttribute = keyof typeof NETWORK_POINT_ATTRIBUTES

type RollupPointKey = (typeof INFRA_POINT_ATTRIBUTES)[InfraPointAttribute][number]

/** Point attributes the rows keep: every spelling in `INFRA_POINT_ATTRIBUTES`. */
export const INFRA_ROLLUP_POINT_KEYS: ReadonlyArray<RollupPointKey> = Arr.dedupe(
	Arr.flatten(Rec.values(INFRA_POINT_ATTRIBUTES)),
)

const sqlList = (values: ReadonlyArray<string>) =>
	Arr.join(
		Arr.map(values, (value) => `'${value}'`),
		", ",
	)

/** The lists as SQL, for the views (migration 0078 and the local step hold frozen copies). */
export const INFRA_ROLLUP_METRICS_SQL = sqlList(INFRA_ROLLUP_METRICS)
export const INFRA_ROLLUP_RESOURCE_KEYS_SQL = sqlList(INFRA_ROLLUP_RESOURCE_KEYS)
export const INFRA_ROLLUP_POINT_KEYS_SQL = sqlList(INFRA_ROLLUP_POINT_KEYS)
