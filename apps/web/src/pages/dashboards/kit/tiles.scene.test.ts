// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The tile's states as a reader meets them: the list cap's narrowing, PromQL hints, a chart whose code
// failed to load, and rates read per second.
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { MeasureChartContainer, MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { Array as Arr, Effect, Option, Record as Rec, Schema, type Scope } from "effect"
import { describe, it } from "vitest"
import type { WidgetDataState } from "../model/kit/data-state"
import { type TileContext, type TileWidget, widgetTile } from "./tiles"

type Fixture = Readonly<{ state: WidgetDataState; widget: TileWidget }>
const Message = UiSchema.TaggedEnum({
	GotChart: { message: Chart.Message },
	Clicked: { what: Schema.String },
	Ignored: {},
})
type Msg = typeof Message.Type

/** One tile over `fixture`, counting the narrow and reload clicks it sends. */
const tileOver = (fixture: Fixture) =>
	Html.component({
		name: "TileScene",
		props: Schema.Struct({ canNarrow: Schema.Boolean, runtime: ChartRuntime }),
		model: Schema.Struct({ chart: Chart.Model, clicks: Schema.Array(Schema.String) }),
		message: Message,
	}).make({
		init: ($) => $.set({ chart: Chart.init(), clicks: [] }),
		update: {
			GotChart: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
			Clicked: ($, { what }) => $.evolve({ clicks: [...$.model.clicks, what] }),
			Ignored: ($) => $.model,
		},
		view: (h, model) => {
			const ctx: TileContext<Msg> = {
				h,
				state: fixture.state,
				isEdit: false,
				menu: null,
				isMenuOpen: false,
				hasGrip: false,
				configure: null,
				chart: model.chart,
				themeColors: {},
				chartRuntime: h.props.runtime,
				nowMs: Date.parse("2026-10-01T12:30:00Z"),
				timeZone: "UTC",
				tableSort: { key: null, dir: "desc" },
				onChart: (message) => Message.GotChart({ message }),
				onSort: () => Message.Ignored(),
				narrowRange: h.props.canNarrow ? Message.Clicked({ what: "narrow" }) : null,
				reloadPage: Message.Clicked({ what: "reload" }),
			}
			return h.div.children(
				widgetTile(h, ctx, fixture.widget),
				h.span.children(`clicks ${Arr.join(model.clicks, ",")}`),
			)
		},
	})

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const scene = (fixture: Fixture, options: { canNarrow?: boolean; runtime?: ChartRuntime } = {}) =>
	HtmlScene.make(tileOver(fixture), {
		canNarrow: options.canNarrow ?? false,
		runtime: options.runtime ?? { _tag: "Ready" },
	})

const LINE: TileWidget = {
	id: "throughput",
	visualization: "chart",
	dataSource: { kind: "route", endpoint: "service_overview" },
	display: { title: "Throughput", chartId: "query-builder-line" },
}
const LIST: TileWidget = { ...LINE, id: "logs", visualization: "list", display: { title: "Recent logs" } }
const RANGE: WidgetDataState = {
	_tag: "Error",
	title: "Range too wide for this list",
	message: null,
	kind: "range",
}
const HINT = 'no metric named "http_request_total" in the query window; did you mean "http_requests_total"?'
const ADVICE = "Widen the time range or check the query's filters."
const rows = (values: ReadonlyArray<Readonly<Record<string, unknown>>>): WidgetDataState => ({
	_tag: "Ready",
	data: { _tag: "Rows", rows: values },
})
const FAILED: ChartRuntime = { _tag: "Failed", reason: "chunk 404" }

describe("a list tile blocked by the list cap", () => {
	it("offers to narrow when the surface can, and the click reaches it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ state: RANGE, widget: LIST }, { canNarrow: true })
				s.click(HtmlLocator.role("button", { name: "Show last 7 days" }))
				s.expect(Locator.text("clicks narrow")).toExist()
			}),
		))

	it("shows no CTA where the surface cannot narrow (a share)", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ state: RANGE, widget: LIST })
				s.expect(HtmlLocator.role("button", { name: "Show last 7 days" })).toBeAbsent()
			}),
		))
})

describe("a PromQL tile with warnings", () => {
	it("shows the hint in place of the generic advice when nothing matched", () =>
		expectSteps(
			Effect.gen(function* () {
				const state: WidgetDataState = {
					_tag: "Error",
					title: null,
					message: "No data in this window",
					kind: "empty",
					warnings: [HINT],
				}
				const s = yield* scene({ state, widget: LINE })
				s.expect(Locator.text(HINT)).toExist().expect(Locator.text(ADVICE)).toBeAbsent()
			}),
		))

	it("keeps the generic advice for an empty answer without hints", () =>
		expectSteps(
			Effect.gen(function* () {
				const state: WidgetDataState = {
					_tag: "Error",
					title: null,
					message: "No data in this window",
					kind: "empty",
				}
				const s = yield* scene({ state, widget: LINE })
				s.expect(Locator.text(ADVICE)).toExist()
			}),
		))

	it("names the warning in the header beside data", () =>
		expectSteps(
			Effect.gen(function* () {
				const state: WidgetDataState = {
					_tag: "Ready",
					data: { _tag: "Rows", rows: [] },
					warnings: [HINT],
				}
				const s = yield* scene({ state, widget: LINE })
				s.expect(HtmlLocator.role("img", { name: HINT })).toExist()
			}),
		))
})

describe("a chart tile whose chart code failed to load", () => {
	it("says so and offers a page reload instead of a skeleton that never resolves", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(
					{ state: rows([{ bucket: "2026-10-01 12:00:00", value: 3 }]), widget: LINE },
					{ runtime: FAILED },
				)
				s.expect(Locator.text("Charts couldn't load")).toExist()
				s.click(HtmlLocator.role("button", { name: "Reload page" }))
				s.expect(Locator.text("clicks reload")).toExist()
			}),
		))

	it("says so while the tile's data is still loading", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ state: { _tag: "Loading" }, widget: LINE }, { runtime: FAILED })
				s.expect(Locator.text("Charts couldn't load"))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Reload page" }))
					.toExist()
			}),
		))

	it("says so even when the query returned no rows", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ state: rows([]), widget: LINE }, { runtime: FAILED })
				s.expect(Locator.text("Charts couldn't load"))
					.toExist()
					.expect(Locator.text("No data in this window"))
					.toBeAbsent()
			}),
		))

	it("still loading shows no error", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ state: rows([]), widget: LINE }, { runtime: { _tag: "Loading" } })
				s.expect(Locator.text("Charts couldn't load")).toBeAbsent()
			}),
		))
})

type Scene = Effect.Success<ReturnType<typeof scene>>

/** The chart's mounts stay running: the legend's per-second figure is drawn without them. */
const expectChartMounts = (s: Scene, chartId: string) =>
	s
		.expectMount(MeasureChartContainer({}))
		.expectMount(MountChart({ chartId, ariaLabel: "Time series", renderer: "canvas", reportPlot: false }))
		.expectMount(MirrorTooltipBody({}))

describe("chart tile header", () => {
	const header = Locator.attr("data-slot", "card-header")
	const readout = Locator.inside(header, Locator.attr("data-slot", "badge"))
	const stack: TileWidget = {
		...LINE,
		display: { title: "Throughput", chartId: "query-builder-bar", stacked: true },
	}
	const state = rows([
		{ bucket: "2026-10-01 12:27:00", api: 2, web: 3 },
		{ bucket: "2026-10-01 12:28:00", api: 10, web: 7 },
		{ bucket: "2026-10-01 12:29:00", api: 1, web: 2, partial: true },
	])

	it("keeps the latest closed total while a header chip previews, pins and clears a series", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ state, widget: stack })
				const api = Locator.inside(header, HtmlLocator.role("button", { name: "api" }))
				const web = Locator.inside(header, HtmlLocator.role("button", { name: "web" }))
				const plot = Locator.attr("data-chart-plot-box")
				expectChartMounts(s, stack.id)
					.expect(readout)
					.toHaveText("17")
					.fire(web, "pointerenter")
					.expect(plot)
					.toHaveAttribute("data-chart-spec", /"focusedKey":"s2"/)
					.expect(web)
					.toHaveAttribute("aria-pressed", "false")
					.click(web)
					.fire(web, "pointerleave")
					.expect(web)
					.toHaveAttribute("aria-pressed", "true")
					.expect(api)
					.toHaveAttribute("class", /opacity-40/)
					.expect(plot)
					.toHaveAttribute("data-chart-spec", /"focusedKey":"s2"/)
					.expect(readout)
					.toHaveText("17")
					.click(web)
					.expect(web)
					.toHaveAttribute("aria-pressed", "false")
					.expect(plot)
					.toHaveAttribute("data-chart-spec", /^(?!.*"focusedKey")/)
			}),
		))

	it("keeps a pin accessible when refreshed data moves it past the first five chips", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({
					state: rows([{ bucket: "2026-10-01 12:28:00", a: 1, b: 2, c: 3, d: 4, e: 5, web: 6 }]),
					widget: LINE,
				})
				const chart = Chart.update(Chart.init(), Chart.Message.ClickedLegendItem({ key: "web" }))
				s.given({ chart, clicks: [] })
				const web = Locator.inside(header, HtmlLocator.role("button", { name: "web" }))
				expectChartMounts(s, LINE.id)
					.expect(web)
					.toHaveAttribute("aria-pressed", "true")
					.expect(Locator.inside(header, Locator.text("+1")))
					.toExist()
					.fire(web, "pointerenter")
					.click(web)
					.expect(web)
					.toHaveAttribute("aria-pressed", "false")
					.fire(web, "pointerleave")
					.expect(web)
					.toBeAbsent()
					.expect(Locator.inside(header, HtmlLocator.role("button", { name: "e" })))
					.toHaveAttribute("class", /^(?!.*opacity-40)/)
					.expect(Locator.attr("data-chart-plot-box"))
					.toHaveAttribute("data-chart-spec", /^(?!.*"focusedKey")/)
			}),
		))

	it("drops previews of chips displaced by an overflow pin without waiting for blur", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({
					state: rows([{ bucket: "2026-10-01 12:28:00", a: 1, b: 2, c: 3, d: 4, e: 5, web: 6 }]),
					widget: LINE,
				})
				const chart = {
					...Chart.init(),
					highlightedKey: Option.some("web"),
					focusedLegend: Option.some("e"),
					activeGroup: Option.some("removed"),
				}
				s.given({ chart, clicks: [] })
				expectChartMounts(s, LINE.id)
					.expect(HtmlLocator.role("button", { name: "e" }))
					.toBeAbsent()
					.expect(HtmlLocator.role("button", { name: "web" }))
					.toHaveAttribute("aria-pressed", "true")
					.expect(Locator.attr("data-chart-plot-box"))
					.toHaveAttribute("data-chart-spec", /"focusedKey":"s6"/)
			}),
		))

	it("recomputes the total when the plot legend hides and restores a series", () =>
		expectSteps(
			Effect.gen(function* () {
				const widget: TileWidget = {
					...stack,
					display: { ...stack.display, chartPresentation: { legend: "right" } },
				}
				const s = yield* scene({ state, widget })
				const web = HtmlLocator.role("button", { name: "web" })
				expectChartMounts(s, widget.id)
					.expect(readout)
					.toHaveText("17")
					.click(web)
					.expect(readout)
					.toHaveText("10")
					.click(web)
					.expect(readout)
					.toHaveText("17")
			}),
		))

	it("includes all series grouped under Other in the readout", () =>
		expectSteps(
			Effect.gen(function* () {
				const values = Rec.fromEntries(Arr.makeBy(61, (index) => [`service-${index}`, 1] as const))
				const s = yield* scene({
					state: rows([
						{ bucket: "2026-10-01 12:27:00", ...values },
						{ bucket: "2026-10-01 12:28:00", ...values },
					]),
					widget: stack,
				})
				expectChartMounts(s, stack.id).expect(readout).toHaveText("61")
			}),
		))

	it("omits a lone reading whose bucket duration is unknown", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({
					state: rows([{ bucket: "2026-10-01 12:30:00", api: 18 }]),
					widget: LINE,
				})
				expectChartMounts(s, LINE.id).expect(readout).toBeAbsent()
			}),
		))

	it("does not sum independent lines", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ state, widget: LINE })
				expectChartMounts(s, LINE.id).expect(readout).toBeAbsent()
			}),
		))

	it("omits the readout until at least one bucket has closed", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({
					state: rows([{ bucket: "2026-10-01 12:30:00", api: 18, partial: true }]),
					widget: LINE,
				})
				expectChartMounts(s, LINE.id).expect(readout).toBeAbsent()
			}),
		))
})

// One-minute buckets: PromQL answers 1.27/s, the query builder 76.2 requests per bucket (1.27/s).
const RATE_DISPLAY = {
	title: "Requests",
	chartId: "query-builder-line",
	unit: "requests_per_sec",
	chartPresentation: { legend: "visible", seriesStats: true },
} as const
const rateRows = (value: number) =>
	rows([
		{ bucket: "2026-10-01 12:00:00", api: value },
		{ bucket: "2026-10-01 12:01:00", api: value },
		{ bucket: "2026-10-01 12:02:00", api: value },
	])

describe("a Requests/sec chart tile", () => {
	it("shows a PromQL rate as it came, not divided by the bucket again", () =>
		expectSteps(
			Effect.gen(function* () {
				const widget: TileWidget = {
					id: "promql",
					visualization: "chart",
					dataSource: {
						kind: "promql",
						query: "sum by (job) (rate(http_server_request_duration_seconds_count[5m]))",
					},
					display: RATE_DISPLAY,
				}
				const s = yield* scene({ state: rateRows(1.27), widget })
				expectChartMounts(s, "promql")
				s.expect(Locator.text("1.27/s")).toExist()
			}),
		))

	it("shows a query-builder rate per second", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({
					state: rateRows(76.2),
					widget: { ...LINE, id: "query", display: RATE_DISPLAY },
				})
				expectChartMounts(s, "query")
				s.expect(Locator.text("1.27/s")).toExist()
			}),
		))
})

describe("tile header description hint", () => {
	it("surfaces widget display description behind an InfoHint", () =>
		expectSteps(
			Effect.gen(function* () {
				const described: TileWidget = {
					...LINE,
					id: "described-stat",
					visualization: "stat",
					display: {
						title: "Error budget",
						description: "Remaining 30-day SLO burn budget.",
					},
				}
				const s = yield* scene({
					state: { _tag: "Ready", data: { _tag: "Value", value: 99.4 } },
					widget: described,
				})
				s.expect(HtmlLocator.role("img", { name: "Remaining 30-day SLO burn budget." })).toExist()
			}),
		))
})

describe("list and table tile rendering", () => {
	it("truncates non-link list cell bodies with TruncatedText instead of spilling", () =>
		expectSteps(
			Effect.gen(function* () {
				const body = "POST /api/v2/checkout failed after upstream timeout while charging card"
				const s = yield* scene({
					state: rows([{ body }]),
					widget: {
						...LIST,
						display: {
							title: "Recent logs",
							columns: [{ field: "body", header: "Message" }],
						},
					},
				})
				s.expect(Locator.text(body)).toHaveAttribute("title", body)
				s.expect(Locator.text(body)).toHaveAttribute("class", /\btruncate\b/)
			}),
		))

	it("right-aligns numeric table columns with tabular-nums", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({
					state: rows([{ serviceName: "checkout", requests: 420 }]),
					widget: {
						...LINE,
						id: "svc-table",
						visualization: "table",
						display: {
							title: "Services",
							columns: [
								{ field: "serviceName", header: "Service" },
								{ field: "requests", header: "Requests", unit: "number" },
							],
						},
					},
				})
				const numericCell = Locator.text("420")
				s.expect(numericCell).toHaveAttribute("class", /\btabular-nums\b/)
				s.expect(numericCell).toHaveAttribute("style", /text-align:\s*right/)
			}),
		))
})
