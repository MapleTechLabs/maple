import { Component } from "effect/ui"
import { HtmlCommand } from "effect/ui/html"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { MetricsSearch } from "../../route/search"
import { Navigate } from "../../app-requests"
import { MetricsBrowseMessage } from "./browse-messages"
import { SparklinesArgs } from "../../queries/metrics"
import { CATALOG, metricRow } from "./fixture-data"
import { METRICS_NOW, METRICS_WINDOW, metricsBrowseFixtureProps } from "./fixtures"
import { MetricsBrowsePageNoDeps } from "./MetricsBrowsePage"

type Search = typeof MetricsSearch.Type
type Steps = Story.Steps<typeof MetricsBrowsePageNoDeps>

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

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
})

describe("metrics explorer navigation", () => {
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
})
