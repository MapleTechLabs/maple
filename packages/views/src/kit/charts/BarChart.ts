// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { type BarChartInputs, barChartParts } from "../../charts/bar-chart"
import { BucketTooltipOf } from "./BucketTooltip"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"
import { PlotFrame } from "./PlotFrame"
import { TimeseriesLegend } from "./TimeseriesLegend"

// The query-builder bar chart (Effect UI), as `../../charts/bar-chart`: the long tail folded into
// "Other", and its legend. The owner keeps the chart `Model` and folds each `Message` with `update`.

export { BAR_CHART_TOKENS, type BarChartInputs, bucketBarSeries } from "../../charts/bar-chart"

export const BarChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & BarChartInputs) => {
	const { model, onMessage } = options
	const parts = barChartParts(model, options)
	return h.div
		.class(cn("h-full w-full", options.className))
		.onMount(MeasureChartContainer().pipe(Mount.map(onMessage)))
		.children(
			PlotFrame(h, {
				chartId: options.chartId,
				className: "h-full w-full",
				ariaLabel: "Time series",
				host: options.host,
				spec: parts.spec,
				reportPlot: options.reportPlot,
				onMessage,
				legend: TimeseriesLegend(h, model, parts.legend, onMessage),
				legendPlacement:
					options.legend === "right" ? "right" : options.legend === "top" ? "top" : "bottom",
				tooltipBody: BucketTooltipOf(h, model.tooltip),
			}),
		)
}
