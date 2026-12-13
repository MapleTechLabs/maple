// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// One tile's own behaviour, ported from the Foldkit refresh and view scene tests.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, it } from "vitest"
import { BOARD, RESPONSES, VIEW_NOW } from "../view-states"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { DashboardWidgetSchema } from "@maple/domain/http"
import * as Chart from "@maple/views/charts/chart"
import { TileDeploysArgs } from "../../../queries/dashboard-overlays"
import { MeasureChartContainer, MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { ViewTile, ViewTileEvents, type ViewTileProps } from "./ViewTile"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
/** Runs a scene: its `expect` steps are the assertions. */
const expectSteps = run

const [STAT] = BOARD.widgets

const requestGate = (key: string): ViewTileProps["gate"] => ({
	_tag: "Request",
	request: { key, shape: "stat", endpoint: "errors_summary", params: { startTime: key } },
})

const tileProps = (gate: ViewTileProps["gate"], generation = 0): ViewTileProps => ({
	orgId: "org_view",
	widget: STAT!,
	gate,
	sparkGate: null,
	generation,
	isEdit: false,
	grants: [],
	sections: [],
	isSharesLoaded: false,
	nowMs: VIEW_NOW,
	timeZone: "UTC",
	themeColors: null,
	chartRuntime: { _tag: "Ready" },
	variables: {},
	isMenuInitiallyOpen: false,
})

describe("dashboard view tile: reload", () => {
	it("a new window keeps showing the last answer while its read runs", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewTile, tileProps(requestGate("w1")))
				s.loaded("data", RESPONSES["total-errors"])
				s.props(tileProps(requestGate("w2")))
				const shown = s.queries.data
				assert.isTrue(AsyncResult.isSuccess(shown), `still shows the last answer, got ${shown._tag}`)
				assert.isTrue(shown.waiting, "and reads the new window meanwhile")
				s.loaded("data", { data: [{ totalErrors: 9, errorRate: 0.1 }] })
			}),
		))

	it("a Reload on the same window reads it again, still showing the last answer", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewTile, tileProps(requestGate("w1")))
				s.loaded("data", RESPONSES["total-errors"])
				s.props(tileProps(requestGate("w1"), 1))
				assert.deepInclude(
					Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "data"))?.args,
					{ generation: 1 },
				)
				const shown = s.queries.data
				assert.isTrue(AsyncResult.isSuccess(shown) && shown.waiting)
				s.loaded("data", RESPONSES["total-errors"])
			}),
		))
})

describe("dashboard view tile: re-plans", () => {
	const panel = Locator.attr("data-slot", "card-panel")

	it("a re-plan under the answered key (a resize within the chart's bucket) reads nothing new", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewTile, tileProps(requestGate("w1")))
				s.loaded("data", RESPONSES["total-errors"])
				const wider = requestGate("w1")
				s.props(
					tileProps(
						wider?._tag === "Request"
							? {
									...wider,
									request: {
										...wider.request,
										params: { startTime: "w1", maxDataPoints: 700 },
									},
								}
							: wider,
					),
				)
				const args = Option.getOrUndefined(
					Arr.findFirst(s.queryInfo, (info) => info.name === "data"),
				)?.args
				assert.deepInclude(args, { params: { startTime: "w1" } })
				const shown = s.queries.data
				assert.isTrue(AsyncResult.isSuccess(shown) && !shown.waiting)
			}),
		))

	it("a tile whose query changed loads afresh instead of showing the old query's data", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewTile, tileProps(requestGate("w1")))
				s.loaded("data", RESPONSES["total-errors"])
				s.expect(panel).toHaveText(/^1\.3K/)
				// A new window of the same query keeps the answer on screen while it reads.
				s.props(tileProps(requestGate("w2")))
				s.expect(panel).toHaveText(/^1\.3K/)
				s.loaded("data", RESPONSES["total-errors"])
				// Another query (a new shape) draws its loading state, not the old query's number.
				s.props(
					tileProps({
						_tag: "Request",
						request: { key: "q2", shape: "other", endpoint: "errors_by_type", params: {} },
					}),
				)
				s.expect(panel).toHaveText("")
				s.keepPending("data")
			}),
		))
})

describe("dashboard view tile: menu", () => {
	const action = Locator.attr("data-slot", "card-action")
	/** The bare `opacity-100` that pins the header, not the hover and focus variants. */
	const PINNED = /(^|\s)opacity-100(\s|$)/
	const UNPINNED = /^(?!.*(^|\s)opacity-100(\s|$))/

	it("the header stays visible while the menu is open, not only when it starts open", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewTile, {
					...tileProps(requestGate("w1")),
					isSharesLoaded: true,
					grants: ["dashboards:share"],
				})
				s.keepPending("data")
				s.expect(action).toHaveAttribute("class", UNPINNED)
				s.childEmit(Menu, "widget-menu-total-errors", MenuEvents.ChangedOpen({ open: true }))
					.expect(action)
					.toHaveAttribute("class", PINNED)
					.childEmit(Menu, "widget-menu-total-errors", MenuEvents.ChangedOpen({ open: false }))
					.expect(action)
					.toHaveAttribute("class", UNPINNED)
			}),
		))

	it("expanded tiles suffix their menu id so DOM ids never collide with the board tile", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewTile, {
					...tileProps(requestGate("w1")),
					isSharesLoaded: true,
					grants: ["dashboards:share"],
					isExpanded: true,
				})
				s.keepPending("data")
				s.childEmit(Menu, "widget-menu-total-errors-expanded", MenuEvents.ChangedOpen({ open: true }))
					.expect(action)
					.toHaveAttribute("class", PINNED)
			}),
		))
})

describe("dashboard view tile: plot overlays", () => {
	const WINDOW = { startTime: "2026-09-30 12:00:00", endTime: "2026-10-01 12:00:00" }
	const SECOND_BUCKET = "2026-09-30T12:30:00.000Z"
	const BUCKETS = ["2026-09-30T12:00:00.000Z", SECOND_BUCKET, "2026-09-30T13:00:00.000Z"]
	const NEW_SHA = "3b7d1f95c2e4a6081928374655647382910abcde"
	const OLD_SHA = "9f2c4e7a1b3d5f60718293a4b5c6d7e8f9012345"

	const query = (fields: Readonly<Record<string, unknown>>) => ({
		id: "q",
		name: "A",
		enabled: true,
		whereClause: 'service.name = "checkout"',
		aggregation: "count",
		dataSource: "traces",
		...fields,
	})

	const chartTile = (
		queryFields: Readonly<Record<string, unknown>>,
		display: Readonly<Record<string, unknown>>,
		isEdit = false,
		maxDataPoints = 600,
	): ViewTileProps => ({
		...tileProps({
			_tag: "Request",
			request: {
				key: "chart",
				shape: "chart",
				endpoint: "custom_query_builder_timeseries",
				params: { ...WINDOW, queries: [query(queryFields)], maxDataPoints },
			},
		}),
		widget: Schema.decodeUnknownSync(DashboardWidgetSchema)({
			id: "chart",
			visualization: "chart",
			dataSource: { kind: "query", resultShape: "timeseries", queries: [query(queryFields)] },
			display: { chartId: "query-builder-line", ...display },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		}),
		themeColors: {},
		isEdit,
	})

	/** A query's current args, read as `schema`; `undefined` while it is disabled. */
	const argsOf = <A>(
		s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> },
		name: string,
		schema: Schema.Decoder<A>,
	): A | undefined =>
		Schema.decodeUnknownSync(Schema.UndefinedOr(schema))(
			Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
		)
	const CommitArgs = Schema.Array(Schema.Struct({ orgId: Schema.String, sha: Schema.String }))
	const ExemplarArgs = Schema.Struct({
		orgId: Schema.String,
		startTime: Schema.String,
		endTime: Schema.String,
		maxDataPoints: Schema.optional(Schema.Number),
		generation: Schema.Number,
	})

	const PLOT = {
		x: 40,
		y: 32,
		width: 400,
		height: 200,
		domainStartMs: Date.UTC(2026, 8, 30, 12),
		domainEndMs: Date.UTC(2026, 8, 30, 13),
		rangeStart: 40,
		rangeEnd: 440,
		valueStart: 0,
		valueEnd: 1,
		valueRangeStart: 232,
		valueRangeEnd: 32,
	}
	const rendered = Chart.Message.RenderedPlot({ plot: PLOT })
	/** The chart's other mounts keep running when the test ends. */
	const running = (s: {
		expectMount: (
			mount: ReturnType<typeof MeasureChartContainer> | ReturnType<typeof MirrorTooltipBody>,
		) => void
	}): void => {
		s.expectMount(MeasureChartContainer({}))
		s.expectMount(MirrorTooltipBody({}))
	}
	const rows = (value: number) => ({ data: Arr.map(BUCKETS, (bucket) => ({ bucket, A: value })) })

	it("a tile scoped to one service reads its deploys and marks the ones the window witnessed", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewTile, chartTile({}, {}))
				assert.deepStrictEqual(argsOf(s, "deploys", TileDeploysArgs), {
					orgId: "org_view",
					serviceName: "checkout",
					environments: [],
					generation: 0,
					...WINDOW,
				})
				assert.isUndefined(argsOf(s, "exemplars", ExemplarArgs))
				s.loaded("data", rows(12))
				s.loaded("deploys", [
					{
						commitSha: OLD_SHA,
						firstSeen: "2026-09-30T12:01:00.000Z",
						spanCount: 9,
						errorCount: 0,
					},
					{
						commitSha: NEW_SHA,
						firstSeen: "2026-09-30T12:41:00.000Z",
						spanCount: 5,
						errorCount: 1,
					},
				])
				// The version already serving is the baseline: only the new commit is looked up.
				assert.deepStrictEqual(argsOf(s, "commits", CommitArgs), [
					{ orgId: "org_view", sha: NEW_SHA },
				])
				s.expect(Locator.attr("data-commit-marker-label", "")).toBeAbsent()
				s.mounted(MountChart, rendered)
				s.expect(Locator.attr("data-commit-marker-label", "")).toHaveText("3b7d1f9")
				s.keepPending("commits")
				running(s)
			}),
		))

	it("a tile retargeted to another service drops the last one's markers until its own are read", () =>
		expectSteps(
			Effect.gen(function* () {
				const label = Locator.attr("data-commit-marker-label", "")
				const deploy = (commitSha: string, firstSeen: string) => ({
					commitSha,
					firstSeen,
					spanCount: 5,
					errorCount: 0,
				})
				const s = yield* HtmlScene.make(ViewTile, chartTile({}, {}))
				s.loaded("data", rows(12))
				s.loaded("deploys", [
					deploy(OLD_SHA, "2026-09-30T12:01:00.000Z"),
					deploy(NEW_SHA, "2026-09-30T12:41:00.000Z"),
				])
				s.mounted(MountChart, rendered)
				s.expect(label).toHaveText("3b7d1f9")
				// A Reload is the same query: its markers stay while they are read again.
				s.props({ ...chartTile({}, {}), generation: 1 })
				s.expect(label).toHaveText("3b7d1f9")
				s.loaded("data", rows(12))
				running(s)
				// Another filter changed and the service did not: the deploys are not read again, and a
				// later Reload keeps them while it reads.
				const region = 'service.name = "checkout" AND region = "eu"'
				const narrowed = {
					...chartTile({ whereClause: region }, {}),
					gate: {
						_tag: "Request" as const,
						request: {
							key: "eu",
							shape: "eu",
							endpoint: "custom_query_builder_timeseries",
							params: {
								...WINDOW,
								queries: [query({ whereClause: region })],
								maxDataPoints: 600,
							},
						},
					},
				}
				s.props({ ...narrowed, generation: 1 })
				s.loaded("data", rows(12))
				s.mounted(MountChart, rendered)
				s.expect(label).toHaveText("3b7d1f9")
				s.props({ ...narrowed, generation: 2 })
				s.expect(label).toHaveText("3b7d1f9")
				s.loaded("data", rows(12))
				running(s)
				// The service variable changed: the chart answers first, and checkout's deploys are not cart's.
				const cart = chartTile({ whereClause: 'service.name = "cart"' }, {})
				s.props({
					...cart,
					generation: 2,
					gate: {
						_tag: "Request",
						request: {
							key: "cart",
							shape: "cart",
							endpoint: "custom_query_builder_timeseries",
							params: {
								...WINDOW,
								queries: [query({ whereClause: 'service.name = "cart"' })],
								maxDataPoints: 600,
							},
						},
					},
				})
				assert.deepInclude(argsOf(s, "deploys", TileDeploysArgs), { serviceName: "cart" })
				s.loaded("data", rows(3))
				s.mounted(MountChart, rendered)
				s.expect(label).toBeAbsent()
				// Nor are checkout's commits looked up for a chart that will not mark them.
				assert.deepStrictEqual(argsOf(s, "commits", CommitArgs), [])
				s.keepPending("deploys")
				running(s)
			}),
		))

	it("a tile across services, or one being edited, reads no deploys", () =>
		run(
			Effect.gen(function* () {
				const across = yield* Story.make(ViewTile, chartTile({ whereClause: "" }, {}))
				assert.isUndefined(argsOf(across, "deploys", TileDeploysArgs))
				across.keepPending("data")
				const editing = yield* Story.make(ViewTile, chartTile({}, {}, true))
				assert.isUndefined(argsOf(editing, "deploys", TileDeploysArgs))
				editing.keepPending("data")
			}),
		))

	const LATENCY = {
		dataSource: "metrics",
		metricName: "http.server.request.duration",
		metricType: "histogram",
		aggregation: "p95",
		whereClause: "",
	}

	it("a metric tile that asked for exemplars draws them, and a dot opens its trace", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					ViewTile,
					chartTile(LATENCY, { chartPresentation: { exemplars: true }, unit: "duration_s" }),
				)
				assert.deepInclude(argsOf(s, "exemplars", ExemplarArgs), {
					orgId: "org_view",
					...WINDOW,
					maxDataPoints: 600,
				})
				s.loaded("data", rows(0.2))
				s.loaded("exemplars", [
					{
						bucket: SECOND_BUCKET,
						timestamp: "2026-09-30T12:37:00.000Z",
						value: 0.8,
						traceId: "trace-1",
						spanId: "span-1",
						serviceName: "checkout",
					},
				])
				s.mounted(MountChart, rendered)
				running(s)
				s.click(HtmlLocator.role("button", { name: /Open the trace behind/ }))
				s.emitted(ViewTileEvents.OpenedTrace({ traceId: "trace-1", spanId: "span-1" }))
			}),
		))

	it("a Reload, then a resize under the same key, keeps the dots while they are read again", () =>
		expectSteps(
			Effect.gen(function* () {
				const asked = { chartPresentation: { exemplars: true }, unit: "duration_s" }
				const dot = HtmlLocator.role("button", { name: /Open the trace behind/ })
				const s = yield* HtmlScene.make(ViewTile, chartTile(LATENCY, asked))
				s.loaded("data", rows(0.2))
				s.loaded("exemplars", [
					{
						bucket: SECOND_BUCKET,
						timestamp: "2026-09-30T12:37:00.000Z",
						value: 0.8,
						traceId: "trace-1",
						spanId: "span-1",
						serviceName: "checkout",
					},
				])
				s.mounted(MountChart, rendered)
				s.expect(dot).toExist()
				s.props({ ...chartTile(LATENCY, asked), generation: 1 })
				// The wider tile keeps the key, so the overlay still reads the 600-point request.
				s.props({ ...chartTile(LATENCY, asked, false, 640), generation: 1 })
				assert.deepInclude(argsOf(s, "exemplars", ExemplarArgs), {
					maxDataPoints: 600,
					generation: 1,
				})
				s.expect(dot).toExist()
				// The data answers first: it settles on the request it read, so the dots' read does not move.
				s.loaded("data", rows(0.2))
				assert.deepInclude(argsOf(s, "exemplars", ExemplarArgs), {
					maxDataPoints: 600,
					generation: 1,
				})
				s.expect(dot).toExist()
				s.keepPending("exemplars")
				running(s)
			}),
		))

	it("a width that keeps the tile's buckets re-reads no exemplars", () =>
		run(
			Effect.gen(function* () {
				const asked = { chartPresentation: { exemplars: true }, unit: "duration_s" }
				const s = yield* Story.make(ViewTile, chartTile(LATENCY, asked))
				s.loaded("data", rows(0.2))
				// Same key, a wider tile: the data stays on the answered request, and so do the dots.
				s.props(chartTile(LATENCY, asked, false, 640))
				assert.deepInclude(argsOf(s, "exemplars", ExemplarArgs), { maxDataPoints: 600 })
				s.keepPending("exemplars")
			}),
		))

	it("a Reload reads the overlays again, as it does the tile's series", () =>
		run(
			Effect.gen(function* () {
				const asked = { chartPresentation: { exemplars: true }, unit: "duration_s" }
				const scoped = { ...LATENCY, whereClause: 'service.name = "checkout"' }
				const s = yield* Story.make(ViewTile, chartTile(scoped, asked))
				s.props({ ...chartTile(scoped, asked), generation: 1 })
				assert.deepInclude(argsOf(s, "deploys", TileDeploysArgs), { generation: 1 })
				assert.deepInclude(argsOf(s, "exemplars", ExemplarArgs), { generation: 1 })
				s.keepPending("data").keepPending("deploys").keepPending("exemplars")
			}),
		))

	it("a bar tile on one service reads its deploys too", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewTile, chartTile({}, { chartId: "query-builder-bar" }))
				assert.deepInclude(argsOf(s, "deploys", TileDeploysArgs), { serviceName: "checkout" })
				s.keepPending("data").keepPending("deploys")
			}),
		))

	it("the same tile without the setting reads no exemplars", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewTile, chartTile(LATENCY, { unit: "duration_s" }))
				assert.isUndefined(argsOf(s, "exemplars", ExemplarArgs))
				s.keepPending("data")
			}),
		))
})
