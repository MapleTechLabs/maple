// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { Message } from "../../charts/chart"
import {
	SPARKLINE_ATTRIBUTE,
	type SparklineInputs,
	sparklineData,
	sparklineStream,
} from "../../charts/sparkline"

// A sparkline (Effect UI), as `../../charts/sparkline`: one small SVG drawn by `../../charts/spark-svg`
// with its sprung hover. The data rides on `data-sparkline`, so new values redraw the same SVG.
// The hovered point is the chart Model's `activeKey` (`hoveredIndex`).

export { hoveredIndex, hoveredPointLabel, type SparklineInputs } from "../../charts/sparkline"

/** Draws the element's `data-sparkline` and follows it. */
export const MountSparkline = Mount.makeStream("MountSparkline", {}, (element: HTMLElement) =>
	sparklineStream(element),
)

export const Sparkline = <M>(
	h: Html.H<M>,
	options: SparklineInputs & Readonly<{ onMessage: (message: Message) => M }>,
) =>
	options.values.length === 0 && options.isFramedWhenEmpty !== true
		? h.div.class(options.className)
		: h.div
				.attrs({
					class: cn("relative select-none", options.className),
					role: "img",
					"aria-label": "Trend",
					[SPARKLINE_ATTRIBUTE]: sparklineData(options),
				})
				.onMount(MountSparkline().pipe(Mount.map(options.onMessage)))
