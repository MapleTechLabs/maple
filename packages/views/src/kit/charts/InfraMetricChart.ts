// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import type { Message as ChartMessage, Model as ChartModel } from "../../charts/chart"
import { asChartUnit } from "../../charts/definitions/infra-metric"
import {
	CHART_EMPTY_MESSAGE,
	INFRA_METRIC_CHART_HEIGHT,
	type InfraMetricChartInputs,
	type InfraMetricOptions,
	type InfraSeriesInfo,
	infraMetricModel,
} from "../../charts/infra-metric-chart"
import { hasPlottableValue } from "../../charts/infra-metric-series"
import { ChartEmpty } from "../ChartState"
import { Eyebrow } from "../Eyebrow"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { BucketTooltipBody } from "./BucketTooltip"
import type { ChartViewOptions } from "./Chart"
import { LinkedCursorOverlay } from "./LinkedCursor"
import { PlotFrame } from "./PlotFrame"

// The infra metric chart (Effect UI), as `../../charts/infra-metric-chart`: the last-value header,
// the linked-cursor marker and overlay, and the plot box. `InfraMetricChart` draws a built spec,
// `MetricChart` builds it from rows and hands the header the series info.

export {
	CHART_EMPTY_MESSAGE,
	INFRA_METRIC_CHART_HEIGHT,
	type InfraMetricOptions,
	type InfraMetricSpec,
	type InfraSeriesInfo,
	infraMetricModel,
	infraMetricSpec,
} from "../../charts/infra-metric-chart"

export type InfraMetricChartOptions<M> = ChartViewOptions<M> &
	Omit<InfraMetricChartInputs, "header" | "overlay"> &
	Readonly<{
		/** The last-value strip above the plot. */
		header?: View.Content<M> | undefined
		/** Drawn over the plot (deploy markers); `reportPlot` makes the chart report its geometry for it. */
		overlay?: View.Content<M> | undefined
	}>

/** The infra metric chart over a built spec. */
export const InfraMetricChart = <M>(h: Html.H<M>, options: InfraMetricChartOptions<M>) => {
	const resolvedHeight = options.height ?? options.plotAreaHeight ?? INFRA_METRIC_CHART_HEIGHT
	if (!hasPlottableValue(options.spec.rows)) {
		return ChartEmpty(h, { height: resolvedHeight }, [CHART_EMPTY_MESSAGE])
	}
	const isWaiting = options.isWaiting === true
	const linked = options.linkedChartId
	return h.div
		.attrs({
			class: cn(refreshingClass(isWaiting), options.className),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			options.header,
			h.div.attrs({ class: "relative", "data-linked-cursor-chart": linked }).children(
				h.div
					.attrs({
						class: "w-full",
						style: styleText({
							height: `${resolvedHeight}px`,
						}),
					})
					.children(
						PlotFrame(h, {
							chartId: options.chartId,
							spec: options.spec,
							ariaLabel: options.spec.seriesLabel ?? "Utilization",
							className: "h-full w-full",
							onMessage: options.onMessage,
							overlay: options.overlay,
							reportPlot: options.reportPlot,
							tooltipBody: Option.flatMap(
								options.model.tooltip,
								(tooltip): Option.Option<View.Content<M>> =>
									tooltip._tag === "Bucket"
										? Option.some(BucketTooltipBody(h, tooltip))
										: Option.none(),
							),
						}),
					),
				// Painted after the plot frame so the linked crosshair and drag-to-zoom band sit above the canvas.
				linked !== undefined && LinkedCursorOverlay(h, linked),
			),
		)
}

export type MetricChartHeader<M> = (
	info: InfraSeriesInfo,
	onMessage: (message: ChartMessage) => M,
) => View.Content<M>

export type MetricChartOptions<M> = ChartViewOptions<M> &
	Readonly<
		Omit<InfraMetricOptions, "unit" | "gradientPrefix"> &
			Omit<InfraMetricChartOptions<M>, "spec" | "header" | "model" | "onMessage"> & {
				unit: string
				header?: MetricChartHeader<M> | undefined
			}
	>

/** The series currently previewed or highlighted on an `InfraMetricChart` model, or an explicit override. */
export const focusedSeriesOf = (model: ChartModel, override?: string | null): string | null => {
	if (override !== undefined) return override
	const preview = Option.orElse(model.activeGroup, () => model.focusedLegend)
	const active = Option.orElse(preview, () => model.highlightedKey)
	return Option.getOrNull(active)
}

/** `InfraMetricChart` over raw rows: the spec and the header's series info derived here. */
export const MetricChart = <M>(h: Html.H<M>, options: MetricChartOptions<M>) => {
	const { header, ...rest } = options
	const { spec, info } = infraMetricModel({
		...rest,
		hiddenKeys: options.hiddenKeys ?? options.model.hiddenKeys,
		focusedKey: focusedSeriesOf(options.model, options.focusedKey),
		unit: asChartUnit(options.unit),
		gradientPrefix: `infra-${options.chartId}`,
	})
	return InfraMetricChart(h, {
		...rest,
		spec,
		header: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(header), (renderHeader) =>
				renderHeader(info, options.onMessage),
			),
		),
	})
}

/** A chart-card header: the eyebrow title on the left, the series legend on the right. */
export const TitledHeader =
	<M>(h: Html.H<M>, title: string, legend: MetricChartHeader<M>): MetricChartHeader<M> =>
	(info, onMessage) =>
		HStack(h, {
			gap: "3",
			align: "center",
			justify: "between",
			shrink: true,
			className: "mb-3",
		}).children(
			Eyebrow(h, { variant: "label", as: "h3", className: "shrink-0" }, [title]),
			HStack(h, { align: "stretch", justify: "end", shrink: true }).children(legend(info, onMessage)),
		)
