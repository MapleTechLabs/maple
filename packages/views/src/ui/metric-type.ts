import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "./display"
import { metricTypeBadgeConfig } from "./metric-type.helpers"
export { metricTypeLabel, metricTypeBadgeConfig, METRIC_TYPE_COLORS } from "./metric-type.helpers"

/** The type as a tinted badge. */
export const metricTypeBadge = <M>(h: HtmlBuilder<M>, type: string): Html => {
	const config = metricTypeBadgeConfig(type)
	return badge(h, { variant: "secondary", className: config.className }, [config.label])
}
