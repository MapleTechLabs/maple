// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import type { ChartTooltip } from "../../charts/chart-spec"
import {
	type HeatmapChartInputs,
	heatmapEmptyCell,
	heatmapEmptyColors,
	heatmapViewModel,
} from "../../charts/heatmap-chart"
import { FOOTNOTE_BLOCK_H } from "../../charts/heatmap-layout"
import { formatScalar } from "../../charts/heatmap-model"
import { chartFrameClass } from "../chart-frame.helpers"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { Swatch } from "../Swatch"
import { Typography } from "../Typography"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"
import { HeatmapLegend } from "./HeatmapLegend"
import { PlotFrame } from "./PlotFrame"

// The query-builder heatmap (Effect UI), as `../../charts/heatmap-chart`: the grid sized from the
// measured card, its ramp legend, a footnote for hidden empty rows and columns, and the cell tooltip.

export { HEATMAP_TOKENS, type HeatmapChartInputs } from "../../charts/heatmap-chart"

/** The quiet placeholder: a tiny suggestive grid with three tinted cells. */
const EmptyState = <M>(h: Html.H<M>, inputs: HeatmapChartInputs) => {
	const { amber, grout } = heatmapEmptyColors(inputs.theme)
	return h.div.class(cn("relative h-full w-full", inputs.className)).children(
		h.div.class("absolute inset-0 grid place-items-center").children(
			VStack(h, { gap: "2.5", align: "center" }).children(
				h.div
					.attrs({
						class: "grid grid-cols-8 gap-0.5 rounded-sm p-0.5",
						style: styleText({ "--series-color": grout, background: "var(--series-color)" }),
					})
					.children(
						Arr.map(Arr.range(0, 31), (index) =>
							h.div.attrs({
								class: "size-1.5 rounded-2xs",
								style: styleText({
									"--series-color": heatmapEmptyCell(amber, index),
									background: "var(--series-color)",
								}),
							}),
						),
					),
				Typography(h, { size: "2xs", tone: "muted", as: "div" }).children("No data"),
			),
		),
	)
}

type Slot = Extract<ChartTooltip, { readonly _tag: "HeatmapSlot" }>

const SlotTooltipBody = <M>(
	h: Html.H<M>,
	slot: Slot,
	colorAt: (value: number) => string,
	labelX: (x: string) => string,
	label: (y: string) => string,
	unit: string | undefined,
) =>
	h.div.class("grid gap-1.5 text-2xs").children(
		Typography(h, {
			tone: "foreground",
			weight: "medium",
			as: "div",
			className: "border-b border-border-subtle pb-1.5",
		}).children(
			h.span.children(labelX(slot.x)),
			h.span.class("px-1 text-foreground-faint").children("·"),
			h.span.children(label(slot.y)),
		),
		HStack(h, { gap: "1.5", align: "center" }).children(
			slot.value === null
				? Typography(h, { tone: "muted", className: "italic" }).children("no data")
				: [
						Swatch(h, { color: colorAt(slot.value), round: true, className: "size-1.5" }),
						Typography(h, { tone: "foreground", weight: "medium", numeric: true }).children(
							formatScalar(slot.value, unit),
						),
					],
		),
	)

export const HeatmapChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & HeatmapChartInputs) =>
	Option.match(heatmapViewModel(options.model, options), {
		onNone: () => EmptyState(h, options),
		onSome: ({ spec, footnote, layout, legend, colorAt, tooltipX, label }) =>
			h.div
				.attrs({
					class: chartFrameClass("plot", options.className),
					style: styleText({ animation: "tile-in 300ms ease both" }),
				})
				.onMount(MeasureChartContainer().pipe(Mount.map(options.onMessage)))
				.children(
					PlotFrame(h, {
						chartId: options.chartId,
						className: "h-full w-full",
						ariaLabel: "Heatmap",
						spec,
						onMessage: options.onMessage,
						legend: HeatmapLegend(h, legend),
						footer:
							footnote === null
								? undefined
								: h.p
										.attrs({
											class: "pt-1 text-right text-3xs leading-3 tabular-nums text-foreground-subtle",
											style: styleText({
												height: `${FOOTNOTE_BLOCK_H}px`,
												"padding-left": `${layout.gutter}px`,
												"padding-right": `${layout.rightInset}px`,
											}),
										})
										.children(footnote),
						tooltipBody: Option.flatMap(
							options.model.tooltip,
							(tooltip): Option.Option<View.Content<M>> =>
								tooltip._tag === "HeatmapSlot"
									? Option.some(
											SlotTooltipBody(
												h,
												tooltip,
												colorAt,
												tooltipX,
												label,
												options.unit,
											),
										)
									: Option.none(),
						),
					}),
				),
	})
