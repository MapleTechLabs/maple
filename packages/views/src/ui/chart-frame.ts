import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { typography } from "./typography"
import { chartFrameClass } from "./chart-frame.helpers"
export { chartFrameClass } from "./chart-frame.helpers"

/** A chart's "No data" message, centred in the space the chart would take. */
export const chartNoData = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly className?: string | undefined
		readonly attributes?: ReadonlyArray<Attribute<M>>
	} = {},
): Html =>
	h.div(
		[h.Class(chartFrameClass("centered", options.className)), ...(options.attributes ?? [])],
		[typography(h, { size: "2xs", tone: "muted" }, ["No data"])],
	)
