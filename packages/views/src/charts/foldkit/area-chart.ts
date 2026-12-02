import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { Message, type Model } from "../chart"
import { MeasureChartContainer } from "./chart-mounts"
import { ChartTooltip } from "../chart-spec"
import { bucketTooltipBody } from "./bucket-tooltip"
import { plotFrame } from "./plot-frame"
import { timeseriesLegend } from "./timeseries-legend"
import { AreaChartInputs, areaChartParts } from "../area-chart"

// The Foldkit view, for the Foldkit labs that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

const tooltipBody = (
	h: HtmlBuilder<Message>,
	tooltip: ChartTooltip,
	portal: Attribute<Message>,
): Option.Option<Html> =>
	ChartTooltip.match(tooltip, {
		Bucket: (bucket) => Option.some(bucketTooltipBody(h, bucket, portal)),
		PieSlice: () => Option.none(),
		NumericBin: () => Option.none(),
		CategoricalBin: () => Option.none(),
		HeatmapSlot: () => Option.none(),
	})

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, AreaChartInputs>(
	(model, inputs, h) => {
		const parts = areaChartParts(model, inputs)
		const legend = timeseriesLegend(h, model, parts.legend)
		return h.div(
			[h.Class(cn("h-full w-full", inputs.className)), h.OnMount(MeasureChartContainer())],
			[
				plotFrame(h, {
					chartId: inputs.chartId,
					className: "h-full w-full",
					ariaLabel: "Time series",
					spec: parts.spec,
					reportPlot: inputs.reportPlot,
					// A hoisted legend renders nothing here, but the plot frame still gets an element.
					legend,
					legendPlacement: inputs.legend === "right" ? "right" : "bottom",
					tooltipBody: (portal) =>
						Option.flatMap(model.tooltip, (tooltip) => tooltipBody(h, tooltip, portal)),
				}),
			],
		)
	},
)
