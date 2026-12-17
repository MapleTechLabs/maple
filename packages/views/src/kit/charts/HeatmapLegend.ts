// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Number as Num, Array as Arr } from "effect"
import { LEGEND_BLOCK_H } from "../../charts/heatmap-layout"
import type { HeatmapLegendInputs } from "../../charts/heatmap-legend"
import { formatScalar, rampPositionOf, roundTick, valueAtRampPosition } from "../../charts/heatmap-model"
import { HStack } from "../Stack"
import { styleText } from "../style-text"

// The heatmap legend (Effect UI), as `../../charts/heatmap-legend`: five stepped swatches with
// values read back through the ramp, a marker at the hovered value, and insets that line the bar
// up with the plot's columns.

export type { HeatmapLegendInputs } from "../../charts/heatmap-legend"

const LEGEND_STEPS = 5
const LEGEND_BAR_H = 8
const LEGEND_FONT_PX = 10

const translateFor = (anchor: "start" | "middle" | "end") =>
	anchor === "start" ? "translateX(0)" : anchor === "end" ? "translateX(-100%)" : "translateX(-50%)"

export const HeatmapLegend = <M>(h: Html.H<M>, inputs: HeatmapLegendInputs) => {
	const { domain, span, scaleType } = inputs
	const ticks: ReadonlyArray<{ t: number; anchor: "start" | "middle" | "end" }> =
		span <= 0
			? [{ t: 0, anchor: "start" }]
			: [
					{ t: 0, anchor: "start" },
					{ t: 0.5, anchor: "middle" },
					{ t: 1, anchor: "end" },
				]
	return h.div
		.attrs({
			"data-heatmap-legend": "",
			class: "pt-2",
			style: styleText({
				height: `${LEGEND_BLOCK_H}px`,
				"padding-left": `${inputs.insetLeft}px`,
				"padding-right": `${inputs.insetRight}px`,
			}),
		})
		.children(
			HStack(h, { align: "stretch", className: "relative gap-0.5" })
				.attr("style", styleText({ height: `${LEGEND_BAR_H}px` }))
				.children(
					Arr.map(Arr.range(0, Num.decrement(LEGEND_STEPS)), (index) =>
						h.div.attrs({
							class: "flex-1 rounded-sm",
							style: styleText({
								"background-color": "var(--series-color)",
								"--series-color": inputs.colorAt(
									valueAtRampPosition(
										Num.divideUnsafe(Num.sum(index, 0.5), LEGEND_STEPS),
										domain,
										scaleType,
									),
								),
							}),
						}),
					),
					inputs.hovered !== null &&
						h.div.attrs({
							"aria-hidden": "true",
							class: "pointer-events-none absolute -translate-x-1/2 rounded-full",
							style: styleText({
								left: `${Num.multiply(rampPositionOf(inputs.hovered, domain, scaleType), 100)}%`,
								top: "-2px",
								width: "2px",
								height: `${Num.sum(LEGEND_BAR_H, 4)}px`,
								background: "var(--foreground)",
							}),
						}),
				),
			h.div.attrs({ class: "relative mt-1.5", style: styleText({ height: "12px" }) }).children(
				Arr.map(ticks, ({ t, anchor }) =>
					h.div
						.attrs({
							class: "absolute tabular-nums text-muted-foreground",
							style: styleText({
								left: `${Num.multiply(t, 100)}%`,
								transform: translateFor(anchor),
								"font-size": `${LEGEND_FONT_PX}px`,
								"line-height": "1",
							}),
						})
						.children(
							formatScalar(
								roundTick(valueAtRampPosition(t, domain, scaleType), domain[0], span),
								inputs.unit,
							),
						),
				),
			),
		)
}
