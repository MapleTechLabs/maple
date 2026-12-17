// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import {
	type MetricTemporalities,
	metricTemporalityLabel,
	metricTypeBadgeConfig,
} from "./metric-type.helpers"
import { Badge } from "./Display"

// A metric type's badge (Effect UI), as `../ui/metric-type` draws it.

export { METRIC_TYPE_COLORS, metricTemporalityLabel, metricTypeLabel } from "./metric-type.helpers"

/** The type as a tinted badge, its short label inside. */
export const MetricTypeBadge = <M>(h: Html.H<M>, type: string) => {
	const config = metricTypeBadgeConfig(type)
	return Badge(h, { variant: "secondary", className: config.className }).children(config.label)
}

/**
 * The temporality as an outline badge beside the type badge (`cumulative`, `delta`, or both), its
 * meaning in the tooltip. Nothing when none is known: a gauge, or hours from before the catalog column.
 */
export const MetricTemporalityBadge = <M>(
	h: Html.H<M>,
	temporalities: MetricTemporalities,
	size: "xs" | "default" = "default",
) => {
	const config = metricTemporalityLabel(temporalities)
	return config === null
		? null
		: Badge(h, { variant: "outline", size }).attr("title", config.title).children(config.label)
}
