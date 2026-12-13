// @effect-diagnostics experimentalApiUsage:off
import { UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import * as Chart from "../../charts/chart"
import { ChartTooltip } from "../../charts/chart-spec"
import type { ExemplarDot } from "../../charts/exemplar-overlay"
import { funnelDropoffSampleData, funnelSampleData, pathsSampleData } from "../../charts/series/sample-data"
import { AreaChart } from "./AreaChart"
import { BarChart } from "./BarChart"
import { MeasureChartContainer, MirrorTooltipBody, MountChart } from "./ChartMounts"
import { ExemplarOverlay } from "./ExemplarOverlay"
import { FunnelChart } from "./FunnelChart"
import { FunnelDropoffChart } from "./FunnelDropoffChart"
import { PathsChart } from "./PathsChart"

// Hover, legend and tooltip behaviour of the query-builder charts (Effect UI), with a page that keeps
// the chart Model and folds the chart's messages with `update`, as a page does.

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) =>
	expect(Effect.runPromise(Effect.scoped(steps))).resolves.toBeUndefined()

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

const { role } = HtmlLocator
const resized = (width: number, height: number) => Chart.Message.ResizedChartContainer({ width, height })
const slot = (name: string) => Locator.attr("data-slot", name)
const titled = (title: string) => Locator.attr("title", title)
const plotBox = Locator.attr("data-chart-plot-box")
const holder = Locator.attr("data-chart-tooltip-holder")
const timeSeriesMount = (chartId: string) =>
	MountChart({ chartId, ariaLabel: "Time series", renderer: "canvas", reportPlot: false })

const NOW = Date.UTC(2025, 0, 1)
const series = [
	{ bucket: "2024-01-01T00:00:00Z", api: 10, web: 2 },
	{ bucket: "2024-01-01T01:00:00Z", api: 14, web: 3 },
]

describe("area and bar chart legends and tooltips", () => {
	const AreaPage = page("AreaPage", (h, model) =>
		AreaChart(h, {
			model,
			onMessage,
			chartId: "area",
			data: series,
			theme: {},
			nowMs: NOW,
			legend: "visible",
		}),
	)
	const BarPage = page("BarPage", (h, model) =>
		BarChart(h, {
			model,
			onMessage,
			chartId: "bar",
			data: series,
			theme: {},
			nowMs: NOW,
			legend: "visible",
		}),
	)

	it.each(["bar", "area"] as const)(
		"%s top legend pins and clears isolation without hiding siblings",
		(kind) =>
			expectSteps(
				Effect.gen(function* () {
					const IsolatePage = page("IsolatePage", (h, model) => {
						const options = {
							model,
							onMessage,
							chartId: kind,
							data: series,
							theme: {},
							nowMs: NOW,
							stacked: true,
							legend: "top",
							legendClickAction: "isolate",
						} as const
						return kind === "bar" ? BarChart(h, options) : AreaChart(h, options)
					})
					const s = yield* HtmlScene.make(IsolatePage, {})
					const api = role("button", { name: "api" })
					const web = role("button", { name: "web" })
					const elements = Locator.elements(s.root)
					expect(elements.indexOf(s.get(api))).toBeLessThan(elements.indexOf(s.get(plotBox)))
					s.expectMount(MeasureChartContainer())
						.expectMount(timeSeriesMount(kind))
						.expectMount(MirrorTooltipBody())
						.expect(api)
						.toHaveAttribute("aria-pressed", "false")
						.fire(api, "pointerenter")
						.click(api)
						.fire(api, "pointerleave")
						.expect(api)
						.toHaveAttribute("aria-pressed", "true")
						.expect(web)
						.toHaveAttributes({ "aria-pressed": "false", class: /opacity-40/ })
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /"focusedKey":"s1"/)
						.fire(web, "pointerenter")
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /"focusedKey":"s2"/)
						.fire(web, "pointerleave")
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /"focusedKey":"s1"/)
						.click(api)
						.expect(api)
						.toHaveAttribute("aria-pressed", "false")
						.expect(web)
						.toHaveAttribute("class", /^(?!.*opacity-40)/)
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /^(?!.*"focusedKey")/)
				}),
			),
	)

	it.each(["isolate", "hide"] as const)(
		"stats legend supports keyboard focus and the %s action",
		(action) =>
			expectSteps(
				Effect.gen(function* () {
					const StatsPage = page("StatsPage", (h, model) =>
						AreaChart(h, {
							model,
							onMessage,
							chartId: "stats",
							data: series,
							theme: {},
							nowMs: NOW,
							legend: "visible",
							seriesStats: true,
							legendClickAction: action,
						}),
					)
					const s = yield* HtmlScene.make(StatsPage, {})
					const web = role("button", { name: "web" })
					s.expectMount(MeasureChartContainer())
						.expectMount(timeSeriesMount("stats"))
						.expectMount(MirrorTooltipBody())
						.fire(web, "focus")
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /"focusedKey":"s2"/)
						.fire(web, "blur")
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /^(?!.*"focusedKey")/)
						.click(web)
					if (action === "isolate") {
						s.expect(web)
							.toHaveAttribute("aria-pressed", "true")
							.expect(plotBox)
							.toHaveAttribute("data-chart-spec", /"focusedKey":"s2"/)
							.expect(plotBox)
							.toHaveAttribute("data-chart-spec", /"hidden":\[\]/)
					} else {
						s.expect(web)
							.toHaveAttribute("aria-pressed", "false")
							.expect(plotBox)
							.toHaveAttribute("data-chart-spec", /"hidden":\["s2"\]/)
					}
				}),
			),
	)

	it.each([false, true])(
		"restores keyboard focus after hover and clears hidden previews (stats %s)",
		(seriesStats) =>
			expectSteps(
				Effect.gen(function* () {
					const LegendPage = page("LegendPage", (h, model) =>
						BarChart(h, {
							model,
							onMessage,
							chartId: "legend",
							data: series,
							theme: {},
							nowMs: NOW,
							legend: "visible",
							seriesStats,
						}),
					)
					const s = yield* HtmlScene.make(LegendPage, {})
					const api = role("button", { name: "api" })
					const web = seriesStats ? role("row", { name: /web/ }) : role("button", { name: "web" })
					s.expectMount(MeasureChartContainer())
						.expectMount(timeSeriesMount("legend"))
						.expectMount(MirrorTooltipBody())
						.fire(api, "focus")
						.fire(web, "pointerenter")
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /"focusedKey":"s2"/)
						.fire(web, "pointerleave")
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /"focusedKey":"s1"/)
						.click(api)
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /"hidden":\["s1"\]/)
						.expect(plotBox)
						.toHaveAttribute("data-chart-spec", /^(?!.*"focusedKey")/)
						.expect(web)
						.toHaveAttribute("class", /^(?!.*opacity-40)/)
				}),
			),
	)

	it("ignores an old pin when refreshed data no longer contains that series", () =>
		expectSteps(
			Effect.gen(function* () {
				const RefreshedPage = page("RefreshedPage", (h, model) =>
					BarChart(h, {
						model,
						onMessage,
						chartId: "refresh",
						theme: {},
						nowMs: NOW,
						data: Option.isSome(model.highlightedKey)
							? [{ bucket: "2024-01-01T00:00:00Z", api: 9, worker: 7 }]
							: series,
						legend: "top",
						legendClickAction: "isolate",
					}),
				)
				const s = yield* HtmlScene.make(RefreshedPage, {})
				s.expectMount(MeasureChartContainer())
					.expectMount(timeSeriesMount("refresh"))
					.expectMount(MirrorTooltipBody())
					.click(role("button", { name: "web" }))
					.expect(role("button", { name: "worker" }))
					.toHaveAttribute("class", /^(?!.*opacity-40)/)
					.expect(plotBox)
					.toHaveAttribute("data-chart-spec", /^(?!.*"focusedKey")/)
			}),
		))

	it("a legend click hides its series from the area plot, a second shows it again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AreaPage, {})
				s.expectMount(MeasureChartContainer())
					.expectMount(timeSeriesMount("area"))
					.expectMount(MirrorTooltipBody())
					.expect(plotBox)
					.toHaveAttribute("data-chart-spec", /"hidden":\[\]/)
					.click(role("button", { name: "web" }))
					.expect(plotBox)
					.toHaveAttribute("data-chart-spec", /"hidden":\["s2"\]/)
					.click(role("button", { name: "web" }))
					.expect(plotBox)
					.toHaveAttribute("data-chart-spec", /"hidden":\[\]/)
			}),
		))

	it("the bar chart's bucket tooltip follows the chart's report and clears with it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(BarPage, {})
				s.expectMount(MeasureChartContainer())
					.expectMount(timeSeriesMount("bar"))
					.expectMount(MirrorTooltipBody())
					.mounted(
						MountChart,
						Chart.Message.ChangedChartTooltip({
							maybeTooltip: Option.some(
								ChartTooltip.Bucket({
									heading: "01:00",
									rows: [{ label: "api", color: "#0a7", dashed: false, value: "14" }],
								}),
							),
						}),
					)
					.expect(holder)
					.toHaveText("01:00api14")
					.mounted(MountChart, Chart.Message.ChangedChartTooltip({ maybeTooltip: Option.none() }))
					.expect(holder)
					.toHaveText("")
					.click(role("button", { name: "api" }))
					.expect(plotBox)
					.toHaveAttribute("data-chart-spec", /"hidden":\["s1"\]/)
			}),
		))
})

describe("funnel hover", () => {
	const grouped = [
		{ name: "Visited", value: 100, group: "web" },
		{ name: "Visited", value: 60, group: "ios" },
		{ name: "Signed up", value: 50, group: "web" },
		{ name: "Signed up", value: 20, group: "ios" },
	]
	const FunnelPage = page("FunnelPage", (h, model) =>
		FunnelChart(h, { model, onMessage, data: funnelSampleData }),
	)
	const GroupedPage = page("GroupedFunnelPage", (h, model) =>
		FunnelChart(h, { model, onMessage, data: grouped }),
	)

	it("a hovered stage keeps full strength and fades the others; leaving the chart restores them", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(FunnelPage, {})
				s.expectMount(MeasureChartContainer())
					.mounted(MeasureChartContainer, resized(400, 300))
					.fire(titled("Signed up"), "pointerenter")
					.expect(Locator.attr("style", /opacity: 0\.55/))
					.toHaveCount(3)
					.fire(titled("Signed up"), "pointerleave")
					.expect(Locator.attr("style", /opacity: 0\.55/))
					.toHaveCount(0)
			}),
		))

	it("a cut funnel says how many stages it left out", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(FunnelPage, {})
				s.expectMount(MeasureChartContainer())
					.mounted(MeasureChartContainer, resized(400, 80))
					.expect(Locator.text("+2 more"))
					.toExist()
			}),
		))

	it("a hovered legend group dims the others and shows its own numbers on each stage", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(GroupedPage, {})
				s.expectMount(MeasureChartContainer())
					.fire(role("button", { name: "ios" }), "pointerenter")
					.expect(role("button", { name: "web" }))
					.toHaveAttribute("class", /opacity-50/)
					.expect(Locator.text("60"))
					.toExist()
					.fire(role("button", { name: "ios" }), "pointerleave")
					.expect(role("button", { name: "web" }))
					.toHaveAttribute("class", /^(?!.*opacity-50)/)
			}),
		))
})

describe("funnel drop-off hover", () => {
	const DropoffPage = page("DropoffPage", (h, model) =>
		FunnelDropoffChart(h, { model, onMessage, data: funnelDropoffSampleData }),
	)

	it("a hovered step shows what converted, what dropped and where the leavers went, until the pointer leaves", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(DropoffPage, {})
				s.expectMount(MeasureChartContainer())
					.mounted(MeasureChartContainer, resized(900, 300))
					.expect(slot("funnel-dropoff-tooltip"))
					.toBeAbsent()
					.fire(titled("Activated"), "pointerenter")
					.expect(slot("funnel-dropoff-tooltip"))
					.toHaveText(/Signed up.*Activated.*converted.*dropped.*Dropped here went to/)
					.fire(slot("funnel-dropoff"), "pointerleave")
					.expect(slot("funnel-dropoff-tooltip"))
					.toBeAbsent()
			}),
		))

	it("the first step has no card: nothing came before it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(DropoffPage, {})
				s.expectMount(MeasureChartContainer())
					.mounted(MeasureChartContainer, resized(900, 300))
					.fire(titled("Visited"), "pointerenter")
					.expect(slot("funnel-dropoff-tooltip"))
					.toBeAbsent()
			}),
		))

	it("keeps the lost-value cap aligned to the previous step when the bar hits its minimum height", () =>
		expectSteps(
			Effect.gen(function* () {
				const ClampedDropoffPage = page("ClampedDropoffPage", (h, model) =>
					FunnelDropoffChart(h, {
						model,
						onMessage,
						data: [
							{ name: "Visited", value: 10_000 },
							{ name: "Signed up", value: 500 },
							{ name: "Purchased", value: 50 },
						],
					}),
				)
				const s = yield* HtmlScene.make(ClampedDropoffPage, {})
				s.expectMount(MeasureChartContainer())
					.mounted(MeasureChartContainer, resized(900, 300))
					.expect(
						Locator.attr(
							"style",
							/bottom:\s*calc\(1\.5% \+ 2px\);.*height:\s*max\(0px, calc\(3\.5% - 2px\)\)/,
						),
					)
					.toHaveCount(1)
			}),
		))
})

describe("paths hover", () => {
	const PathsPage = page("PathsPage", (h, model) =>
		PathsChart(h, { model, onMessage, data: pathsSampleData }),
	)

	it("draws once measured; a hovered node shows its card, the anchor without where it came from", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(PathsPage, {})
				s.expectMount(MeasureChartContainer())
					.expect(slot("paths-node"))
					.toHaveCount(0)
					.mounted(MeasureChartContainer, resized(900, 360))
					.fire(Locator.text("Plan started"), "pointerenter")
					.expect(slot("paths-tooltip"))
					.toHaveText(/Plan started.*reached.*Came from/)
					.fire(Locator.text("Signed up"), "pointerenter")
					.expect(slot("paths-tooltip"))
					.toHaveText(/started here/)
					.expect(Locator.text("Came from"))
					.toBeAbsent()
					.fire(slot("paths-chart"), "pointerleave")
					.expect(slot("paths-tooltip"))
					.toBeAbsent()
			}),
		))
})

describe("exemplar overlay", () => {
	const plot = {
		x: 0,
		y: 0,
		width: 600,
		height: 200,
		domainStartMs: 0,
		domainEndMs: 60_000,
		rangeStart: 0,
		rangeEnd: 600,
		valueStart: 0,
		valueEnd: 2,
		valueRangeStart: 200,
		valueRangeEnd: 0,
	}
	const dots: ReadonlyArray<ExemplarDot> = [
		{ key: "trace-a", atMs: 10_000, value: 1.5, baseline: 1, title: "1.5s", rows: [] },
		{ key: "trace-b", atMs: 20_000, value: 1.05, baseline: 1, title: "1.05s", rows: [] },
	]
	const OverlayMessage = UiSchema.TaggedEnum({ Selected: { key: Schema.String } })
	const OverlayPage = Html.component({
		name: "OverlayPage",
		model: Schema.String,
		message: OverlayMessage,
	}).make({
		init: () => "",
		update: { Selected: (_, { key }) => key },
		view: (h, selected) =>
			h.div.children(
				h.output.children(selected),
				ExemplarOverlay(h, { plot, dots, onSelect: (key) => OverlayMessage.Selected({ key }) }),
			),
	})

	it("a dot clear of the line shows at rest, one on it waits; a click opens the dot's trace", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(OverlayPage, {})
				s.expect(Locator.attr("aria-label", "Open the trace behind 1.05s"))
					.toHaveAttribute("class", /pointer-coarse:pointer-events-none/)
					.expect(Locator.attr("aria-label", "Open the trace behind 1.5s"))
					.toHaveAttribute("class", /^(?!.*pointer-coarse:pointer-events-none)/)
					.click(Locator.attr("aria-label", "Open the trace behind 1.05s"))
					.expect(Locator.tag("output"))
					.toHaveText("trace-b")
			}),
		))
})
