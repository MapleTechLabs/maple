import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import type { Message, Model } from "../chart"
import { ChartTooltip } from "../chart-spec"
import { MeasureChartContainer } from "../foldkit/chart-mounts"
import { plotFrame } from "../foldkit/plot-frame"
import { statsLegend } from "../foldkit/plot-legend"
import { legendRow } from "../foldkit/plot-legend"
import { typography } from "../../ui/typography"
import { chartNoData } from "../../ui/chart-frame"
import { hstack, vstack } from "../../ui/stack"
import {
	PIE_CHIP_STRIP_CLASS,
	PIE_LEGEND_LABEL,
	type PieChartInputs,
	donutCenterOf,
	fmtValue,
	pieViewModel,
} from "../pie-chart"

// The Foldkit view, for the Foldkit labs that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

const tooltipBody = (
	h: HtmlBuilder<Message>,
	tooltip: ChartTooltip,
	unit: string | undefined,
	portal: Attribute<Message>,
): Option.Option<Html> =>
	ChartTooltip.match(tooltip, {
		PieSlice: (slice) =>
			Option.some(
				typography(
					h,
					{ size: "2xs", as: "div", className: "whitespace-nowrap", attributes: [portal] },
					[
						hstack(h, { gap: "1.5", align: "center", className: "font-medium text-foreground" }, [
							h.span([
								h.Class("size-2 rounded-xs"),
								h.Style({ "background-color": slice.color }),
							]),
							h.span([], [slice.name]),
							...((slice.collapsedCount ?? 0) > 0
								? [
										typography(h, { tone: "muted", weight: "normal" }, [
											`(${slice.collapsedCount} categories)`,
										]),
									]
								: []),
						]),
						h.div(
							[h.Class("mt-0.5 text-muted-foreground tabular-nums")],
							[
								typography(h, { tone: "soft" }, [fmtValue(slice.value, unit)]),
								h.span([h.Class("px-1 text-foreground-subtle")], ["·"]),
								h.span([], [formatPercent(slice.fraction)]),
							],
						),
					],
				),
			),
		NumericBin: () => Option.none(),
		CategoricalBin: () => Option.none(),
		HeatmapSlot: () => Option.none(),
		Bucket: () => Option.none(),
	})

/** `DonutCenterTotal`: the total in the hole once the plot rect is known and the hole holds it. */
const donutCenterTotal = (
	h: HtmlBuilder<Message>,
	model: Model,
	total: number,
	unit: string | undefined,
	innerRadius: number | undefined,
): Html =>
	Option.match(donutCenterOf(model, total, unit, innerRadius), {
		onNone: () => h.empty,
		onSome: ({ left, top, holeRadius, text }) =>
			vstack(
				h,
				{
					align: "center",
					className: "absolute -translate-x-1/2 -translate-y-1/2 leading-none",
					attributes: [h.Style({ left: `${left}px`, top: `${top}px` })],
				},
				[
					typography(
						h,
						{
							tone: "foreground",
							weight: "semibold",
							numeric: true,
							attributes: [
								h.Style({
									"font-size": `${Math.min(22, holeRadius * 0.6)}px`,
									"letter-spacing": "-0.02em",
								}),
							],
						},
						[text],
					),
					h.span(
						[
							h.Class("pt-1 text-muted-foreground uppercase"),
							h.Style({
								"font-size": `${Math.min(10, holeRadius * 0.28)}px`,
								"letter-spacing": "0.04em",
							}),
						],
						["total"],
					),
				],
			),
	})

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, PieChartInputs>(
	(model, inputs, h) => {
		const { unit } = inputs
		const { isEmpty, total, tableLegend, chipLegend, tableLegendW, legendState, spec } = pieViewModel(
			model,
			inputs,
		)

		if (isEmpty) {
			return chartNoData(h, {
				className: inputs.className,
				attributes: [h.OnMount(MeasureChartContainer())],
			})
		}

		const statsTable = h.div(
			[h.Style({ width: `${tableLegendW}px`, "max-width": "100%" })],
			Option.toArray(statsLegend(h, legendState)),
		)
		const legend = tableLegend
			? statsTable
			: chipLegend
				? legendRow(h, legendState, PIE_CHIP_STRIP_CLASS)
				: undefined

		return h.div(
			[
				h.Class(cn("flex h-full w-full flex-col select-none", inputs.className)),
				h.OnMount(MeasureChartContainer()),
			],
			[
				plotFrame(h, {
					chartId: inputs.chartId,
					className: "min-h-12 min-w-0 flex-1",
					ariaLabel: PIE_LEGEND_LABEL,
					spec,
					legend,
					legendPlacement: tableLegend ? "right" : "bottom",
					...(inputs.donut === true
						? {
								reportPlot: true,
								overlay: donutCenterTotal(h, model, total, unit, inputs.innerRadius),
							}
						: undefined),
					tooltipBody: (portal) =>
						Option.flatMap(model.tooltip, (tooltip) => tooltipBody(h, tooltip, unit, portal)),
				}),
			],
		)
	},
)
