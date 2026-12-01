// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { FixedMetricChartInputs } from "../../charts/fixed-metric-chart"
import { BucketTooltipOf } from "./BucketTooltip"
import type { ChartViewOptions } from "./Chart"
import { PlotFrame } from "./PlotFrame"

// The plot frame of the throughput, error rate and latency charts with the bucket tooltip
// (Effect UI), as `../../charts/fixed-metric-chart`.

export type FixedMetricChartOptions<M> = ChartViewOptions<M> &
	Omit<FixedMetricChartInputs, "legend" | "overlay"> &
	Readonly<{
		/** The legend strip under the plot. */
		legend?: View.Content<M> | undefined
		/** Drawn over the plot (deploy markers); `reportPlot` makes the chart report its geometry for it. */
		overlay?: View.Content<M> | undefined
	}>

export const FixedMetricChart = <M>(h: Html.H<M>, options: FixedMetricChartOptions<M>) =>
	PlotFrame(h, {
		chartId: options.chartId,
		spec: options.spec,
		ariaLabel: options.ariaLabel,
		className: options.className,
		legend: options.legend,
		overlay: options.overlay,
		reportPlot: options.reportPlot,
		onMessage: options.onMessage,
		tooltipBody: BucketTooltipOf(h, options.model.tooltip),
	})
