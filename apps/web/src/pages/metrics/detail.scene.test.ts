// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What a metric's page draws for its reads, as the Foldkit `detail.scene`, `exemplars.scene` and
// `add-to-dashboard.scene` tests checked it.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene } from "effect/ui/testing"
import { componentHtml } from "@maple/views/testing/render"
import { Array as Arr, Effect, Option, Schema, type Scope, String as Str } from "effect"
import { CUMULATIVE_SUM_NOTE } from "@maple/query-client/query-builder"
import { describe, expect, it } from "vitest"
import type { MetricSearch } from "../../route/search"
import { WhereFieldEvents, WhereFieldNoDeps } from "../../kit/WhereField"
import { uncomparedSeries } from "./detail-derive"
import { metricDetailFixtureLayer, metricDetailFixtureProps } from "./detail-fixtures"
import { Navigate } from "../../app-requests"
import { DebounceMetricWhere, MetricDetailMessage } from "./detail-messages"
import {
	ATTRIBUTE_KEYS,
	BREAKDOWN,
	DETAIL_NAME,
	detailRow,
	DISTRIBUTION,
	EXEMPLARS,
	HISTOGRAM_ROWS,
	RESOURCE_KEYS,
	SCOPES,
} from "./fixture-data"
import { METRICS_NOW, METRICS_WINDOW } from "./fixtures"
import {
	entryModel,
	type MetricDetailModel,
	MetricDetailPageNoDeps,
	pickedCellSeed,
	seededMetricDetailPage,
} from "./MetricDetailPage"

const SLOW_CELL = "2026-10-01T11:00:00.000Z\u00001|inf"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const { role } = HtmlLocator
const text = (value: string) => Locator.text(value)

type Rows = ReadonlyArray<ReturnType<typeof detailRow>>

/** The page on `search` with every read in: the catalog `rows`, an empty chart and the fixtures. */
const shown = (
	search: typeof MetricSearch.Type,
	rows: Rows = HISTOGRAM_ROWS,
	seed: Partial<MetricDetailModel> = {},
	reads: Readonly<Record<string, unknown>> = {},
) =>
	Effect.gen(function* () {
		const props = metricDetailFixtureProps("org_scene", DETAIL_NAME, search)
		const s = yield* HtmlScene.make(MetricDetailPageNoDeps, props)
		const content =
			rows.length === 0
				? {}
				: {
						attributeKeys: ATTRIBUTE_KEYS,
						resourceKeys: RESOURCE_KEYS,
						scopes: SCOPES,
						// No datapoints: the chart draws its empty message, so no canvas mounts.
						timeseries: uncomparedSeries([]),
						breakdown: BREAKDOWN,
						exemplars: EXEMPLARS,
					}
		s.given(
			{ ...entryModel(props), ...seed },
			{
				window: { window: METRICS_WINDOW, nowMs: METRICS_NOW },
				catalog: rows,
				dashboards: [],
				chartRuntime: {},
				themeColors: {},
				...content,
				...reads,
			},
		)
		return s
	})

/** A picker's props as the query row and the breakdown panel hand them to the kit. */
const decodeControl = Schema.decodeUnknownOption(
	Schema.Struct({
		id: Schema.String,
		items: Schema.optional(Schema.Array(Schema.String)),
		selected: Schema.optional(Schema.Array(Schema.String)),
		value: Schema.optional(Schema.String),
	}),
)

describe("metric page view", () => {
	it("shows the query, the breakdown and the catalog summary", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({})
					s.expect(text(`avg(${DETAIL_NAME})`)).toExist()
					s.expect(text("Top values · avg per value")).toExist()
					s.expect(role("button", { name: /^Filter to service\.name = payment-svc/ })).toExist()
					s.expect(text("No datapoints match this query in this window")).toExist()
					s.expect(text("http.route")).toExist()
					s.expect(role("button", { name: "Copy Link" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("names a metric's temporality beside its type, and says sum means nothing for running totals", () =>
		expect(
			run(
				Effect.gen(function* () {
					const counter = (temporalities: ReadonlyArray<"delta" | "cumulative">) =>
						shown({ agg: "sum" }, [detailRow("sum", { isMonotonic: true, temporalities })])
					const cumulative = yield* counter(["cumulative"])
					cumulative.expect(Locator.text("cumulative", { exact: true })).toExist()
					cumulative.expect(text(CUMULATIVE_SUM_NOTE)).toExist()
					// Deltas add up: the badge names them and sum carries no warning.
					const delta = yield* counter(["delta"])
					delta.expect(Locator.text("delta", { exact: true })).toExist()
					delta.expect(text(CUMULATIVE_SUM_NOTE)).toBeAbsent()
					const both = yield* counter(["delta", "cumulative"])
					both.expect(Locator.text("cumulative + delta", { exact: true })).toExist()
					both.expect(text(CUMULATIVE_SUM_NOTE)).toBeAbsent()
					// No known temporality: no badge and no warning.
					const unknown = yield* counter([])
					unknown.expect(text("cumulative")).toBeAbsent()
					unknown.expect(text("delta")).toBeAbsent()
					unknown.expect(text(CUMULATIVE_SUM_NOTE)).toBeAbsent()
					// Another aggregation on the same counter needs no warning.
					const rate = yield* shown({ agg: "rate" }, [
						detailRow("sum", { isMonotonic: true, temporalities: ["cumulative"] }),
					])
					rate.expect(text(CUMULATIVE_SUM_NOTE)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the breakdown ranks by the chart's aggregation and reads in the metric's unit; count drops the unit", () =>
		expect(
			run(
				Effect.gen(function* () {
					const p95 = yield* shown({ agg: "p95" })
					p95.expect(text(`p95(${DETAIL_NAME})`)).toExist()
					p95.expect(text("Top values · p95 per value")).toExist()
					p95.expect(text("unit: s")).toExist()
					p95.expect(
						role("button", { name: /^Filter to service\.name = payment-svc171ms/ }),
					).toExist()
					const min = yield* shown({ agg: "min" })
					min.expect(text("Top values · min per value")).toExist()
					const count = yield* shown({ agg: "count" })
					count.expect(text("unit: s")).toBeAbsent()
					count
						.expect(role("button", { name: /^Filter to service\.name = payment-svc0\.171/ }))
						.toExist()
					const counter = yield* shown({}, [detailRow("sum", { isMonotonic: true })])
					counter.expect(text("Top values · rate per value")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the where field suggests the metric's own keys and reads its values; an edit waits for the debounce", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ where: 'http.route = "/a"' })
					const field = Scene.children(s.view, WhereFieldNoDeps)[0]
					expect(field?.props).toMatchObject({
						id: "metric-where-clause",
						value: 'http.route = "/a"',
						dataSource: "metrics",
						values: { attributeKeys: ["http.route", "http.method"] },
						lookups: {
							attr: { _tag: "Metric", metricName: DETAIL_NAME, metricType: "histogram" },
							resource: null,
						},
					})
					s.childEmit(
						WhereFieldNoDeps,
						WhereFieldEvents.RequestedExpression({ expression: "http.route = " }),
					)
						.expectExact(DebounceMetricWhere.make({ generation: 1 }))
						.keepPending(DebounceMetricWhere)
						// The debounce ran out: the clause is written to the URL.
						.resolve(
							DebounceMetricWhere,
							MetricDetailMessage.CompletedWhereDebounce({ generation: 1 }),
						)
						.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the metadata lists the instrumentation scopes with their versions and the resource keys", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({})
					s.expect(text("Instrumentation scope")).toExist()
					s.expect(text("@opentelemetry/instrumentation-http")).toExist()
					s.expect(text("0.57.1")).toExist()
					s.expect(text("io.opentelemetry.ktor-3.0")).toExist()
					s.expect(text("Resource attributes")).toExist()
					s.expect(text("k8s.pod.name")).toExist()
					const bare = yield* shown(
						{},
						HISTOGRAM_ROWS,
						{},
						{ scopes: [SCOPES[2]], resourceKeys: [] },
					)
					bare.expect(text("No instrumentation scope was recorded with this metric.")).toExist()
					bare.expect(text("No resource attributes were recorded with this metric.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the group-by and the top values offer the metric's resource keys, the service once", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ groupBy: "resource.host.name", bd: "resource.host.name" })
					const propsOf = (id: string) =>
						Arr.findFirst(
							Arr.getSomes(
								Arr.map(Scene.children(s.view), (child) => decodeControl(child.props)),
							),
							(props) => props.id === id,
						).pipe(Option.getOrUndefined)
					expect(propsOf("metric-group-by")).toMatchObject({
						selected: ["resource.host.name"],
						items: [
							"Everything (no breakdown)",
							"service.name",
							"attr.http.route",
							"attr.http.method",
							"resource.host.name",
							"resource.k8s.pod.name",
						],
					})
					expect(propsOf("metric-breakdown-key")).toMatchObject({
						selected: ["resource.host.name"],
						items: [
							"service.name",
							"attr.http.route",
							"attr.http.method",
							"resource.host.name",
							"resource.k8s.pod.name",
						],
					})
					expect(propsOf("metric-comparison")).toMatchObject({ value: "none" })
					s.expect(text(`avg(${DETAIL_NAME}) by resource.host.name`)).toExist()
					s.expect(
						role("button", { name: /^Filter to resource\.host\.name = payment-svc/ }),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a metric with no catalog rows in the window says so", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({}, [])
					s.expect(text("No data for this metric in this window")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the exemplars panel lists each trace behind the values, highest first as served", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({})
					s.expect(text("Exemplars")).toExist()
					s.expect(role("link", { name: "Open the trace behind 2.50s" })).toExist()
					s.expect(role("cell", { name: "trace-mid" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a histogram offers its distribution; a gauge has no buckets to show", () =>
		expect(
			run(
				Effect.gen(function* () {
					const histogram = yield* shown({})
					histogram.expect(role("button", { name: "Distribution" })).toExist()
					const gauge = yield* shown({}, [detailRow("gauge")])
					gauge.expect(role("button", { name: "Distribution" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a picked heatmap cell lists its own traces, with Show all", () =>
		expect(
			run(
				Effect.gen(function* () {
					const search = { display: "distribution" } as const
					const props = metricDetailFixtureProps("org_scene", DETAIL_NAME, search)
					const s = yield* HtmlScene.make(MetricDetailPageNoDeps, props)
					s.given(
						{
							...entryModel(props),
							...pickedCellSeed(props, METRICS_WINDOW, HISTOGRAM_ROWS, SLOW_CELL),
						},
						{
							window: { window: METRICS_WINDOW, nowMs: METRICS_NOW },
							catalog: HISTOGRAM_ROWS,
							attributeKeys: ATTRIBUTE_KEYS,
							resourceKeys: RESOURCE_KEYS,
							scopes: SCOPES,
							timeseries: uncomparedSeries([]),
							breakdown: BREAKDOWN,
							exemplars: EXEMPLARS,
							distribution: DISTRIBUTION,
							cellExemplars: Arr.take(EXEMPLARS, 1),
							dashboards: [],
							chartRuntime: {},
						},
					)
					// The theme stays out: the heatmap holds its skeleton, the panel still lists the pick.
					s.keepPending("themeColors")
					s.expect(text("In the picked cell")).toExist()
					s.expect(role("button", { name: "Show all" })).toExist()
					s.expect(role("cell", { name: "trace-slow" })).toExist()
					s.expect(role("cell", { name: "trace-mid" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})

/** The page drawn on the server with the dialog in `seed`'s state. */
const dialogHtml = (seed: Partial<MetricDetailModel>) =>
	componentHtml(
		seededMetricDetailPage(seed),
		metricDetailFixtureProps("org_scene", DETAIL_NAME, {}),
		metricDetailFixtureLayer({
			catalog: () => Effect.succeed(HISTOGRAM_ROWS),
			dashboards: [
				{ id: "dash_1", name: "Checkout", widgetCount: 2 },
				{ id: "dash_2", name: "Payments", widgetCount: 0 },
			],
		}),
	)

/** The dialog's buttons in order, each as its text and whether it is disabled. */
const dialogButtons = (html: string) => {
	const start = Option.getOrElse(Str.indexOf("metric-add-to-dashboard-popup")(html), () => html.length)
	return Array.from(Str.matchAll(/<button([^>]*)>(.*?)<\/button>/gs)(Str.slice(start)(html)), (match) => ({
		text: Str.replace(/<[^>]+>/g, "")(match[2] ?? ""),
		disabled: /\sdisabled=""/.test(match[1] ?? ""),
	}))
}

describe("metric page add-to-dashboard dialog", () => {
	const open = { open: true, newName: "Latency", error: null } as const

	it("while an add is out the rows and Create are disabled and the picked row shows it is loading", async () => {
		const adding = await dialogHtml({
			addToDashboard: { ...open, busy: { _tag: "Adding", dashboardId: "dash_1" } },
		})
		expect(dialogButtons(adding)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ text: expect.stringContaining("Checkout"), disabled: true }),
				expect.objectContaining({ text: expect.stringContaining("Payments"), disabled: true }),
				expect.objectContaining({
					text: expect.stringContaining("Create &amp; add"),
					disabled: true,
				}),
			]),
		)
		expect(adding).toContain('aria-label="Loading"')
		const creating = await dialogHtml({ addToDashboard: { ...open, busy: { _tag: "Creating" } } })
		expect(dialogButtons(creating)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ text: expect.stringContaining("Checkout"), disabled: true }),
			]),
		)
		const idle = await dialogHtml({ addToDashboard: { ...open, busy: { _tag: "Idle" } } })
		expect(dialogButtons(idle)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ text: expect.stringContaining("Checkout"), disabled: false }),
			]),
		)
		expect(idle).not.toContain('aria-label="Loading"')
	})
})
