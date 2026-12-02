import { formatNumber } from "@maple/ui/lib/format"
import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { bucketTooltipBody } from "../foldkit/bucket-tooltip"
import type { Message, Model } from "../chart"
import { ChartTooltip } from "../chart-spec"
import { plotFrame } from "../foldkit/plot-frame"
import { chartNoData } from "../../ui/chart-frame"
import { HistogramChartInputs, histogramSpecOf, histogramTooltipOf } from "../histogram-chart"

// The Foldkit view, for the Foldkit labs that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

/** A count tooltip body, shared with the lab histogram: the bucket tooltip with one "Count" row. */
export const countTooltipBody = (
	h: HtmlBuilder<Message>,
	heading: string,
	count: number,
	color: string,
	portal: Attribute<Message>,
): Html =>
	bucketTooltipBody(
		h,
		{
			_tag: "Bucket",
			heading,
			rows: [{ label: "Count", color, dashed: false, value: formatNumber(count) }],
		},
		portal,
	)

const histogramTooltipBody = (
	h: HtmlBuilder<Message>,
	tooltip: ChartTooltip,
	color: string,
	unit: string | undefined,
	portal: Attribute<Message>,
): Option.Option<Html> =>
	Option.map(histogramTooltipOf(tooltip, unit), ({ heading, count }) =>
		countTooltipBody(h, heading, count, color, portal),
	)

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, HistogramChartInputs>(
	(model, inputs, h) => {
		const { color, spec } = histogramSpecOf(inputs)
		return Option.match(spec, {
			onNone: () => chartNoData(h, { className: inputs.className }),
			onSome: (drawn) =>
				plotFrame(h, {
					chartId: inputs.chartId,
					className: inputs.className,
					ariaLabel: "Value distribution",
					spec: drawn,
					tooltipBody: (portal) =>
						Option.flatMap(model.tooltip, (tooltip) =>
							histogramTooltipBody(h, tooltip, color, inputs.unit, portal),
						),
				}),
		})
	},
)
