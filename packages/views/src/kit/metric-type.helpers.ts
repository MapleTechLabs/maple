// Framework-free state, ids and helpers the Effect UI kit reads.

// A metric type's label, badge and colour, wherever a metric is listed.

const METRIC_TYPE_CONFIG = new Map<string, Readonly<{ label: string; className: string }>>([
	["sum", { label: "Sum", className: "bg-chart-p50/15 text-chart-p50" }],
	["gauge", { label: "Gauge", className: "bg-severity-info-a2 text-severity-info" }],
	["histogram", { label: "Histogram", className: "bg-chart-4/15 text-chart-4" }],
	["exponential_histogram", { label: "Exp Hist", className: "bg-primary-a2 text-primary" }],
])

export const METRIC_TYPE_COLORS = new Map<string, string>([
	["sum", "var(--chart-p50)"],
	["gauge", "var(--severity-info)"],
	["histogram", "var(--chart-4)"],
	["exponential_histogram", "var(--primary)"],
])

/** The type's short label ("Exp Hist"), or the raw type when it is unknown. */
export const metricTypeLabel = (type: string): string => METRIC_TYPE_CONFIG.get(type)?.label ?? type

/** The type's badge label and tint; an unknown type is muted and keeps its raw name. */
export const metricTypeBadgeConfig = (type: string): Readonly<{ label: string; className: string }> =>
	METRIC_TYPE_CONFIG.get(type) ?? { label: type, className: "bg-muted text-muted-foreground" }

/** A metric's aggregation temporalities, as the catalog names them. */
export type MetricTemporalities = ReadonlyArray<"delta" | "cumulative">

const TEMPORALITY_TITLES = {
	cumulative: "Each data point is the running total since the series started.",
	delta: "Each data point is the change since the previous one.",
	both: "Some sources report running totals and others report changes in this window.",
} as const

/**
 * The temporality badge's label and tooltip: `cumulative`, `delta`, or both when the metric
 * reported with both in range. None when no temporality is known, so no badge is drawn.
 */
export const metricTemporalityLabel = (
	temporalities: MetricTemporalities,
): Readonly<{ label: string; title: string }> | null => {
	const isCumulative = temporalities.includes("cumulative")
	const isDelta = temporalities.includes("delta")
	if (isCumulative && isDelta) return { label: "cumulative + delta", title: TEMPORALITY_TITLES.both }
	if (isCumulative) return { label: "cumulative", title: TEMPORALITY_TITLES.cumulative }
	if (isDelta) return { label: "delta", title: TEMPORALITY_TITLES.delta }
	return null
}
