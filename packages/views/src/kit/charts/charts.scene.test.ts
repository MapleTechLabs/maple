// @effect-diagnostics experimentalApiUsage:off
import { UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import * as Chart from "../../charts/chart"
import { ChartTooltip } from "../../charts/chart-spec"
import { histogramSampleData, pieSampleData } from "../../charts/series/sample-data"
import { seriesDefinitionsOf } from "../../charts/timeseries"
import { MeasureChartContainer, MirrorTooltipBody, MountChart } from "./ChartMounts"
import { DivergingBarChart } from "./DivergingBarChart"
import { HistogramChart } from "./HistogramChart"
import { PieChart } from "./PieChart"
import { TimeseriesLegend } from "./TimeseriesLegend"

// Legend toggles and tooltips (Effect UI), with a page that keeps the chart Model and folds the
// chart's messages with `update`, as a page does. The chart Mount's reports are `mounted` results.

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) =>
	expect(Effect.runPromise(Effect.scoped(steps))).resolves.toBeUndefined()

const { role } = HtmlLocator

const PageMessage = UiSchema.TaggedEnum({ GotChart: { message: Chart.Message } })
const onMessage = (message: Chart.Message) => PageMessage.GotChart({ message })
type PageMessage = typeof PageMessage.Type
const page = (
	name: string,
	view: (h: Html.H<PageMessage>, model: Chart.Model) => View.Content<PageMessage>,
) =>
	Html.component({ name, model: Chart.Model, message: PageMessage }).make({
		init: () => Chart.init(),
		update: { GotChart: ($, { message }) => Chart.update($.model, message) },
		view,
	})

const plotBox = Locator.attr("data-chart-plot-box")
const holder = Locator.attr("data-chart-tooltip-holder")

/** The pie the lab draws: the stats table beside the plot once the card is measured wide. */
const PiePage = page("PiePage", (h, model) =>
	h.div.children(
		PieChart(h, {
			model,
			onMessage,
			chartId: "pie",
			data: pieSampleData,
			theme: { "--background": "#ffffff" },
			legend: "right",
		}),
	),
)

const pieMount = MountChart({
	chartId: "pie",
	ariaLabel: "Share by category",
	renderer: "canvas",
	reportPlot: false,
})
const legendRow = (name: string) => role("button", { name: new RegExp(`^${name}`) })

describe("pie legend and tooltip", () => {
	it("a measured card puts the stats table beside the plot; hover grows a slice, a click pins it until clicked again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(PiePage, {})
				s.expectMount(MeasureChartContainer())
					.expectMount(pieMount)
					.expectMount(MirrorTooltipBody())
					.mounted(
						MeasureChartContainer,
						Chart.Message.ResizedChartContainer({ width: 670, height: 0 }),
					)
					.expectMount(pieMount)
					.expectMount(MirrorTooltipBody())
					.expect(Locator.attr("data-chart-legend-row"))
					.toExist()
					.expect(legendRow("api-gateway"))
					.toHaveAttribute("aria-pressed", "false")
					.fire(legendRow("api-gateway"), "pointerenter")
					.expect(plotBox)
					.toHaveAttribute("data-chart-spec", /"activeName":"api-gateway","highlighted":null/)
					.click(legendRow("api-gateway"))
					.expect(legendRow("api-gateway"))
					.toHaveAttribute("aria-pressed", "true")
					.fire(Locator.attr("aria-label", "Share by category"), "pointerleave")
					.expect(plotBox)
					.toHaveAttribute("data-chart-spec", /"activeName":null,"highlighted":"api-gateway"/)
					.click(legendRow("api-gateway"))
					.expect(plotBox)
					.toHaveAttribute("data-chart-spec", /"activeName":null,"highlighted":null/)
			}),
		))

	it("the chart's tooltip report draws the slice body in the holder, and its end clears it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(PiePage, {})
				s.expectMount(MeasureChartContainer())
					.expectMount(pieMount)
					.expectMount(MirrorTooltipBody())
					.mounted(
						MountChart,
						Chart.Message.ChangedChartTooltip({
							maybeTooltip: Option.some(
								ChartTooltip.PieSlice({
									name: "api-gateway",
									value: 4820,
									fraction: 0.43,
									color: "#0a7",
									collapsedCount: 2,
								}),
							),
						}),
					)
					.expect(holder)
					.toHaveText("api-gateway(2 categories)4.8K·43%")
					.mounted(MountChart, Chart.Message.ChangedChartTooltip({ maybeTooltip: Option.none() }))
					.expect(holder)
					.toHaveText("")
			}),
		))
})

const HistogramPage = page("HistogramPage", (h, model) =>
	HistogramChart(h, { model, onMessage, chartId: "hist", data: histogramSampleData, theme: {} }),
)

describe("histogram tooltip", () => {
	it("a hovered bin's count, under its name", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(HistogramPage, {})
				s.expectMount(
					MountChart({
						chartId: "hist",
						ariaLabel: "Value distribution",
						renderer: "canvas",
						reportPlot: false,
					}),
				)
					.expectMount(MirrorTooltipBody())
					.mounted(
						MountChart,
						Chart.Message.ChangedChartTooltip({
							maybeTooltip: Option.some(
								ChartTooltip.CategoricalBin({ name: "150-200", value: 1320 }),
							),
						}),
					)
					.expect(holder)
					.toHaveText("150-200Count1.3K")
			}),
		))
})

const data = [
	{ bucket: "2024-01-01T00:00:00Z", api: 10, web: 2 },
	{ bucket: "2024-01-01T01:00:00Z", api: 14, web: 3 },
]
const LegendPage = page("LegendPage", (h, model) =>
	h.div.children(
		TimeseriesLegend(
			h,
			model,
			{
				series: [
					{ key: "s1", label: "api", color: "#0a7" },
					{ key: "s2", label: "web", color: "#a70" },
				],
				data,
				definitions: seriesDefinitionsOf(data).definitions,
				unit: undefined,
				rateBasis: "per_bucket",
				nowMs: Date.UTC(2025, 0, 1),
				legend: "visible",
				seriesStats: false,
			},
			onMessage,
		),
	),
)

const entry = (name: string) => role("button", { name })

describe("timeseries legend toggles", () => {
	it("a click hides a series and a second shows it; the last shown series cannot be hidden", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(LegendPage, {})
				s.expect(entry("web"))
					.toHaveAttribute("class", /^(?!.*opacity-40)/)
					.click(entry("web"))
					.expect(entry("web"))
					.toHaveAttribute("class", /opacity-40/)
					.click(entry("api"))
					.expect(entry("api"))
					.toHaveAttribute("class", /^(?!.*opacity-40)/)
					.click(entry("web"))
					.expect(entry("web"))
					.toHaveAttribute("class", /^(?!.*opacity-40)/)
			}),
		))
})

const DivergingPage = page("DivergingPage", (h, model) =>
	h.div.children(
		DivergingBarChart(h, {
			model,
			onMessage,
			ariaLabel: "Users gained and lost per day",
			columns: [
				{
					key: "2026-12-05",
					label: "Sat, Dec 5",
					axisLabel: "Dec 5",
					up: [2, 1, 3],
					down: [1, 0, 2],
				},
				{
					key: "2026-12-06",
					label: "Sun, Dec 6",
					axisLabel: "Dec 6",
					up: [3, 0, 1],
					down: [0, 1, 0],
				},
			],
			up: [
				{ key: "retained", name: "Retained", color: "var(--heatmap-amber-2)" },
				{ key: "reactivated", name: "Reactivated", color: "var(--heatmap-amber-3)" },
				{ key: "new", name: "New", color: "var(--heatmap-amber-4)" },
			],
			down: [
				{ key: "churned-retained", name: "Retained churned", color: "#444" },
				{ key: "churned-reactivated", name: "Reactivated churned", color: "#666" },
				{ key: "churned-new", name: "New churned", color: "#888" },
			],
		}),
	),
)

describe("diverging bar chart", () => {
	it("hovering a legend series spotlights it, clicking pins it, and hovering a column opens its tooltip", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(DivergingPage, {})
				s.expectMount(MeasureChartContainer())
					// 3 non-zero segments in 2026-12-05 up stack => 3*3 + 2*2 = 13px floor; 1 segment in 2026-12-06 down => 3px.
					.expect(
						Locator.inside(
							Locator.attr("data-column", "2026-12-05"),
							Locator.attr("style", /height: max\(13px,/),
						),
					)
					.toHaveCount(1)
					.expect(
						Locator.inside(
							Locator.attr("data-column", "2026-12-06"),
							Locator.attr("style", /height: max\(3px,/),
						),
					)
					.toHaveCount(1)
					.expect(entry("New"))
					.toHaveAttribute("aria-pressed", "false")
					.click(entry("New"))
					.expect(entry("New"))
					.toHaveAttribute("aria-pressed", "true")
					.expect(entry("Retained"))
					.toHaveAttribute("class", /opacity-40/)
					.click(entry("New"))
					.expect(entry("New"))
					.toHaveAttribute("aria-pressed", "false")
					.fire(Locator.attr("data-column", "2026-12-05"), "pointerenter")
					.expect(Locator.attr("data-slot", "diverging-tooltip"))
					.toHaveText(/Sat, Dec 5/)
					.fire(Locator.attr("data-slot", "diverging-bars"), "pointerleave")
					.expect(Locator.attr("data-slot", "diverging-tooltip"))
					.toHaveCount(0)
			}),
		))
})
