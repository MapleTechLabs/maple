// A metric's page logic: what it reads for the URL and the catalog, and what each step asks for,
// as the Foldkit `detail.scene`, `exemplars.scene` and `add-to-dashboard.scene` tests drove it.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import { componentHtml } from "@maple/views/testing/render"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { behindToastContent } from "../dashboards/model/kit/store"
import type { MetricSearch } from "../../route/search"
import { Navigate } from "../../app-requests"
import { chartRead, ExemplarArgs } from "../../queries/metric-detail"

import {
	AddMetricWidget,
	CreateMetricDashboard,
	DebounceMetricWhere,
	MetricDetailMessage,
} from "./detail-messages"
import { metricDetailFixtureProps, metricDetailFixtureLayer } from "./detail-fixtures"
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

it("metric page steps", async () => {
	// the where clause commits after the debounce, and the step only when it changed
	await expect(
		story(
			Effect.gen(function* () {
				const s = yield* page({})
				s.send(MetricDetailMessage.RequestedWhere({ expression: 'http.route = "/a"' }))
				s.resolve(DebounceMetricWhere, MetricDetailMessage.CompletedWhereDebounce({ generation: 1 }))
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
					url: `/metrics/${DETAIL_NAME}?where=http.route+%3D+%22%2Fa%22&step=%22300%22`,
					isReplace: true,
				})
			}),
		),
	).resolves.toBeUndefined()

	// a range picked before the where debounce fires keeps the typed filter
	await expect(
		story(
			Effect.gen(function* () {
				const s = yield* page({})
				s.send(MetricDetailMessage.RequestedWhere({ expression: 'http.route = "/a"' })).keepPending(
					DebounceMetricWhere,
				)
				s.send(
					MetricDetailMessage.PickedTimeRange({
						patch: { startTime: undefined, endTime: undefined, timePreset: "1h" },
					}),
				)
				assert.deepStrictEqual(navigated(s), {
					url: `/metrics/${DETAIL_NAME}?where=http.route+%3D+%22%2Fa%22&timePreset=1h`,
					isReplace: false,
				})
				s.resolve(DebounceMetricWhere, MetricDetailMessage.CompletedWhereDebounce({ generation: 1 }))
				assert.lengthOf(s.pending, 0)
			}),
		),
	).resolves.toBeUndefined()

	// clearing the box and picking the value the URL already filters on fills the box again
	await expect(
		story(
			Effect.gen(function* () {
				const s = yield* page({ where: 'service.name = "checkout"' })
				s.send(MetricDetailMessage.RequestedWhere({ expression: "" })).keepPending(
					DebounceMetricWhere,
				)
				s.send(
					MetricDetailMessage.ClickedBreakdownValue({ groupBy: "service.name", value: "checkout" }),
				)
				assert.strictEqual(s.model.whereInput, 'service.name = "checkout"')
				navigated(s)
				s.resolve(DebounceMetricWhere, MetricDetailMessage.CompletedWhereDebounce({ generation: 1 }))
				assert.lengthOf(s.pending, 0)
			}),
		),
	).resolves.toBeUndefined()

	// a histogram's display toggle writes the URL, and an exemplar dot opens its trace at its span
	await expect(
		story(
			Effect.gen(function* () {
				const s = yield* page({})
				s.send(MetricDetailMessage.ChangedChartDisplay({ display: "distribution" }))
				assert.deepStrictEqual(navigated(s), {
					url: `/metrics/${DETAIL_NAME}?display=distribution`,
					isReplace: true,
				})
				s.send(
					MetricDetailMessage.ClickedExemplar({
						traceId: "trace-slow",
						spanId: "s1",
						timestamp: "2026-10-01 11:59:00",
					}),
				)
				assert.deepStrictEqual(navigated(s), {
					url: "/traces/trace-slow?spanId=s1&t=2026-10-01+11%3A59%3A00",
					isReplace: false,
				})
			}),
		),
	).resolves.toBeUndefined()
})

describe("metric page with nothing to draw", () => {
	it("the chart read never widens an empty window, compared or not", () => {
		expect(chartRead(undefined)).toStrictEqual({ strategy: { enableEmptyRangeFallback: false } })
		expect(chartRead({ mode: "previous_period", includePercentChange: false })).toStrictEqual({
			strategy: { enableEmptyRangeFallback: false },
			comparison: { mode: "previous_period", includePercentChange: false },
		})
	})

	const drawn = (search: Search, rows: ReadonlyArray<ReturnType<typeof detailRow>>) =>
		componentHtml(
			MetricDetailPageNoDeps,
			metricDetailFixtureProps("org_story", DETAIL_NAME, search),
			metricDetailFixtureLayer({ catalog: () => Effect.succeed(rows) }),
		)

	it("a window with no datapoints offers a wider one while the range is short", async () => {
		expect(await drawn({ timePreset: "1h" }, [])).toContain("Widen time range")
		expect(await drawn({ timePreset: "7d" }, [])).not.toContain("Widen time range")
	})

	it("a where clause the chart cannot apply is said under the query row", async () => {
		expect(await drawn({ where: 'http.route = "/api/users"' }, HISTOGRAM_ROWS)).toContain("http.route")
		expect(await drawn({ where: 'attr.http.route = "/a"' }, HISTOGRAM_ROWS)).not.toContain(
			'data-slot="alert"',
		)
	})
})

describe("metric page heatmap picks", () => {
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

describe("metric page add to dashboard", () => {
	const opened = (s: Steps) => s.send(MetricDetailMessage.ClickedAddToDashboard())

	it("a write this tab did not sync back opens the dashboard with the behind toast; a synced one without", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		// a blank name creates nothing; a named one opens on the explorer's window
		await expect(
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
		).resolves.toBeUndefined()
	})
})
