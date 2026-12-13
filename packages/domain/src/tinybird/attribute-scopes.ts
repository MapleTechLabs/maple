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
