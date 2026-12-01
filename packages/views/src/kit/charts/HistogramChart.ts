// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { Option } from "effect"
import { type HistogramChartInputs, histogramSpecOf, histogramTooltipOf } from "../../charts/histogram-chart"
import { ChartNoData } from "../ChartFrame"
import { BucketTooltipBody } from "./BucketTooltip"
import type { ChartViewOptions } from "./Chart"
import { PlotFrame } from "./PlotFrame"

// The query-builder histogram (Effect UI), as `../../charts/histogram-chart`. The owner keeps the
// chart `Model` and folds each `Message` with `../../charts/chart`'s `update`.

export { HISTOGRAM_BAR_TOKEN, type HistogramChartInputs } from "../../charts/histogram-chart"

/** A count tooltip body, shared with the lab histogram: the bucket tooltip with one "Count" row. */
export const CountTooltipBody = <M>(h: Html.H<M>, heading: string, count: number, color: string) =>
	BucketTooltipBody(h, {
		_tag: "Bucket",
		heading,
		rows: [{ label: "Count", color, dashed: false, value: formatNumber(count) }],
	})

export const HistogramChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & HistogramChartInputs) => {
	const { color, spec } = histogramSpecOf(options)
	return Option.match(spec, {
		onNone: () => ChartNoData(h, { className: options.className }),
		onSome: (drawn) =>
			PlotFrame(h, {
				chartId: options.chartId,
				className: options.className,
				ariaLabel: "Value distribution",
				spec: drawn,
				onMessage: options.onMessage,
				tooltipBody: Option.map(
					Option.flatMap(options.model.tooltip, (tooltip) =>
						histogramTooltipOf(tooltip, options.unit),
					),
					({ heading, count }) => CountTooltipBody(h, heading, count, color),
				),
			}),
	})
}
