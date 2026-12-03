// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { metricTypeBadgeConfig } from "../ui/metric-type.helpers"
import { Badge } from "./Display"

// A metric type's badge (Effect UI), as `../ui/metric-type` draws it.

export { METRIC_TYPE_COLORS, metricTypeLabel } from "../ui/metric-type.helpers"

/** The type as a tinted badge, its short label inside. */
export const MetricTypeBadge = <M>(h: Html.H<M>, type: string) => {
	const config = metricTypeBadgeConfig(type)
	return Badge(h, { variant: "secondary", className: config.className }).children(config.label)
}
