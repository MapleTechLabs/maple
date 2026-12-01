// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlCommand } from "@effect/ui/html"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { MetricsSearch } from "../../../route/search"
import { Navigate } from "../../app-requests"
import {
	CompleteMetricsReloadSpin,
	DebounceMetricsSearch,
	MetricsBrowseMessage,
	RefreshMetrics,
} from "./browse-messages"
import { ListMetricsArgs, SparklinesArgs, SummaryArgs } from "../../queries/metrics"
import { CATALOG, metricRow } from "./fixture-data"
import { METRICS_NOW, METRICS_WINDOW, metricsBrowseFixtureProps } from "./fixtures"
import { MetricsBrowsePageNoDeps } from "./MetricsBrowsePage"

type Search = typeof MetricsSearch.Type
type Steps = Story.Steps<typeof MetricsBrowsePageNoDeps>

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const LATER = { startTime: "2026-09-30 12:05:00", endTime: "2026-10-01 12:05:00" }

/** The explorer entered on `search`, its window resolved. */
const explorer = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* Story.make(MetricsBrowsePageNoDeps, metricsBrowseFixtureProps("org_story", search))
		s.loaded("window", { window: METRICS_WINDOW, nowMs: METRICS_NOW })
		// The steps drive what the user does; these reads stay out unless a test answers them.
		s.keepPending("presence")
			.keepPending("chartRuntime")
			.keepPending("themeColors")
			.keepPending("summary")
		s.keepPending(search.view === "table" ? "table" : "catalog")
		return s
	})

/** A query's current args, read as `schema`; `undefined` while it is disabled. */
const argsOf = <A>(s: Steps, name: string, schema: Schema.Decoder<A>): A | undefined =>
	Schema.decodeUnknownSync(Schema.UndefinedOr(schema))(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const WindowArgs = Schema.Struct({
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	preset: Schema.String,
	timeZone: Schema.String,
	refreshVersion: Schema.Number,
})
const Sparklines = Schema.Array(SparklinesArgs)

/** The pending navigation, resolved: its URL and whether it replaces the entry. */
const navigated = (s: Steps) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args && "isReplace" in args
		? { url: decodeURIComponent(String(args.url)), isReplace: args.isReplace === true }
		: null
}

describe("metrics explorer reads", () => {
	it("the grid asks for the type counts and a 500-row catalog, never the table", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({})
					assert.deepStrictEqual(argsOf(s, "summary", SummaryArgs), {
						orgId: "org_story",
						...METRICS_WINDOW,
					})
					assert.deepStrictEqual(argsOf(s, "catalog", ListMetricsArgs), {
						orgId: "org_story",
						search: undefined,
						metricType: undefined,
						limit: 500,
						...METRICS_WINDOW,
					})
					assert.isUndefined(argsOf(s, "table", ListMetricsArgs))
				}),
			),
		).resolves.toBeUndefined())

	it("the table view lists one row past its page, and never the grid catalog", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({ view: "table", q: "cpu", type: "sum" })
					assert.isUndefined(argsOf(s, "catalog", ListMetricsArgs))
					assert.deepStrictEqual(argsOf(s, "table", ListMetricsArgs), {
						orgId: "org_story",
						search: "cpu",
						metricType: "sum",
						limit: 101,
						...METRICS_WINDOW,
					})
					s.send(MetricsBrowseMessage.ClickedLoadMoreTable()).keepPending("table")
					assert.propertyVal(argsOf(s, "table", ListMetricsArgs), "limit", 201)
				}),
			),
		).resolves.toBeUndefined())

	it("reads one sparkline query per metric type on the page, and Load more adds the next page's", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({})
					s.loaded("catalog", CATALOG).keepPending("sparklines")
					const types = () =>
						Arr.map(argsOf(s, "sparklines", Sparklines) ?? [], (args) => args.metricType)
					assert.deepStrictEqual(types(), ["sum", "gauge", "histogram", "exponential_histogram"])
					const many = Arr.map(Arr.range(1, 30), (index) =>
						metricRow(`app.metric.${index}`, "gauge"),
					)
					s.loaded("catalog", many).keepPending("sparklines")
					assert.lengthOf(types(), 1)
					s.send(MetricsBrowseMessage.ClickedLoadMorePages()).keepPending("sparklines")
					assert.deepStrictEqual(types(), ["gauge", "gauge"])
				}),
			),
		).resolves.toBeUndefined())

	it("a filter change reads under the kept window; a new range or a Reload reads the window again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({})
					const window = argsOf(s, "window", WindowArgs)
					s.props((props) => ({ ...props, search: { type: "sum" } })).keepPending("catalog")
					assert.deepStrictEqual(argsOf(s, "window", WindowArgs), window)
					s.props((props) => ({ ...props, search: { type: "sum", timePreset: "1h" } })).keepPending(
						"window",
					)
					assert.propertyVal(argsOf(s, "window", WindowArgs), "preset", "1h")
					s.send(MetricsBrowseMessage.ClickedReload()).expectExact(
						RefreshMetrics,
						CompleteMetricsReloadSpin,
					)
					assert.propertyVal(argsOf(s, "window", WindowArgs), "refreshVersion", 1)
					assert.isTrue(s.model.isReloading)
					s.resolve(RefreshMetrics, Component.noop)
					s.resolve(
						CompleteMetricsReloadSpin,
						MetricsBrowseMessage.CompletedReloadSpin({ version: 1 }),
					)
					assert.isFalse(s.model.isReloading)
					s.loaded("window", { window: LATER, nowMs: METRICS_NOW })
						.keepPending("catalog")
						.keepPending("summary")
					assert.propertyVal(argsOf(s, "catalog", ListMetricsArgs), "startTime", LATER.startTime)
				}),
			),
		).resolves.toBeUndefined())
})

describe("metrics explorer navigation", () => {
	it("a card opens the metric with its type under the page's range", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({ timePreset: "1h" })
					s.send(
						MetricsBrowseMessage.ClickedMetricCard({
							metricName: "http.server.request.duration",
							metricType: "histogram",
						}),
					).expectExact(Navigate)
					assert.deepStrictEqual(navigated(s), {
						url: "/metrics/http.server.request.duration?type=histogram&timePreset=1h",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("typing searches after the debounce, and only the last keystroke commits", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({})
					s.send(MetricsBrowseMessage.ChangedSearchInput({ value: "cp" })).keepPending(
						DebounceMetricsSearch,
					)
					s.send(MetricsBrowseMessage.ChangedSearchInput({ value: "cpu " })).keepPending(
						DebounceMetricsSearch,
					)
					s.resolve(
						DebounceMetricsSearch,
						MetricsBrowseMessage.CompletedSearchDebounce({ generation: 1 }),
					)
					s.resolve(
						DebounceMetricsSearch,
						MetricsBrowseMessage.CompletedSearchDebounce({ generation: 2 }),
					).expectExact(Navigate)
					assert.deepStrictEqual(navigated(s), { url: "/metrics?q=cpu", isReplace: true })
					// Its own echo keeps what was typed; an outside change replaces it.
					s.send(MetricsBrowseMessage.ReadRoute({ href: "/metrics?q=cpu", q: "cpu" }))
					assert.strictEqual(s.model.searchInput, "cpu ")
					s.send(MetricsBrowseMessage.ReadRoute({ href: "/metrics?q=mem", q: "mem" }))
					assert.strictEqual(s.model.searchInput, "mem")
				}),
			),
		).resolves.toBeUndefined())

	it("the view toggle writes `view=table`, and grid leaves the URL", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({})
					s.send(MetricsBrowseMessage.ClickedView({ view: "grid" })).expectNone()
					s.send(MetricsBrowseMessage.ClickedView({ view: "table" })).expectExact(Navigate)
					assert.deepStrictEqual(navigated(s), { url: "/metrics?view=table", isReplace: true })
					const table = yield* explorer({ view: "table", q: "cpu" })
					table.send(MetricsBrowseMessage.ClickedView({ view: "grid" })).expectExact(Navigate)
					assert.deepStrictEqual(navigated(table), { url: "/metrics?q=cpu", isReplace: true })
				}),
			),
		).resolves.toBeUndefined())

	it("the type filter and Clear filters write the URL; a picked range pushes", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({ q: "http" })
					s.send(MetricsBrowseMessage.PickedType({ value: "gauge" })).expectExact(Navigate)
					assert.deepStrictEqual(navigated(s), {
						url: "/metrics?q=http&type=gauge",
						isReplace: true,
					})
					s.send(MetricsBrowseMessage.PickedType({ value: "all" })).expectExact(Navigate)
					assert.deepStrictEqual(navigated(s), { url: "/metrics?q=http", isReplace: true })
					s.send(MetricsBrowseMessage.ClickedClearFilters()).expectExact(Navigate)
					assert.deepStrictEqual(navigated(s), { url: "/metrics", isReplace: true })
					s.send(
						MetricsBrowseMessage.PickedTimeRange({
							patch: { startTime: undefined, endTime: undefined, timePreset: "7d" },
						}),
					).expectExact(Navigate)
					assert.deepStrictEqual(navigated(s), {
						url: "/metrics?q=http&timePreset=7d",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())
})

describe("metrics table keys", () => {
	const ROWS = [metricRow("http.server.duration", "histogram"), metricRow("process.cpu.time", "sum")]

	/** The table view with its rows in. */
	const tableLoaded = (search: Search = { view: "table" }) =>
		Effect.gen(function* () {
			const s = yield* explorer(search)
			s.loaded("table", ROWS)
			return s
		})

	const press = (s: Steps, key: string) => s.send(MetricsBrowseMessage.PressedListKey({ key }))

	it("J and K move the focus through the rows, scrolling it into view, and Escape clears it", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* tableLoaded()
					assert.include(s.subscriptions, "metrics-list-keys:true")
					press(s, "j").expectExact(HtmlCommand.ScrollIntoView)
					s.resolve(HtmlCommand.ScrollIntoView, { found: true })
					assert.strictEqual(s.model.focusedIndex, 0)
					press(s, "j").resolve(HtmlCommand.ScrollIntoView, { found: true })
					assert.strictEqual(s.model.focusedIndex, 1)
					press(s, "ArrowUp").resolve(HtmlCommand.ScrollIntoView, { found: true })
					assert.strictEqual(s.model.focusedIndex, 0)
					press(s, "Escape").expectNone()
					assert.isNull(s.model.focusedIndex)
				}),
			),
		).resolves.toBeUndefined())

	it("Enter follows the focused row's link", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* tableLoaded()
					press(s, "j").resolve(HtmlCommand.ScrollIntoView, { found: true })
					press(s, "Enter").expectExact(Navigate)
					assert.deepStrictEqual(navigated(s), {
						url: "/metrics/http.server.duration?type=histogram",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("the grid view has no rows to step over", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* explorer({})
					s.loaded("catalog", ROWS).keepPending("sparklines")
					// The grid listens for no list keys.
					assert.include(s.subscriptions, "metrics-list-keys:false")
					press(s, "j").expectNone()
					assert.isNull(s.model.focusedIndex)
				}),
			),
		).resolves.toBeUndefined())

	it("a new search starts the focus and the pages over", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* tableLoaded()
					press(s, "j").resolve(HtmlCommand.ScrollIntoView, { found: true })
					s.send(MetricsBrowseMessage.ClickedLoadMoreTable()).keepPending("table")
					s.send(MetricsBrowseMessage.ReadRoute({ href: "/metrics?view=table&q=cpu", q: "cpu" }))
					assert.isNull(s.model.focusedIndex)
					assert.strictEqual(s.model.tableLimit, 100)
				}),
			),
		).resolves.toBeUndefined())
})
