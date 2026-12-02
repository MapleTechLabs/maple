import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { chartEmpty } from "../../ui/chart-state"
import { eyebrow } from "../../ui/eyebrow"
import { bucketTooltipBody } from "./bucket-tooltip"
import type { Message, Model } from "../chart"
import { asChartUnit } from "../definitions/infra-metric"
import { hasPlottableValue } from "../infra-metric-series"
import { linkedCursorOverlay } from "./linked-cursor"
import { plotFrame } from "./plot-frame"
import { hstack } from "../../ui/stack"
import {
	CHART_EMPTY_MESSAGE,
	INFRA_METRIC_CHART_HEIGHT,
	type InfraMetricChartInputs as PlotInputs,
	type InfraMetricOptions,
	type InfraSeriesInfo,
	infraMetricModel,
} from "../infra-metric-chart"

// The Foldkit view, for the Foldkit labs and `page/*` modules that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

/** The Foldkit view's inputs: the plot's, with the header strip and overlay as Foldkit Html. */
export type InfraMetricChartInputs = PlotInputs & {
	/** The last-value strip above the plot (`header`). */
	readonly header?: Html | undefined
	/** Drawn over the plot (deploy markers); `reportPlot` makes the chart report its geometry for it. */
	readonly overlay?: Html | undefined
}

export type MetricChartInputs = Readonly<
	Omit<InfraMetricOptions, "unit" | "gradientPrefix"> &
		Omit<InfraMetricChartInputs, "spec" | "header"> & {
			unit: string
			header?: (h: HtmlBuilder<Message>, info: InfraSeriesInfo) => Html
		}
>

const chartBody = (h: HtmlBuilder<Message>, model: Model, inputs: InfraMetricChartInputs): Html => {
	if (!hasPlottableValue(inputs.spec.rows)) {
		return chartEmpty(h, { height: inputs.height }, [CHART_EMPTY_MESSAGE])
	}
	const isWaiting = inputs.isWaiting === true
	const linked = inputs.linkedChartId
	return h.div(
		[h.Class(cn(refreshingClass(isWaiting), inputs.className)), ...(isWaiting ? [h.AriaBusy(true)] : [])],
		[
			...(inputs.header === undefined ? [] : [inputs.header]),
			h.div(
				[
					h.Class("relative"),
					...(linked === undefined ? [] : [h.DataAttribute("linked-cursor-chart", linked)]),
				],
				[
					...(linked === undefined ? [] : [linkedCursorOverlay(h, linked)]),
					h.div(
						[
							h.Class("w-full"),
							h.Style({
								height: `${inputs.height ?? inputs.plotAreaHeight ?? INFRA_METRIC_CHART_HEIGHT}px`,
							}),
						],
						[
							plotFrame(h, {
								chartId: inputs.chartId,
								spec: inputs.spec,
								ariaLabel: inputs.spec.seriesLabel ?? "Utilization",
								className: "h-full w-full",
								overlay: inputs.overlay,
								reportPlot: inputs.reportPlot,
								tooltipBody: (portal) =>
									Option.flatMap(model.tooltip, (tooltip) =>
										tooltip._tag === "Bucket"
											? Option.some(bucketTooltipBody(h, tooltip, portal))
											: Option.none(),
									),
							}),
						],
					),
				],
			),
		],
	)
}

/** The infra metric chart over a built spec. */
export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, InfraMetricChartInputs>(
	(model, inputs, h) => chartBody(h, model, inputs),
)

/** `InfraMetricChart` over raw rows: the spec and the header's series info derived here. */
export const metricView = /* @__PURE__ */ Submodel.defineView<Model, Message, MetricChartInputs>(
	(model, inputs, h) => {
		const { header, ...rest } = inputs
		const { spec, info } = infraMetricModel({
			...rest,
			unit: asChartUnit(inputs.unit),
			gradientPrefix: `infra-${inputs.chartId}`,
		})
		return chartBody(h, model, {
			...rest,
			spec,
			...(header === undefined ? undefined : { header: header(h, info) }),
		})
	},
)

type SeriesHeader = (h: HtmlBuilder<Message>, info: InfraSeriesInfo) => Html

/** A chart-card header: the eyebrow title on the left, the series legend on the right. */
export const titledHeader =
	(title: string, legend: SeriesHeader): SeriesHeader =>
	(h, info) =>
		hstack(h, { gap: "3", align: "center", justify: "between", shrink: true, className: "mb-3" }, [
			eyebrow(h, { variant: "label", as: "h3", className: "shrink-0" }, [title]),
			hstack(h, { align: "stretch", justify: "end", shrink: true }, [legend(h, info)]),
		])
