// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { Message } from "../../charts/chart"
import {
	HBAR_MORE_ROW_H,
	PCT_FLOOR,
	HBAR_ROW_GAP,
	type HbarChartInputs,
	hbarBars,
	hbarLayout,
	hbarValueLabel,
} from "../../charts/hbar-chart"
import { chartFrameClass } from "../chart-frame.helpers"
import { barFillClass } from "../meter.helpers"
import { typographyClass } from "../typography.helpers"
import { ChartNoData } from "../ChartFrame"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { TruncatedText } from "../TruncatedText"
import { Typography } from "../Typography"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"

// The query-builder horizontal bar chart (Effect UI), as `../../charts/hbar-chart`: ranked DOM
// bars sized from the measured card. The hovered row is the chart Model's `activeKey`.

export { type HbarChartInputs, hbarBars } from "../../charts/hbar-chart"

export const HbarChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & HbarChartInputs) => {
	const { model, onMessage } = options
	const bars = hbarBars(options.data)
	if (bars.length === 0) return ChartNoData(h, { className: options.className })
	const { truncated, hiddenCount, rowH, barH } = hbarLayout(bars.length, model.containerHeight)
	const hover = Option.getOrNull(model.activeKey)
	return h.div
		.class(chartFrameClass("plot", options.className))
		.onMount(MeasureChartContainer().pipe(Mount.map(onMessage)))
		.on("pointerleave", onMessage(Message.LeftChart()))
		.children(
			h.div
				.attrs({
					class: cn(
						"flex h-full w-full flex-col justify-start px-1",
						truncated
							? "overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
							: "overflow-hidden",
					),
					style: styleText({
						"row-gap": `${HBAR_ROW_GAP}px`,
						"padding-bottom": `${truncated ? HBAR_MORE_ROW_H : 0}px`,
					}),
					"data-slot": "hbar-rows",
				})
				.children(
					Arr.map(bars, (bar, i) => {
						const key = String(i)
						const isHovered = hover === key
						const fade = hover !== null && !isHovered ? 0.4 : 1
						return h.div
							.attrs({
								class: cn(
									"-mx-1.5 grid min-h-0 shrink-0 items-center gap-3 rounded-sm px-1.5 text-2xs leading-none",
									isHovered && "bg-foreground/[0.045]",
								),
								style: styleText({
									"grid-template-columns": "minmax(0, 38%) 1fr max-content",
									height: `${rowH}px`,
								}),
							})
							.on("pointerenter", onMessage(Message.EnteredLegendItem({ key })))
							.children(
								TruncatedText(h, {
									text: bar.name,
									className: bar.unnamed
										? typographyClass({ tone: "muted", className: "italic" })
										: isHovered
											? "text-foreground"
											: "text-foreground-soft",
								}),
								h.div
									.attrs({
										class: "relative w-full overflow-hidden rounded-sm bg-foreground/[0.06]",
										style: styleText({ height: `${barH}px` }),
									})
									.children(
										h.div.attrs({
											class: cn(barFillClass(), "rounded-sm"),
											style: styleText({
												width: `${Num.multiply(bar.widthPct, 100)}%`,
												"background-color": bar.color,
												opacity: String(fade),
												transition: "opacity 150ms ease, width 220ms ease",
											}),
										}),
									),
								h.span
									.class("shrink-0 text-right tabular-nums text-muted-foreground")
									.children(
										Typography(h, {
											tone: isHovered ? "foreground" : "soft",
											weight: isHovered ? "medium" : "normal",
										}).children(hbarValueLabel(bar.value, options.unit)),
										h.span.class("px-1 text-foreground-faint").children("·"),
										h.span.children(formatPercent(bar.pctOfTotal, PCT_FLOOR)),
									),
							)
					}),
				),
			hiddenCount > 0 &&
				HStack(h, {
					align: "end",
					className:
						"pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t from-card via-card/90 to-transparent px-1 pt-4 text-3xs leading-none text-muted-foreground",
				})
					.attrs({
						style: styleText({ height: `${Num.sum(HBAR_MORE_ROW_H, 16)}px` }),
						"data-slot": "hbar-more",
					})
					.children(h.span.class("pb-px").children(`+${hiddenCount} more · scroll`)),
		)
}
