import { describe, expect, it } from "@effect/vitest"
import { DashboardDocument, IsoDateTimeString, OrgId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { MAX_LIST_RANGE_SECONDS } from "@maple/query-engine"
import { DateTime, Effect, Layer, ManagedRuntime, Schema, Array as Arr, Option } from "effect"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { DashboardWidgetDataService } from "./DashboardWidgetDataService"
import { at } from "@maple/backend-testing/indexed"

const asIsoDateTimeString = Schema.decodeUnknownSync(IsoDateTimeString)
const asOrgId = Schema.decodeUnknownSync(OrgId)
const asDashboardDocument = Schema.decodeUnknownSync(DashboardDocument)

const ORG = asOrgId("org_share_widgets")
const NOW = asIsoDateTimeString(DateTime.formatIso(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")))

const die = () => Effect.die("unexpected call")

/**
 * Records the window every executed query actually ran over, which is how the
 * clamp is asserted: the point is not that the resolver *reports* narrowing but
 * that the SQL it issued was narrowed.
 */
const makeHarness = (
	// Error channel is `unknown`, not `never`: a stub that fails is how the
	// execution-failure mapping is asserted, and pinning this to `never` forces
	// the caller into a cast at exactly the point the test is about.
	execute: (request: {
		startTime: string
		endTime: string
		query: unknown
	}) => Effect.Effect<unknown, unknown>,
) => {
	const windows: Array<{ startTime: string; endTime: string }> = []
	const queries: Array<unknown> = []
	const queryEngine = Layer.succeed(QueryEngineService, {
		execute: (_tenant: unknown, request: { startTime: string; endTime: string; query: unknown }) => {
			windows.push({ startTime: request.startTime, endTime: request.endTime })
			queries.push(request.query)
			return execute(request).pipe(Effect.map((result) => ({ result })))
		},
		evaluate: die,
		evaluateSeries: die,
		cachedDirect: die,
		// oxlint-disable-next-line typescript/no-explicit-any
	} as any)

	const rawSql: Array<string> = []
	const warehouse = Layer.succeed(WarehouseQueryService, {
		rawSqlQuery: (_tenant: unknown, sql: string) => {
			rawSql.push(sql)
			return Effect.succeed([{ value: 1 }])
		},
		// oxlint-disable-next-line typescript/no-explicit-any
	} as any)

	const runtime = ManagedRuntime.make(
		Layer.effect(DashboardWidgetDataService, DashboardWidgetDataService.make).pipe(
			Layer.provide(
				Layer.mergeAll(
					queryEngine,
					warehouse,
					// The real engine: selector-free PromQL evaluates without the warehouse.
					Layer.effect(PromqlQueryService, PromqlQueryService.make).pipe(Layer.provide(warehouse)),
				),
			),
		),
	)
	return { runtime, windows, rawSql, queries }
}

const document = (
	widgets: ReadonlyArray<Record<string, unknown>>,
	variables?: ReadonlyArray<Record<string, unknown>>,
): DashboardDocument =>
	asDashboardDocument({
		id: "dash-share",
		name: "Shared",
		timeRange: { type: "relative", value: "12h" },
		widgets,
		...Option.match(Option.fromUndefinedOr(variables), {
			onNone: () => undefined,
			onSome: (variables) => ({ variables }),
		}),
		createdAt: NOW,
		updatedAt: NOW,
	})

const widget = (id: string, dataSource: Record<string, unknown>) => ({
	id,
	visualization: "stat",
	dataSource,
	display: {},
	layout: { x: 0, y: 0, w: 3, h: 4 },
})

const WINDOW = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-31 00:00:00" }

describe("DashboardWidgetDataService", () => {
	it("clamps a list widget's window before issuing the query", async () => {
		const { runtime, windows } = makeHarness(() =>
			Effect.succeed({ kind: "list", data: [], meta: { columns: [] } }),
		)

		const outcome = await runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.resolve(
					ORG,
					document([
						widget("w-list", {
							kind: "query",
							resultShape: "list",
							queries: [{ id: "q1", name: "A", aggregation: "count", dataSource: "traces" }],
						}),
					]),
					{ widgetId: "w-list", source: "primary" },
					// 30 days, well past the raw-row list ceiling.
					WINDOW,
					{},
				),
			),
		)

		expect(outcome.narrowedToSeconds).toBe(MAX_LIST_RANGE_SECONDS)

		// The clamp has to reach the SQL, not just the response envelope — a
		// resolver that reported narrowing while still scanning 30 days would be
		// the exact bug this asserts against.
		expect(windows.length).toBeGreaterThan(0)
		const executed = at(windows, 0)
		const spanSeconds = (Date.parse(`${executed.endTime}Z`) - Date.parse(`${executed.startTime}Z`)) / 1000
		expect(spanSeconds).toBe(MAX_LIST_RANGE_SECONDS)
		expect(executed.endTime).toBe(WINDOW.endTime)

		await runtime.dispose()
	})
})

describe("DashboardWidgetDataService.resolveBatch", () => {
	const BATCH_WINDOW = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 01:00:00" }

	const timeseries = () =>
		Effect.succeed({ kind: "timeseries", data: [{ bucket: "2026-01-01 00:00:00", series: { A: 1 } }] })

	const routeWidget = (id: string, endpoint: string) => widget(id, { kind: "route", endpoint, params: {} })
	const UNSUPPORTED = {
		ok: false,
		reason: "unsupported",
		message: "This widget type can't be read outside the dashboard yet.",
	}

	it.each([
		["a key without traces:read", (family: string) => family === "logs"],
		["a full key", () => true],
	])("refuses a route with no server plan as unsupported for %s", async (_label, canRead) => {
		const { runtime, windows } = makeHarness(timeseries)

		const { results } = await runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.resolveBatch(ORG, document([routeWidget("w-traces", "list_traces")]), {
					requests: [{ widgetId: "w-traces", source: "primary" }],
					window: BATCH_WINDOW,
					variableValues: {},
					canRead,
					canRunRawSql: true,
				}),
			),
		)

		// No scope can make this widget readable, so a missing scope is not the answer.
		expect(results).toEqual([{ widgetId: "w-traces", ...UNSUPPORTED }])
		expect(windows).toHaveLength(0)
		await runtime.dispose()
	})

	it("refuses a servable traces route for a key without traces:read", async () => {
		const { runtime, windows } = makeHarness(timeseries)

		const { results } = await runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.resolveBatch(ORG, document([routeWidget("w-overview", "service_overview")]), {
					requests: [{ widgetId: "w-overview", source: "primary" }],
					window: BATCH_WINDOW,
					variableValues: {},
					canRead: (family) => family === "logs",
					canRunRawSql: true,
				}),
			),
		)

		expect(results).toEqual([
			{
				widgetId: "w-overview",
				ok: false,
				reason: "unsupported",
				message: 'This widget requires the "traces:read" scope.',
			},
		])
		expect(windows).toHaveLength(0)
		await runtime.dispose()
	})

	const querySetWidget = (kind: string) =>
		widget("w-query", {
			kind: "query",
			resultShape: kind,
			queries: [
				{
					id: "q1",
					name: "A",
					aggregation: "count",
					dataSource: "traces",
					addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
					groupBy: ["service.name"],
				},
			],
		})

	const readQuerySet = (kind: string, execute: () => Effect.Effect<unknown, unknown>) =>
		Effect.gen(function* () {
			const { runtime } = makeHarness(execute)
			const { results } = yield* Effect.promise(() =>
				runtime.runPromise(
					DashboardWidgetDataService.use((service) =>
						service.resolveBatch(ORG, document([querySetWidget(kind)]), {
							requests: [{ widgetId: "w-query", source: "primary" }],
							window: BATCH_WINDOW,
							variableValues: {},
							canRead: () => true,
							canRunRawSql: true,
						}),
					),
				),
			)
			yield* Effect.promise(() => runtime.dispose())
			return at(results, 0)
		})

	it.effect.each(["breakdown", "timeseries"])("answers a %s with no rows as an empty tile", (kind) =>
		Effect.gen(function* () {
			const outcome = yield* readQuerySet(kind, () => Effect.succeed({ kind, data: [] }))
			expect(outcome).toEqual({ widgetId: "w-query", ok: true, data: { data: [] } })
		}),
	)

	it.effect.each(["breakdown", "timeseries"])("still fails a %s whose query failed", (kind) =>
		Effect.gen(function* () {
			const outcome = yield* readQuerySet(kind, () => Effect.fail("warehouse is down"))
			expect(outcome).toMatchObject({ widgetId: "w-query", ok: false, reason: "failed" })
		}),
	)

	const RAW_SQL = "SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"
	const ALL_SCOPES_MESSAGE = 'This widget requires the "traces:read", "metrics:read" scopes.'

	// v1, MCP and imports accept a route-shaped raw SQL source, so it must be gated like the explicit one.
	it.each([
		["route-shaped", { kind: "route", endpoint: "raw_sql_chart", params: { sql: RAW_SQL } }],
		["explicit", { kind: "raw_sql", sql: RAW_SQL }],
	])("refuses %s raw SQL to a logs-only key without running it", async (_label, dataSource) => {
		const { runtime, rawSql } = makeHarness(timeseries)

		const { results } = await runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.resolveBatch(ORG, document([widget("w-sql", dataSource)]), {
					requests: [{ widgetId: "w-sql", source: "primary" }],
					window: BATCH_WINDOW,
					variableValues: {},
					canRead: (family) => family === "logs",
					canRunRawSql: true,
				}),
			),
		)

		expect(results).toEqual([
			{ widgetId: "w-sql", ok: false, reason: "unsupported", message: ALL_SCOPES_MESSAGE },
		])
		expect(rawSql).toHaveLength(0)
		await runtime.dispose()
	})

	it.each([
		["route-shaped", { kind: "route", endpoint: "raw_sql_chart", params: { sql: RAW_SQL } }],
		["explicit", { kind: "raw_sql", sql: RAW_SQL }],
	])("refuses %s raw SQL when canRunRawSql is false without running it", async (_label, dataSource) => {
		const { runtime, rawSql } = makeHarness(timeseries)

		const { results } = await runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.resolveBatch(ORG, document([widget("w-sql", dataSource)]), {
					requests: [{ widgetId: "w-sql", source: "primary" }],
					window: BATCH_WINDOW,
					variableValues: {},
					canRead: () => true,
					canRunRawSql: false,
				}),
			),
		)

		expect(results).toEqual([
			{
				widgetId: "w-sql",
				ok: false,
				reason: "unsupported",
				message: Policy.denialFor("query:sql").message,
			},
		])
		expect(rawSql).toHaveLength(0)
		await runtime.dispose()
	})

	it.each([
		["route-shaped", { kind: "route", endpoint: "raw_sql_chart", params: { sql: RAW_SQL } }],
		["explicit", { kind: "raw_sql", sql: RAW_SQL }],
	])("runs %s raw SQL for a full key", async (_label, dataSource) => {
		const { runtime, rawSql } = makeHarness(timeseries)

		const { results } = await runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.resolveBatch(ORG, document([widget("w-sql", dataSource)]), {
					requests: [{ widgetId: "w-sql", source: "primary" }],
					window: BATCH_WINDOW,
					variableValues: {},
					canRead: () => true,
					canRunRawSql: true,
				}),
			),
		)

		expect(results[0]).toMatchObject({ widgetId: "w-sql", ok: true })
		expect(rawSql).toHaveLength(1)
		await runtime.dispose()
	})

	it("refuses an endpoint named after an Object prototype key as unsupported", async () => {
		{
			const { runtime, windows } = makeHarness(timeseries)

			const { results } = await runtime.runPromise(
				DashboardWidgetDataService.use((service) =>
					service.resolveBatch(ORG, document([routeWidget("w-proto", "constructor")]), {
						requests: [{ widgetId: "w-proto", source: "primary" }],
						window: BATCH_WINDOW,
						variableValues: {},
						canRead: () => true,
						canRunRawSql: true,
					}),
				),
			)

			expect(results).toEqual([{ widgetId: "w-proto", ...UNSUPPORTED }])
			expect(windows).toHaveLength(0)
			await runtime.dispose()
		}
		{
			// keeps a board's pinned filter when a live variable option carries a quote
			// The first listed span name is the variable's value: a truncated SQL statement with one quote.
			const { runtime, queries } = makeHarness((request) => {
				const query = request.query as { kind?: string; facet?: string }
				return query.kind === "facets"
					? Effect.succeed({
							kind: "facets",
							data: [{ facetType: query.facet, name: 'SELECT "users', count: 3 }],
						})
					: timeseries()
			})
			const pinned = widget("w-pinned", {
				kind: "query",
				resultShape: "timeseries",
				queries: [
					{
						id: "q1",
						name: "A",
						aggregation: "count",
						dataSource: "traces",
						whereClause: 'span.name = "$span" AND service.name = "frontend"',
					},
				],
			})
			const board = document(
				[pinned],
				[{ name: "span", type: "query", source: { kind: "facet", facet: "span_name" } }],
			)

			const { results } = await runtime.runPromise(
				DashboardWidgetDataService.use((service) =>
					service.resolveBatch(ORG, board, {
						requests: [{ widgetId: "w-pinned", source: "primary" }],
						window: BATCH_WINDOW,
						variableValues: {},
						canRead: () => true,
						canRunRawSql: true,
					}),
				),
			)

			expect(results[0]).toMatchObject({ widgetId: "w-pinned", ok: true })
			const executed = JSON.stringify(
				Arr.filter(queries, (query) => (query as { kind?: string }).kind !== "facets"),
			)
			// The pinned clause survives, and the span clause stays an unresolved reference that matches nothing.
			expect(executed).toContain("frontend")
			expect(executed).toContain("$span")
			expect(executed).not.toContain("users")
			await runtime.dispose()
		}
	})
})

describe("DashboardWidgetDataService with a promql widget", () => {
	const HOUR = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 01:00:00" }
	const promqlWidget = (id: string, source: Record<string, unknown>, visualization = "chart") => ({
		...widget(id, { kind: "promql", ...source }),
		visualization,
	})

	it("is gated on the metrics scope only", async () => {
		const { runtime } = makeHarness(die)
		const batch = (canRead: (family: "traces" | "logs" | "metrics") => boolean) =>
			runtime.runPromise(
				DashboardWidgetDataService.use((service) =>
					service.resolveBatch(ORG, document([promqlWidget("w", { query: "vector(1)" }, "stat")]), {
						requests: [{ widgetId: "w", source: "primary" }],
						window: HOUR,
						variableValues: {},
						canRead,
						canRunRawSql: true,
					}),
				),
			)
		const metricsOnly = await batch((family) => family === "metrics")
		expect(metricsOnly.results[0]).toMatchObject({ widgetId: "w", ok: true })
		const tracesOnly = await batch((family) => family === "traces")
		expect(tracesOnly.results[0]).toMatchObject({
			ok: false,
			message: 'This widget requires the "metrics:read" scope.',
		})
		await runtime.dispose()
	})
})
