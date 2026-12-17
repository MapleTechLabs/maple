import { Array as Arr, String as Str } from "effect"

/**
 * The `AttributeScope` values of `attribute_keys_hourly` and `attribute_values_hourly`: one per
 * signal and attribute map. The views write them and the reads filter on them, from here.
 * `resource` is the trace one: it predates the per-signal scopes and keeps its stored name.
 */
export const ATTRIBUTE_SCOPES = {
	span: "span",
	traceResource: "resource",
	log: "log",
	logResource: "log_resource",
	metric: "metric",
	metricResource: "metric_resource",
} as const

export type AttributeScope = (typeof ATTRIBUTE_SCOPES)[keyof typeof ATTRIBUTE_SCOPES]

/** A signal whose rows carry resource attributes. */
export type AttributeSignal = "traces" | "logs" | "metrics"

/** The scope that holds each signal's resource attributes. */
export const RESOURCE_ATTRIBUTE_SCOPES = {
	traces: ATTRIBUTE_SCOPES.traceResource,
	logs: ATTRIBUTE_SCOPES.logResource,
	metrics: ATTRIBUTE_SCOPES.metricResource,
} as const satisfies Record<AttributeSignal, AttributeScope>

/**
 * Resource keys whose value names one instance (a pod, a container, a process). The `log_resource`
 * and `metric_resource` value rollups leave them out: an agent reports a resource per pod, so each
 * would add a row per pod and hour. The keys rollup still lists them.
 */
export const PER_INSTANCE_RESOURCE_KEYS = {
	/** The key's last segment: `k8s.pod.uid`, `k8s.pod.ip`, `host.mac`, `process.pid`, `k8s.pod.start_time`. */
	lastSegments: ["uid", "ip", "mac", "pid", "parent_pid", "start_time"],
	/** `container.name` is the runtime's name of one container; `k8s.container.name` (the pod spec's) stays. */
	names: [
		"k8s.pod.name",
		"k8s.pod.hostname",
		"k8s.job.name",
		"k8s.replicaset.name",
		"container.name",
		"process.creation.time",
		"faas.instance",
	],
} as const

/** True for a key whose values the `log_resource` and `metric_resource` rollups leave out, as their views match it. */
export const isPerInstanceResourceKey = (key: string): boolean =>
	Arr.some(PER_INSTANCE_RESOURCE_KEYS.names, (name) => name === key) ||
	Arr.some(PER_INSTANCE_RESOURCE_KEYS.lastSegments, (segment) => Str.endsWith(`.${segment}`)(key))
