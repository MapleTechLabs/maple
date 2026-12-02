import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import type { Message, Model } from "../chart"
import { MeasureChartContainer } from "../foldkit/chart-mounts"
import { ChartTooltip } from "../chart-spec"
import { FOOTNOTE_BLOCK_H } from "../heatmap-layout"
import { heatmapLegend } from "./heatmap-legend"
import { formatScalar } from "../heatmap-model"
import { plotFrame } from "../foldkit/plot-frame"
import { typography } from "../../ui/typography"
import { swatch } from "../../ui/swatch"
import { chartFrameClass } from "../../ui/chart-frame"
import { hstack, vstack } from "../../ui/stack"
import { HeatmapChartInputs, heatmapEmptyCell, heatmapEmptyColors, heatmapViewModel } from "../heatmap-chart"

// The Foldkit view, for the Foldkit labs that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

type H = HtmlBuilder<Message>

/** The quiet placeholder: a tiny suggestive grid with three tinted cells. */
const emptyState = (h: H, inputs: HeatmapChartInputs): Html => {
	const { amber, grout: groutColor } = heatmapEmptyColors(inputs.theme)
	return h.div(
		[h.Class(cn("relative h-full w-full", inputs.className))],
		[
			h.div(
				[h.Class("absolute inset-0 grid place-items-center")],
				[
					vstack(h, { gap: "2.5", align: "center" }, [
						h.div(
							[
								h.Class("grid grid-cols-8 gap-0.5 rounded-sm p-0.5"),
								h.Style({ background: groutColor }),
							],
							Array.from({ length: 32 }, (_, i) =>
								h.div([
									h.Class("size-1.5 rounded-2xs"),
									h.Style({ background: heatmapEmptyCell(amber, i) }),
								]),
							),
						),
						typography(h, { size: "2xs", tone: "muted", as: "div" }, ["No data"]),
					]),
				],
			),
		],
	)
}

const tooltipBody = (
	h: H,
	tooltip: ChartTooltip,
	colorAt: (value: number) => string,
	labelX: (x: string) => string,
	label: (y: string) => string,
	unit: string | undefined,
	portal: Attribute<Message>,
): Option.Option<Html> =>
	tooltip._tag !== "HeatmapSlot"
		? Option.none()
		: Option.some(
				h.div(
					[h.Class("contents"), portal],
					[
						typography(h, { tone: "muted", as: "div" }, [
							h.span([], [labelX(tooltip.x)]),
							h.span([h.Class("px-1 text-foreground-faint")], ["·"]),
							h.span([], [label(tooltip.y)]),
						]),
						hstack(
							h,
							{ gap: "1.5", align: "center", className: "mt-1" },
							tooltip.value === null
								? [typography(h, { tone: "muted", className: "italic" }, ["no data"])]
								: [
										swatch(h, { color: colorAt(tooltip.value) }),
										typography(
											h,
											{ tone: "foreground", weight: "medium", numeric: true },
											[formatScalar(tooltip.value, unit)],
										),
									],
						),
					],
				),
			)

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, HeatmapChartInputs>(
	(chart, inputs, h) =>
		Option.match(heatmapViewModel(chart, inputs), {
			onNone: () => emptyState(h, inputs),
			onSome: ({ spec, footnote, layout, legend, colorAt, tooltipX, label }) =>
				h.div(
					[
						h.Class(chartFrameClass("plot", inputs.className)),
						h.Style({ animation: "tile-in 0.35s ease both" }),
						h.OnMount(MeasureChartContainer()),
					],
					[
						plotFrame(h, {
							chartId: inputs.chartId,
							className: "h-full w-full",
							ariaLabel: "Heatmap",
							spec,
							legend: heatmapLegend(h, legend),
							...(footnote === null
								? undefined
								: {
										footer: h.p(
											[
												h.Class(
													"pt-1 text-right text-3xs leading-3 tabular-nums text-foreground-subtle",
												),
												h.Style({
													height: `${FOOTNOTE_BLOCK_H}px`,
													"padding-left": `${layout.gutter}px`,
													"padding-right": `${layout.rightInset}px`,
												}),
											],
											[footnote],
										),
									}),
							tooltipBody: (portal) =>
								Option.flatMap(chart.tooltip, (tooltip) =>
									tooltipBody(h, tooltip, colorAt, tooltipX, label, inputs.unit, portal),
								),
						}),
					],
				),
		}),
)
