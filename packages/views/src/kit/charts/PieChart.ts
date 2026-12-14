// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Option } from "effect"
import type { Model } from "../../charts/chart"
import type { ChartTooltip } from "../../charts/chart-spec"
import {
	donutCenterOf,
	PIE_CHIP_STRIP_CLASS,
	PIE_LEGEND_LABEL,
	type PieChartInputs,
	fmtValue,
	pieViewModel,
} from "../../charts/pie-chart"
import { ChartNoData } from "../ChartFrame"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { Typography } from "../Typography"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"
import { PlotFrame } from "./PlotFrame"
import { LegendRow, StatsLegend } from "./PlotLegend"

// The query-builder pie chart (Effect UI), as `../../charts/pie-chart`: the pie or donut, its chip
// legend below or its stats table beside it once the card is measured wide, and the donut's total.

export { type PieChartInputs, pieChartTokens } from "../../charts/pie-chart"

type PieSlice = Extract<ChartTooltip, { readonly _tag: "PieSlice" }>

const SliceTooltipBody = <M>(h: Html.H<M>, slice: PieSlice, unit: string | undefined) =>
	Typography(h, { size: "2xs", as: "div", className: "whitespace-nowrap" }).children(
		HStack(h, {
			gap: "1.5",
			align: "center",
			className: "border-b border-border-subtle pb-1.5 font-medium text-foreground",
		}).children(
			h.span.attrs({
				class: "size-1.5 rounded-full",
				style: styleText({
					"--series-color": slice.color,
					"background-color": "var(--series-color)",
				}),
			}),
			h.span.children(slice.name),
			(slice.collapsedCount ?? 0) > 0 &&
				Typography(h, { tone: "muted", weight: "normal" }).children(
					`(${slice.collapsedCount} categories)`,
				),
		),
		h.div
			.class("pt-1.5 text-muted-foreground tabular-nums")
			.children(
				Typography(h, { tone: "foreground", weight: "medium" }).children(fmtValue(slice.value, unit)),
				h.span.class("px-1 text-foreground-faint").children("·"),
				h.span.children(formatPercent(slice.fraction)),
			),
	)

/** `DonutCenterTotal`: the total in the hole once the plot rect is known and the hole holds it. */
const DonutCenterTotal = <M>(
	h: Html.H<M>,
	model: Model,
	total: number,
	unit: string | undefined,
	innerRadius: number | undefined,
) =>
	Option.match(donutCenterOf(model, total, unit, innerRadius), {
		onNone: () => null,
		onSome: ({ left, top, holeRadius, text }) =>
			VStack(h, {
				align: "center",
				className: "absolute -translate-x-1/2 -translate-y-1/2 leading-none",
			})
				.attr("style", styleText({ left: `${left}px`, top: `${top}px` }))
				.children(
					Typography(h, { tone: "foreground", weight: "semibold", numeric: true })
						.attr(
							"style",
							styleText({
								"font-size": `${Num.ReducerMin.combine(22, Num.multiply(holeRadius, 0.6))}px`,
								"letter-spacing": "-0.02em",
							}),
						)
						.children(text),
					h.span
						.attrs({
							class: "pt-1 text-muted-foreground uppercase",
							style: styleText({
								"font-size": `${Num.ReducerMin.combine(10, Num.multiply(holeRadius, 0.28))}px`,
								"letter-spacing": "0.04em",
							}),
						})
						.children("total"),
				),
	})

export const PieChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & PieChartInputs) => {
	const { model, onMessage, unit } = options
	const { isEmpty, total, tableLegend, chipLegend, tableLegendW, legendState, spec } = pieViewModel(
		model,
		options,
	)
	if (isEmpty) {
		return ChartNoData(h, { className: options.className }).onMount(
			MeasureChartContainer().pipe(Mount.map(onMessage)),
		)
	}
	const legend = tableLegend
		? h.div
				.attr("style", styleText({ width: `${tableLegendW}px`, "max-width": "100%" }))
				.children(Option.getOrUndefined(StatsLegend(h, legendState, onMessage)))
		: chipLegend
			? LegendRow(h, legendState, onMessage, PIE_CHIP_STRIP_CLASS)
			: undefined
	return h.div
		.class(cn("flex h-full w-full flex-col select-none", options.className))
		.onMount(MeasureChartContainer().pipe(Mount.map(onMessage)))
		.children(
			PlotFrame(h, {
				chartId: options.chartId,
				className: "min-h-12 min-w-0 flex-1",
				ariaLabel: PIE_LEGEND_LABEL,
				spec,
				onMessage,
				legend,
				legendPlacement: tableLegend ? "right" : "bottom",
				...(options.donut === true
					? {
							reportPlot: true,
							overlay: DonutCenterTotal(h, model, total, unit, options.innerRadius),
						}
					: undefined),
				tooltipBody: Option.flatMap(model.tooltip, (tooltip) =>
					tooltip._tag === "PieSlice"
						? Option.some(SliceTooltipBody(h, tooltip, unit))
						: Option.none(),
				),
			}),
		)
}
