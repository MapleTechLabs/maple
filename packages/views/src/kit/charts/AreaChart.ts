// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { type AreaChartInputs, areaChartParts } from "../../charts/area-chart"
import { BucketTooltipOf } from "./BucketTooltip"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"
import { PlotFrame } from "./PlotFrame"
import { TimeseriesLegend } from "./TimeseriesLegend"

// The query-builder area chart (Effect UI), as `../../charts/area-chart`: the plot with a hidden,
// bottom or right legend. The owner keeps the chart `Model` and folds each `Message` with `update`.

export { AREA_CHART_TOKENS, type AreaChartInputs } from "../../charts/area-chart"

export const AreaChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & AreaChartInputs) => {
	const { model, onMessage } = options
	const parts = areaChartParts(model, options)
	return h.div
		.class(cn("h-full w-full", options.className))
		.onMount(MeasureChartContainer().pipe(Mount.map(onMessage)))
		.children(
			PlotFrame(h, {
				chartId: options.chartId,
				className: "h-full w-full",
				ariaLabel: "Time series",
				spec: parts.spec,
				reportPlot: options.reportPlot,
				onMessage,
				// A hoisted legend renders nothing here, but the plot frame still gets its box.
				legend: TimeseriesLegend(h, model, parts.legend, onMessage),
				legendPlacement:
					options.legend === "right" ? "right" : options.legend === "top" ? "top" : "bottom",
				tooltipBody: BucketTooltipOf(h, model.tooltip),
			}),
		)
}
