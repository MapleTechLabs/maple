import * as Integrations from "@maple/query-engine-integrations"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import {
	QueryEngineValidationError,
	type ContainerInfraTimeseriesRequest,
	type HostInfraTimeseriesRequest,
	type NodeInfraTimeseriesRequest,
	type PodInfraTimeseriesRequest,
	type WorkloadInfraTimeseriesRequest,
} from "@maple/domain/http"
import { Number as Num, Array as Arr, Effect, Result } from "effect"
import type { InfraMetric } from "@maple/domain/infra-rollup"

/**
 * Helpers shared between the query-engine handlers and the app-side query
 * registry (`./registry`).
 *
 * They live here rather than in either caller because both need them: the
 * registry's `compile` needs the metric name, while the handler needs the unit
 * for the response. Duplicating the switch would let those two drift, which is
 * exactly the failure the registry exists to prevent.
 */

export const toCloudflareFilters = (payload: {
	readonly hosts?: ReadonlyArray<string> | undefined
	readonly cacheStatuses?: ReadonlyArray<string> | undefined
	readonly statusClasses?: ReadonlyArray<string> | undefined
	readonly paths?: ReadonlyArray<string> | undefined
	readonly pathContains?: string | undefined
	readonly countries?: ReadonlyArray<string> | undefined
	readonly methods?: ReadonlyArray<string> | undefined
	readonly protocols?: ReadonlyArray<string> | undefined
	readonly deviceTypes?: ReadonlyArray<string> | undefined
	readonly firewallActions?: ReadonlyArray<string> | undefined
	readonly firewallSources?: ReadonlyArray<string> | undefined
	readonly firewallRuleIds?: ReadonlyArray<string> | undefined
	readonly dnsQueryNames?: ReadonlyArray<string> | undefined
	readonly dnsResponseCodes?: ReadonlyArray<string> | undefined
}): Integrations.CloudflareFilterOpts => ({
	hosts: payload.hosts,
	cacheStatuses: payload.cacheStatuses,
	statusClasses: payload.statusClasses,
	paths: payload.paths,
	pathContains: payload.pathContains,
	countries: payload.countries,
	methods: payload.methods,
	protocols: payload.protocols,
	deviceTypes: payload.deviceTypes,
	firewallActions: payload.firewallActions,
	firewallSources: payload.firewallSources,
	firewallRuleIds: payload.firewallRuleIds,
	dnsQueryNames: payload.dnsQueryNames,
	dnsResponseCodes: payload.dnsResponseCodes,
})

export const partitionWindowAround = (timestamp: string): { startTime: string; endTime: string } => {
	const ms = parseWarehouseDateTime(timestamp)
	return {
		startTime: formatWarehouseDateTime(Num.subtract(ms, 3_600_000)),
		endTime: formatWarehouseDateTime(Num.sum(ms, 3_600_000)),
	}
}

/** Metric name + response unit for a pod infra metric. */
export const podMetricSpec = (
	metric: PodInfraTimeseriesRequest["metric"],
): { readonly metricName: InfraMetric; readonly unit: "cores" | "percent" } => {
	switch (metric) {
		case "cpu_usage":
			return { metricName: "k8s.pod.cpu.usage", unit: "cores" as const }
		case "cpu_limit":
			return {
				metricName: "k8s.pod.cpu_limit_utilization",
				unit: "percent" as const,
			}
		case "cpu_request":
			return {
				metricName: "k8s.pod.cpu_request_utilization",
				unit: "percent" as const,
			}
		case "memory_limit":
			return {
				metricName: "k8s.pod.memory_limit_utilization",
				unit: "percent" as const,
			}
		case "memory_request":
			return {
				metricName: "k8s.pod.memory_request_utilization",
				unit: "percent" as const,
			}
	}
}

/** Metric name + response unit for a node infra metric. */
export const nodeMetricSpec = (
	metric: NodeInfraTimeseriesRequest["metric"],
): {
	readonly metricName: InfraMetric
	readonly capacityMetricName?: InfraMetric
	readonly unit: "cores" | "percent" | "bytes" | "seconds"
} => {
	switch (metric) {
		case "cpu_usage":
			return { metricName: "k8s.node.cpu.usage", unit: "cores" as const }
		case "cpu_utilization":
			return {
				metricName: "k8s.node.cpu.usage",
				capacityMetricName: "k8s.node.allocatable_cpu",
				unit: "percent" as const,
			}
		case "memory_usage":
			return { metricName: "k8s.node.memory.working_set", unit: "bytes" as const }
		case "memory_utilization":
			return {
				metricName: "k8s.node.memory.working_set",
				capacityMetricName: "k8s.node.allocatable_memory",
				unit: "percent" as const,
			}
		case "uptime":
			return { metricName: "k8s.node.uptime", unit: "seconds" as const }
	}
}

/** Metric name + response unit for a workload infra metric. */
export const workloadMetricSpec = (
	metric: WorkloadInfraTimeseriesRequest["metric"],
): { readonly metricName: InfraMetric; readonly unit: "cores" | "percent" } => {
	switch (metric) {
		case "cpu_usage":
			return { metricName: "k8s.pod.cpu.usage", unit: "cores" as const }
		case "cpu_limit":
			return {
				metricName: "k8s.pod.cpu_limit_utilization",
				unit: "percent" as const,
			}
		case "memory_limit":
			return {
				metricName: "k8s.pod.memory_limit_utilization",
				unit: "percent" as const,
			}
	}
}

/**
 * Metric name, grouping key, unit and query family for a host metric.
 *
 * Shared like the pod/node/workload specs: the registry needs `metricName` and
 * `family` to build the query, the handler needs `unit` and
 * `groupByAttributeKey` for its response. `filesystem` reads used fractions
 * per mount (from usage bytes or utilization), `network` a counter rate.
 */
export const hostMetricSpec = (metric: HostInfraTimeseriesRequest["metric"]) => {
	switch (metric) {
		case "cpu":
			return {
				metricName: "system.cpu.utilization",
				groupByAttributeKey: "state",
				unit: "percent" as const,
				family: "gauge" as const,
			}
		case "memory":
			return {
				metricName: "system.memory.utilization",
				groupByAttributeKey: "state",
				unit: "percent" as const,
				family: "gauge" as const,
			}
		case "filesystem":
			return {
				metricName: "system.filesystem.usage",
				groupByAttributeKey: "mountpoint",
				unit: "percent" as const,
				family: "filesystem" as const,
			}
		case "load15":
			return {
				metricName: "system.cpu.load_average.15m",
				groupByAttributeKey: undefined,
				unit: "load" as const,
				family: "gauge" as const,
			}
		case "network":
			return {
				metricName: "system.network.io",
				groupByAttributeKey: "direction",
				unit: "bytes_per_second" as const,
				family: "network" as const,
			}
	}
}

/**
 * Metric name(s), grouping/labeling, unit and query-family flag for a container
 * infra metric. `isSum` routes to the metrics_sum query; docker percent gauges
 * carry `divideBy: 100` so chart scales match the pod pages (0..1).
 */
export const containerMetricSpec = (metric: ContainerInfraTimeseriesRequest["metric"]) => {
	switch (metric) {
		case "cpu":
			return {
				metricNames: Arr.make("container.cpu.utilization"),
				unit: "percent" as const,
				isSum: false,
				average: undefined,
				divideBy: 100,
				metricLabels: undefined,
				groupByAttributeKey: undefined,
			}
		case "memory_percent":
			return {
				metricNames: Arr.make("container.memory.percent"),
				unit: "percent" as const,
				isSum: false,
				average: undefined,
				divideBy: 100,
				metricLabels: undefined,
				groupByAttributeKey: undefined,
			}
		case "uptime":
			return {
				metricNames: Arr.make("container.uptime"),
				unit: "seconds" as const,
				isSum: false,
				average: undefined,
				divideBy: undefined,
				metricLabels: undefined,
				groupByAttributeKey: undefined,
			}
		case "memory_bytes":
			// Sampled bytes, not a cumulative counter — summing a bucket's samples
			// would inflate the chart by samples-per-bucket.
			return {
				metricNames: Arr.make("container.memory.usage.total"),
				unit: "bytes" as const,
				isSum: true,
				average: true,
				divideBy: undefined,
				metricLabels: undefined,
				groupByAttributeKey: undefined,
			}
		case "network":
			return {
				metricNames: Arr.make(
					"container.network.io.usage.rx_bytes",
					"container.network.io.usage.tx_bytes",
				),
				unit: "bytes_per_second" as const,
				isSum: true,
				average: undefined,
				divideBy: undefined,
				metricLabels: [
					["container.network.io.usage.rx_bytes", "receive"],
					["container.network.io.usage.tx_bytes", "transmit"],
				] as ReadonlyArray<readonly [string, string]>,
				groupByAttributeKey: undefined,
			}
		case "disk_io":
			return {
				metricNames: Arr.make("container.blockio.io_service_bytes_recursive"),
				unit: "bytes_per_second" as const,
				isSum: true,
				average: undefined,
				divideBy: undefined,
				metricLabels: undefined,
				groupByAttributeKey: "operation",
			}
	}
}

/**
 * A funnel definition the query builder cannot compile is a caller error, not a
 * warehouse one: the builder's `ProductEventsFunnelError` lands in the 400
 * envelope here, before the registry's `compile` would treat it as a defect.
 * Shared by the internal endpoint and the share API's `product_events_funnel`
 * route plan.
 *
 * Breakdown options are checked through the BREAKDOWN builder: `limit` is
 * validated there and nowhere else, so validating the plain funnel for a
 * breakdown request would let `InvalidLimit` through to `compile`.
 */
export const validateFunnelDefinition = (
	opts: CH.ProductEventsFunnelOpts | CH.ProductEventsFunnelBreakdownOpts,
	/** The drop-off details builders need two steps; check through one of them. */
	variant: "counts" | "details" = "counts",
): Effect.Effect<void, QueryEngineValidationError> =>
	validateThroughBuilder(
		"breakdownBy" in opts
			? CH.productEventsFunnelBreakdownQuery(opts)
			: variant === "details"
				? CH.productEventsFunnelTimingQuery(opts)
				: CH.productEventsFunnelQuery(opts),
	)

/** The paths builder's own checks (depth, branches, window, a named anchor), as a 400. */
export const validatePathsDefinition = (
	opts: CH.ProductEventsPathsOpts,
): Effect.Effect<void, QueryEngineValidationError> => validateThroughBuilder(CH.productEventsPathsQuery(opts))

const validateThroughBuilder = (
	built: Result.Result<unknown, CH.ProductEventsFunnelError>,
): Effect.Effect<void, QueryEngineValidationError> =>
	Effect.fromResult(built).pipe(
		Effect.asVoid,
		Effect.mapError(
			(error) => new QueryEngineValidationError({ message: error.message, details: [error.reason] }),
		),
	)
