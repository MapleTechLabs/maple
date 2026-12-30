import { Array as Arr } from "effect"

/**
 * The names the span-metrics connector gives its calls counter, by pipeline and version.
 * `span_calls_hourly` holds these, and the reads that use it take only these.
 */
export const SPAN_CALLS_METRICS = ["traces.span.metrics.calls", "span.metrics.calls", "calls"] as const

export const SPAN_CALLS_METRICS_SQL = Arr.join(
	Arr.map(SPAN_CALLS_METRICS, (name) => `'${name}'`),
	", ",
)

/**
 * The key columns `span_calls_hourly` derives from a `metrics_sum` point. The view writes them and
 * the read derives them again for the partial hours, so a series keeps its key across both.
 */
export const SPAN_CALLS_KEY_SQL = {
	SpanKind: "Attributes['span.kind']",
	ScopeHash: "cityHash64(ScopeName, ScopeVersion)",
	AttributesHash: "cityHash64(mapKeys(Attributes), mapValues(Attributes))",
	ResourceHash: "cityHash64(mapKeys(ResourceAttributes), mapValues(ResourceAttributes))",
	IsDelta: "toUInt8(AggregationTemporality = 1)",
	CounterStart: "if(AggregationTemporality = 1, toDateTime64(0, 9), StartTimeUnix)",
} as const
