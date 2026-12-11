// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A metric's page logic: what it reads for the URL and the catalog, and what each step asks for,
// as the Foldkit `detail.scene`, `exemplars.scene` and `add-to-dashboard.scene` tests drove it.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { behindToastContent } from "../dashboards/model/kit/store"
import type { MetricSearch } from "../../route/search"
import { Navigate } from "../../app-requests"
import { AttributeKeysArgs, DraftArgs, ExemplarArgs, TimeseriesArgs } from "../../queries/metric-detail"
import { ListMetricsArgs } from "../../queries/metrics"
import { RefreshMetrics } from "./browse-messages"
import { appendWhereFilter } from "./detail-derive"
import {
	AddMetricWidget,
	CompleteMetricReloadSpin,
	CreateMetricDashboard,
	DebounceMetricWhere,
	MetricDetailMessage,
} from "./detail-messages"
import { metricDetailFixtureProps } from "./detail-fixtures"
import { DETAIL_NAME, DISTRIBUTION, detailRow, HISTOGRAM_ROWS } from "./fixture-data"
import { METRICS_NOW, METRICS_WINDOW } from "./fixtures"
import { MetricDetailPageNoDeps } from "./MetricDetailPage"

type Search = typeof MetricSearch.Type
type Steps = Story.Steps<typeof MetricDetailPageNoDeps>

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The content reads a line chart waits on. */
const LINE = ["attributeKeys", "resourceKeys", "scopes", "timeseries", "breakdown", "exemplars"] as const
type Read = (typeof LINE)[number] | "distribution" | "cellExemplars"

/** The page on `search`, its window resolved; the catalog answered with `rows` unless `null`. */
const page = (
	search: Search,
	rows: ReadonlyArray<ReturnType<typeof detailRow>> | null = HISTOGRAM_ROWS,
	waiting: ReadonlyArray<Read> = LINE,
) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			MetricDetailPageNoDeps,
			metricDetailFixtureProps("org_story", DETAIL_NAME, search),
		)
		s.loaded("window", { window: METRICS_WINDOW, nowMs: METRICS_NOW })
		s.keepPending("dashboards").keepPending("chartRuntime").keepPending("themeColors")
		if (rows === null) s.keepPending("catalog")
		else settle(s.loaded("catalog", rows), waiting)
		return s
	})

/** The named reads left out, those that are asked for now. */
const settle = (s: Steps, names: ReadonlyArray<Read>) =>
	Arr.forEach(names, (name) => {
		if (Arr.some(s.queryInfo, (info) => info.name === name && info.args !== undefined))
			s.keepPending(name)
	})

/** A query's current args, read as `schema`; `undefined` while it is disabled. */
const argsOf = <A>(s: Steps, name: string, schema: Schema.Decoder<A>): A | undefined =>
	Schema.decodeUnknownSync(Schema.UndefinedOr(schema))(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const WindowArgs = Schema.Struct({ preset: Schema.String, refreshVersion: Schema.Number })

/** The pending navigation, resolved: its URL decoded and whether it replaces the entry. */
const navigated = (s: Steps) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	return args
}

const SLOW_CELL = "2026-10-01T11:00:00.000Z\u00001|inf"
const pick = (key: string | null) =>
	MetricDetailMessage.GotDistributionChartMessage({
		message: Chart.Message.SelectedChartPoint({ maybeKey: Option.fromNullishOr(key) }),
	})

describe("metric page reads", () => {
	it("entry asks for the catalog; the catalog unlocks the keys, the chart, the breakdown and the exemplars", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({}, null)
					assert.deepStrictEqual(argsOf(s, "catalog", ListMetricsArgs), {
						orgId: "org_story",
						search: DETAIL_NAME,
						metricType: undefined,
						limit: 1000,
						...METRICS_WINDOW,
					})
					assert.isUndefined(argsOf(s, "timeseries", DraftArgs))
					settle(s.loaded("catalog", HISTOGRAM_ROWS), LINE)
					assert.deepStrictEqual(argsOf(s, "attributeKeys", AttributeKeysArgs), {
						orgId: "org_story",
						...METRICS_WINDOW,
						metricName: DETAIL_NAME,
						metricType: "histogram",
					})
					// The resource keys and the scopes are the metric's over the window, like its keys.
					const keys = argsOf(s, "attributeKeys", AttributeKeysArgs)
					assert.deepStrictEqual(argsOf(s, "resourceKeys", AttributeKeysArgs), keys)
					assert.deepStrictEqual(argsOf(s, "scopes", AttributeKeysArgs), keys)
					assert.isDefined(argsOf(s, "timeseries", DraftArgs))
					assert.isDefined(argsOf(s, "breakdown", DraftArgs))
					assert.isDefined(argsOf(s, "exemplars", ExemplarArgs))
				}),
			),
		).resolves.toBeUndefined())

	it("counters default to rate and everything else to avg", () =>
		expect(
			story(
				Effect.gen(function* () {
					const sum = yield* page({}, [detailRow("sum", { isMonotonic: true })])
					assert.strictEqual(argsOf(sum, "timeseries", DraftArgs)?.query.aggregation, "rate")
					const histogram = yield* page({})
					assert.strictEqual(argsOf(histogram, "timeseries", DraftArgs)?.query.aggregation, "avg")
				}),
			),
		).resolves.toBeUndefined())

	it("a where change in the URL re-asks the chart and breakdown under the same catalog read", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					const catalog = argsOf(s, "catalog", ListMetricsArgs)
					const where = 'service.name = "payment-svc"'
					s.props((props) => ({ ...props, search: { where } }))
					settle(s, ["timeseries", "breakdown", "exemplars"])
					assert.deepStrictEqual(argsOf(s, "catalog", ListMetricsArgs), catalog)
					assert.strictEqual(argsOf(s, "timeseries", DraftArgs)?.query.whereClause, where)
					assert.strictEqual(argsOf(s, "breakdown", DraftArgs)?.query.whereClause, where)
					// The where field follows the URL's clause.
					s.send(MetricDetailMessage.ReadRoute({ href: "/metrics/x?where", where, step: "" }))
					assert.strictEqual(s.model.whereInput, where)
				}),
			),
		).resolves.toBeUndefined())

	it("every metric asks for its exemplars; only a histogram showing its distribution asks for buckets", () =>
		expect(
			story(
				Effect.gen(function* () {
					const gauge = yield* page({}, [detailRow("gauge")])
					assert.isDefined(argsOf(gauge, "exemplars", ExemplarArgs))
					const line = yield* page({})
					assert.isUndefined(argsOf(line, "distribution", DraftArgs))
					const heatmap = yield* page({ display: "distribution" }, HISTOGRAM_ROWS, [
						...LINE,
						"distribution",
					])
					assert.isDefined(argsOf(heatmap, "distribution", DraftArgs))
					const gaugeHeatmap = yield* page({ display: "distribution" }, [detailRow("gauge")], LINE)
					assert.isUndefined(argsOf(gaugeHeatmap, "distribution", DraftArgs))
				}),
			),
		).resolves.toBeUndefined())

	it("Try again on a failed chart asks again without a Reload; after a Reload only a new preset re-reads the window", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					s.loadFailed("timeseries", toLoadFailure("down"))
					s.send(MetricDetailMessage.ClickedRetryChart()).expectExact(RefreshMetrics.make({}))
					s.resolve(RefreshMetrics, Component.noop)
					assert.isFalse(s.model.isReloading)
					s.send(MetricDetailMessage.ClickedReload())
					s.resolve(RefreshMetrics, Component.noop)
						.keepPending(CompleteMetricReloadSpin)
						.keepPending("window")
					const reloaded = argsOf(s, "window", WindowArgs)
					assert.strictEqual(reloaded?.refreshVersion, 1)
					s.props((props) => ({ ...props, search: { where: 'http.route = "/a"' } }))
					settle(s, ["timeseries", "breakdown", "exemplars"])
					assert.deepStrictEqual(argsOf(s, "window", WindowArgs), reloaded)
					s.props((props) => ({
						...props,
						search: { where: 'http.route = "/a"', timePreset: "1h" },
					}))
					assert.strictEqual(argsOf(s, "window", WindowArgs)?.preset, "1h")
					s.keepPending("window").resolve(
						CompleteMetricReloadSpin,
						MetricDetailMessage.CompletedReloadSpin({ version: 1 }),
					)
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())
})

describe("metric page steps", () => {
	it("a breakdown bar narrows the where clause, replacing a filter on the same key", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					s.send(
						MetricDetailMessage.ClickedBreakdownValue({
							groupBy: "service.name",
							value: "payment-svc",
						}),
					)
					assert.deepStrictEqual(navigated(s), {
						url: `/metrics/${DETAIL_NAME}?where=service.name+%3D+%22payment-svc%22`,
						isReplace: true,
					})
					expect(appendWhereFilter('service.name = "a" AND x = "1"', "service.name", "b")).toBe(
						'service.name = "b" AND x = "1"',
					)
				}),
			),
		).resolves.toBeUndefined())

	it("picking the previous period puts it in the URL, and the chart alone reads the window before", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					assert.isUndefined(argsOf(s, "timeseries", TimeseriesArgs)?.comparison)
					s.send(MetricDetailMessage.PickedComparison({ value: "previous_period" }))
					assert.deepStrictEqual(navigated(s), {
						url: `/metrics/${DETAIL_NAME}?compare=previous_period`,
						isReplace: true,
					})
					const compared = yield* page({ compare: "previous_period" })
					assert.deepStrictEqual(argsOf(compared, "timeseries", TimeseriesArgs)?.comparison, {
						mode: "previous_period",
						includePercentChange: false,
					})
					compared.send(MetricDetailMessage.PickedComparison({ value: "none" }))
					assert.deepStrictEqual(navigated(compared), {
						url: `/metrics/${DETAIL_NAME}`,
						isReplace: true,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("picking an aggregation puts it in the URL, percentiles and latest included", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					const urlWith = (value: string) => ({
						url: `/metrics/${DETAIL_NAME}?agg=${value}`,
						isReplace: true,
					})
					s.send(MetricDetailMessage.PickedAggregation({ value: "sum" }))
					assert.deepStrictEqual(navigated(s), urlWith("sum"))
					s.send(MetricDetailMessage.PickedAggregation({ value: "p95" }))
					assert.deepStrictEqual(navigated(s), urlWith("p95"))
					s.send(MetricDetailMessage.PickedAggregation({ value: "latest" }))
					assert.deepStrictEqual(navigated(s), urlWith("latest"))
				}),
			),
		).resolves.toBeUndefined())

	it("Enter commits the where clause at once, and the pending debounce then does nothing", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					s.send(MetricDetailMessage.RequestedWhere({ expression: 'http.route = "/a"' }))
					s.keepPending(DebounceMetricWhere)
					s.send(MetricDetailMessage.SubmittedWhere())
					assert.deepStrictEqual(navigated(s), {
						url: `/metrics/${DETAIL_NAME}?where=http.route+%3D+%22%2Fa%22`,
						isReplace: true,
					})
					s.resolve(
						DebounceMetricWhere,
						MetricDetailMessage.CompletedWhereDebounce({ generation: 1 }),
					)
					assert.lengthOf(s.pending, 0)
				}),
			),
		).resolves.toBeUndefined())

	it("a pick inside the where debounce carries the typed clause, and the debounce then does nothing", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					s.send(MetricDetailMessage.RequestedWhere({ expression: 'http.route = "/a"' }))
					s.keepPending(DebounceMetricWhere)
					s.send(MetricDetailMessage.PickedComparison({ value: "previous_period" }))
					assert.deepStrictEqual(navigated(s), {
						url: `/metrics/${DETAIL_NAME}?where=http.route+%3D+%22%2Fa%22&compare=previous_period`,
						isReplace: true,
					})
					s.resolve(
						DebounceMetricWhere,
						MetricDetailMessage.CompletedWhereDebounce({ generation: 1 }),
					)
					assert.lengthOf(s.pending, 0)
				}),
			),
		).resolves.toBeUndefined())

	it("the where clause commits after the debounce, and the step only when it changed", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					s.send(MetricDetailMessage.RequestedWhere({ expression: 'http.route = "/a"' }))
					s.resolve(
						DebounceMetricWhere,
						MetricDetailMessage.CompletedWhereDebounce({ generation: 1 }),
					)
					assert.deepStrictEqual(navigated(s), {
						url: `/metrics/${DETAIL_NAME}?where=http.route+%3D+%22%2Fa%22`,
						isReplace: true,
					})
					s.send(MetricDetailMessage.CommittedStepInput())
					assert.lengthOf(s.pending, 0)
					s.send(MetricDetailMessage.ChangedStepInput({ value: "300" })).send(
						MetricDetailMessage.CommittedStepInput(),
					)
					assert.deepStrictEqual(navigated(s), {
						url: `/metrics/${DETAIL_NAME}?step=%22300%22`,
						isReplace: true,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a histogram's display toggle writes the URL, and an exemplar dot opens its trace at its span", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					s.send(MetricDetailMessage.ChangedChartDisplay({ display: "distribution" }))
					assert.deepStrictEqual(navigated(s), {
						url: `/metrics/${DETAIL_NAME}?display=distribution`,
						isReplace: true,
					})
					s.send(MetricDetailMessage.ClickedExemplar({ traceId: "trace-slow", spanId: "s1" }))
					assert.deepStrictEqual(navigated(s), {
						url: "/traces/trace-slow?spanId=s1",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())
})

describe("metric page heatmap picks", () => {
	it("picking a cell reads that cell's exemplars; picking it again, or Show all, drops it", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({ display: "distribution" }, HISTOGRAM_ROWS, [
						...LINE,
						"distribution",
					])
					s.loaded("distribution", DISTRIBUTION)
					assert.isUndefined(argsOf(s, "cellExemplars", ExemplarArgs))
					s.send(pick(SLOW_CELL))
					settle(s, ["cellExemplars"])
					assert.deepStrictEqual(argsOf(s, "cellExemplars", ExemplarArgs)?.cell, {
						bucket: "2026-10-01 11:00:00",
						lowerBound: 1,
						upperBound: null,
					})
					s.send(pick(SLOW_CELL))
					assert.isNull(s.model.selectedCell)
					settle(s.send(pick(SLOW_CELL)), ["cellExemplars"])
					s.send(MetricDetailMessage.ClearedCellSelection())
					assert.isNull(s.model.selectedCell)
				}),
			),
		).resolves.toBeUndefined())

	it("new buckets for the same scope keep the pick; a cell they no longer have, or a new where, drops it", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({ display: "distribution" }, HISTOGRAM_ROWS, [
						...LINE,
						"distribution",
					])
					s.loaded("distribution", DISTRIBUTION).send(pick(SLOW_CELL))
					settle(s, ["cellExemplars"])
					// The same scope answering again (a reload) keeps the pick and its read.
					s.loaded("distribution", DISTRIBUTION)
					assert.isDefined(argsOf(s, "cellExemplars", ExemplarArgs))
					// Buckets without the picked cell drop it.
					s.loaded("distribution", { rows: Arr.drop(DISTRIBUTION.rows, 2), bucketSeconds: 60 })
					assert.isUndefined(argsOf(s, "cellExemplars", ExemplarArgs))
					s.loaded("distribution", DISTRIBUTION)
					settle(s, ["cellExemplars"])
					// A new where is another scope: other cells.
					s.props((props) => ({
						...props,
						search: { display: "distribution", where: 'http.route = "/a"' },
					}))
					settle(s, ["timeseries", "breakdown", "exemplars", "distribution"])
					assert.isUndefined(argsOf(s, "cellExemplars", ExemplarArgs))
				}),
			),
		).resolves.toBeUndefined())
})

/** The add's answer when the write is refused: the dialog stays, nothing navigates. */
const refused = MetricDetailMessage.CompletedAddWidget({
	dashboardId: "dash_1",
	result: Result.fail(toLoadFailure(new Error("write rejected"))),
})

describe("metric page add to dashboard", () => {
	const opened = (s: Steps) => s.send(MetricDetailMessage.ClickedAddToDashboard())

	it("a picked dashboard adds the widget with the catalog's declared unit, once while it is out", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					opened(s).send(MetricDetailMessage.ClickedDashboard({ dashboardId: "dash_1" }))
					const add = Option.getOrUndefined(
						Arr.findFirst(s.pending, (run) => run.command.name === AddMetricWidget.key),
					)
					expect(add?.command.args).toMatchObject({ dashboardId: "dash_1", declaredUnit: "s" })
					s.keepPending(AddMetricWidget)
					s.send(MetricDetailMessage.ClickedDashboard({ dashboardId: "dash_2" }))
					s.send(MetricDetailMessage.ClickedCreateDashboard())
					assert.lengthOf(
						Arr.filter(s.pending, (run) => run.command.name !== AddMetricWidget.key),
						0,
					)
					// Escape while the add is out keeps the dialog, so its answer lands where the person is.
					s.send(MetricDetailMessage.ClosedAddToDashboard())
					assert.isTrue(s.model.addToDashboard.open)
					s.resolve(AddMetricWidget, refused)
				}),
			),
		).resolves.toBeUndefined())

	it("a write this tab did not sync back opens the dashboard with the behind toast; a synced one without", () =>
		expect(
			story(
				Effect.gen(function* () {
					const landed = (sync: "Synced" | "Behind") =>
						Effect.gen(function* () {
							const s = yield* page({})
							opened(s).send(MetricDetailMessage.ClickedDashboard({ dashboardId: "dash_1" }))
							s.resolve(
								AddMetricWidget,
								MetricDetailMessage.CompletedAddWidget({
									dashboardId: "dash_1",
									result: Result.succeed(sync),
								}),
							)
							assert.isFalse(s.model.addToDashboard.open)
							return navigated(s)
						})
					assert.deepStrictEqual(yield* landed("Behind"), {
						url: "/dashboards/dash_1",
						isReplace: false,
						toast: behindToastContent,
					})
					assert.deepStrictEqual(yield* landed("Synced"), {
						url: "/dashboards/dash_1",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a failed add or create stays in the dialog with its error, and a new pick clears it", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({})
					opened(s).send(MetricDetailMessage.ClickedDashboard({ dashboardId: "dash_1" }))
					s.resolve(
						AddMetricWidget,
						MetricDetailMessage.CompletedAddWidget({
							dashboardId: "dash_1",
							result: Result.fail(toLoadFailure(new Error("write rejected"))),
						}),
					)
					assert.strictEqual(s.model.addToDashboard.error?.title, "Couldn't add widget")
					assert.isTrue(s.model.addToDashboard.open)
					s.send(MetricDetailMessage.ClickedDashboard({ dashboardId: "dash_1" }))
					assert.isNull(s.model.addToDashboard.error)
					s.resolve(AddMetricWidget, refused)
				}),
			),
		).resolves.toBeUndefined())

	it("a blank name creates nothing; a named one opens on the explorer's window", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* page({ timePreset: "7d" })
					opened(s).send(MetricDetailMessage.ChangedNewDashboardName({ value: "   " }))
					s.send(MetricDetailMessage.ClickedCreateDashboard())
					assert.lengthOf(s.pending, 0)
					s.send(MetricDetailMessage.ChangedNewDashboardName({ value: "Latency" }))
					s.send(MetricDetailMessage.ClickedCreateDashboard())
					const create = Option.getOrUndefined(
						Arr.findFirst(s.pending, (run) => run.command.name === CreateMetricDashboard.key),
					)
					expect(create?.command.args).toMatchObject({
						name: "Latency",
						timeRange: { type: "relative", value: "7d" },
					})
					s.resolve(
						CreateMetricDashboard,
						MetricDetailMessage.CompletedCreateDashboard({
							result: Result.fail(toLoadFailure(new Error("boom"))),
						}),
					)
					assert.strictEqual(s.model.addToDashboard.error?.title, "Couldn't create dashboard")
					// An answer with no create in flight does not navigate.
					s.send(MetricDetailMessage.CompletedCreateDashboard({ result: Result.succeed("dash_1") }))
					assert.lengthOf(s.pending, 0)
				}),
			),
		).resolves.toBeUndefined())
})
