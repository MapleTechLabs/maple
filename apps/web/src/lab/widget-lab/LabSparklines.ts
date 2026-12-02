// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type * as Chart from "@maple/views/charts/chart"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { validateCssColor } from "@maple/ui/lib/sanitizers"
import { Array as Arr } from "effect"
import { sparklineValues } from "../../native/pages/dashboards/kit/tiles-stat"
import { SPARKLINE_SAMPLES } from "./catalog"

/** A stat sparkline alone in a card, per sample. */
export const SparklineSection = <M>(
	h: Html.H<M>,
	options: Readonly<{
		themeColors: ThemeColors
		cell: (label: string, height: number, child: View.Content<M>) => View.Content<M>
		onChart: (message: Chart.Message) => M
	}>,
) =>
	h.section
		.class("flex flex-col gap-3 scroll-mt-20")
		.attr("id", "sparkline")
		.children(
			h.div
				.class("flex flex-col gap-0.5")
				.children(
					h.h2.class("text-lg font-semibold").children("Sparkline"),
					h.p
						.class("text-xs text-muted-foreground")
						.children(
							"The stat-widget trend line, rendered standalone across timeseries shapes. Polish: stroke, gradient, threshold color.",
						),
				),
			h.div
				.class("grid gap-4")
				.attr("style", "grid-template-columns: repeat(auto-fill,minmax(320px,1fr))")
				.children(
					Arr.map(SPARKLINE_SAMPLES, (sample) => {
						const values = sparklineValues(sample.state)
						return options.cell(
							sample.label,
							320,
							h.div
								.class("flex h-full flex-col justify-end rounded-lg border bg-card p-3")
								.children(
									values.length < 2
										? []
										: [
												h.div.class("h-12 w-full").children(
													Sparkline(h, {
														chartId: sample.id,
														values,
														color: resolveColor(
															options.themeColors,
															validateCssColor(
																sample.color ?? "var(--chart-1)",
															) ?? "var(--chart-1)",
														),
														className: "h-full w-full",
														revision: values.length,
														curve: "monotone",
														fillOpacity: [0.35, 0],
														onMessage: options.onChart,
													}),
												),
											],
								),
						)
					}),
				),
		)
