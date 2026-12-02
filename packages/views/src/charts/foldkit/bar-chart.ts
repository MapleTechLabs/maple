import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html } from "foldkit/html"
import type { Message, Model } from "../chart"
import { MeasureChartContainer } from "./chart-mounts"
import { timeseriesLegend } from "./timeseries-legend"
import { ChartTooltip } from "../chart-spec"
import { bucketTooltipBody } from "./bucket-tooltip"
import { plotFrame } from "./plot-frame"
import { BarChartInputs, barChartParts } from "../bar-chart"

// The Foldkit view, for the Foldkit labs that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, BarChartInputs>(
	(model, inputs, h) => {
		const parts = barChartParts(model, inputs)
		const tooltipBody = (portal: Attribute<Message>): Option.Option<Html> =>
			Option.flatMap(model.tooltip, (tooltip) =>
				ChartTooltip.match(tooltip, {
					Bucket: (bucket) => Option.some(bucketTooltipBody(h, bucket, portal)),
					PieSlice: () => Option.none(),
					NumericBin: () => Option.none(),
					CategoricalBin: () => Option.none(),
					HeatmapSlot: () => Option.none(),
				}),
			)
		return h.div(
			[h.Class(cn("h-full w-full", inputs.className)), h.OnMount(MeasureChartContainer())],
			[
				plotFrame(h, {
					chartId: inputs.chartId,
					className: "h-full w-full",
					ariaLabel: "Time series",
					...(inputs.host === undefined ? undefined : { host: inputs.host }),
					spec: parts.spec,
					legend: timeseriesLegend(h, model, parts.legend),
					legendPlacement: inputs.legend === "right" ? "right" : "bottom",
					tooltipBody,
				}),
			],
		)
	},
)
