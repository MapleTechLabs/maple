// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Option } from "effect"
import type { PlotBoxChartInputs } from "../../charts/plot-box-chart"
import { styleText } from "../style-text"
import { BucketTooltipBody } from "./BucketTooltip"
import type { ChartViewOptions } from "./Chart"
import { PlotFrame } from "./PlotFrame"

// The plot frame in a fixed-height box with the bucket tooltip as its body (Effect UI), as
// `../../charts/plot-box-chart`. The card around it is the page's.

export type { PlotBoxChartInputs } from "../../charts/plot-box-chart"

export const PlotBoxChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & PlotBoxChartInputs) =>
	h.div.attrs({ class: "w-full", style: styleText({ height: `${options.height}px` }) }).children(
		PlotFrame(h, {
			chartId: options.chartId,
			spec: options.spec,
			ariaLabel: options.ariaLabel,
			className: "h-full w-full",
			onMessage: options.onMessage,
			tooltipBody: Option.flatMap(options.model.tooltip, (tooltip): Option.Option<View.Content<M>> =>
				tooltip._tag === "Bucket" ? Option.some(BucketTooltipBody(h, tooltip)) : Option.none(),
			),
		}),
	)
