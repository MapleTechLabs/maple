// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { chartFrameClass } from "../ui/chart-frame.helpers"
import { Typography } from "./Typography"

// A chart's box and its "No data" message (Effect UI), as `../ui/chart-frame` draws them.

export { chartFrameClass } from "../ui/chart-frame.helpers"

/** A chart's "No data" message, centred in the space the chart would take. */
export const ChartNoData = <M>(h: Html.H<M>, options: Readonly<{ className?: string | undefined }> = {}) =>
	h.div
		.class(chartFrameClass("centered", options.className))
		.children(Typography(h, { size: "2xs", tone: "muted" }).children("No data"))
