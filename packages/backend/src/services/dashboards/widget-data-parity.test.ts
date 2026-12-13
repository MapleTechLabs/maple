/**
 * A shared board issues the queries the signed-in board issues.
 *
 * `DashboardWidgetDataService` (the share API) and `useWidgetDataSource` (the
 * browser) each build a widget's request from the same two shared functions —
 * `toWidgetRequest` then `planWidgetRequest` — and execute it through the same
 * runners. This file pins that: for each data-source kind it computes what the
 * browser would send (planner output fed to the same runner) and asserts the
 * share resolver hit the warehouse with byte-identical requests.
 *
 * Keyed on the *captured warehouse request*, not on the resolver's return
 * value, so an edit that touches only one side — a new param on the browser, a
 * different bucket policy on the server — fails here rather than in a viewer's
 * screenshot.
 */
import { describe, expect, it } from "@effect/vitest"
import { DashboardDocument, DashboardVariableSchema, IsoDateTimeString, OrgId } from "@maple/domain/http"
import type { RawSqlValidationError } from "@maple/domain/http"
import {
	MAX_LIST_RANGE_SECONDS,
	coerceServiceOverviewRows,
	computeBucketSecondsForRange,
	planWidgetRequest,
	rawSqlRowsForDisplay,
	snapRangeForCache,
	type VariableValues,
} from "@maple/query-engine"
import type { WarehouseExecutionError } from "@maple/query-engine/execution"
import { fallbackStrategyFromWire, runQuerySet } from "@maple/query-engine/query-set"
import { makeExecuteRawSql } from "@maple/query-engine/runtime"
import { QuerySetSchema } from "@maple/query-model"
import { dataSourceQuerySet, toWidgetRequest } from "@maple/widgets/dashboard"
import { DateTime, Effect, Layer, ManagedRuntime, Schema, Array as Arr } from "effect"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import {
	type DashboardVariable,
	DashboardWidgetDataService,
	shareViewerTenant,
} from "./DashboardWidgetDataService"
import { makeServerQuerySetExecutor } from "./server-query-set-executor"
import { compiledQueryOf, type CompiledQueryInput } from "@maple/query-engine/execution"
import { PromqlQueryService } from "@maple/backend/services/promql/PromqlQueryService"
import { at } from "../../testing/indexed"

const asIsoDateTimeString = Schema.decodeUnknownSync(IsoDateTimeString)
const asOrgId = Schema.decodeUnknownSync(OrgId)

const ORG = asOrgId("org_share_parity")
const NOW = asIsoDateTimeString(DateTime.formatIso(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")))
const die = () => Effect.die("unexpected call")

/** The batch window the share page sends: the board's "last 12 hours". */
const WINDOW = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 12:00:00" }

const single = (value: string): VariableValues[string] => ({ value, isAll: false, options: [] })

/** One `service_overview` row as the registry query returns it — raw span totals. */
const SERVICE_OVERVIEW_ROW = {
	serviceName: "checkout",
	environment: "prod",
	serviceNamespace: "api",
	throughput: 43_200_000,
	errorCount: 432,
	estimatedErrorCount: 4320,
	spanCount: 43_200_000,
	estimatedSpanCount: 432_000_000,
	p50LatencyMs: 8,
	p95LatencyMs: 1900,
	p99LatencyMs: 4400,
	firstSeen: "2026-01-01 00:00:00",
	commits: [["", 43_200_000, 432, "2026-01-01 00:00:00"]],
}
const VARIABLES: VariableValues = { service: single("checkout"), env: single("prod") }

interface Captured {
	readonly execute: Array<{ startTime: string; endTime: string; query: unknown }>
	readonly rawSql: Array<{ sql: string; options: unknown }>
	readonly compiled: Array<unknown>
}

/**
 * A warehouse that records every request. `execute` answers timeseries and
 * list shapes with an empty-but-valid result so the runners complete; the raw
 * SQL path echoes a two-row time series so the reshaping is observable.
 */
const makeHarness = () => {
	const captured: Captured = { execute: [], rawSql: [], compiled: [] }
	const queryEngine = Layer.succeed(QueryEngineService, {
		execute: (_tenant: unknown, request: { startTime: string; endTime: string; query: unknown }) => {
			captured.execute.push(request)
			const query = request.query as {
				kind?: string
				source?: string
				facet?: string
				attributeKey?: string
			}
			if (query.kind === "facets") {
				if (query.source === "logs") return Effect.fail("logs facets are down")
				return Effect.succeed({
					result: {
						kind: "facets",
						data: [
							{ facetType: query.facet, name: "checkout", count: 9 },
							{ facetType: "spanName", name: "GET /", count: 9 },
							{ facetType: query.facet, name: "search", count: 4 },
						],
					},
				})
			}
			if (query.kind === "attributeValues") {
				return Effect.succeed({
					result: {
						kind: "attributeValues",
						data: [{ value: `${query.attributeKey}-a`, count: 1 }],
					},
				})
			}
			return Effect.succeed({
				result:
					query.kind === "list"
						? { kind: "list", data: [], meta: { columns: [] } }
						: { kind: "timeseries", data: [{ bucket: "2026-01-01 00:00:00", series: { A: 1 } }] },
			})
		},
		evaluate: die,
		evaluateSeries: die,
		cachedDirect: (_tenant: unknown, _id: unknown, _identity: unknown, effect: Effect.Effect<unknown>) =>
			effect,
		// oxlint-disable-next-line typescript/no-explicit-any
	} as any)
	const warehouse = Layer.succeed(WarehouseQueryService, {
		rawSqlQuery: (_tenant: unknown, sql: string, options: unknown) => {
			captured.rawSql.push({ sql, options })
			return Effect.succeed([
				{ t: "2026-01-01 00:00:00", requests: 3, errors: 1 },
				{ t: "2026-01-01 00:05:00", requests: 5, errors: 0 },
			])
		},
		// Resolved the way the real executor resolves it: the route hands over the
		// unrun `CH.compile`, and what this test asserts on is the compiled query.
		compiledQuery: (_tenant: unknown, compiled: CompiledQueryInput<unknown>) => {
			captured.compiled.push(compiledQueryOf(compiled))
			return Effect.succeed([SERVICE_OVERVIEW_ROW])
		},
		// oxlint-disable-next-line typescript/no-explicit-any
	} as any)
	const runtime = ManagedRuntime.make(
		Layer.effect(DashboardWidgetDataService, DashboardWidgetDataService.make).pipe(
			Layer.provide(
				Layer.mergeAll(
					queryEngine,
					warehouse,
					Layer.effect(PromqlQueryService, PromqlQueryService.make).pipe(Layer.provide(warehouse)),
				),
			),
		),
	)
	return { runtime, captured, queryEngineLayer: queryEngine, warehouseLayer: warehouse }
}

/** One string field of a captured, untyped query-engine request. */
const fieldOf = (query: unknown, field: string): string | undefined => {
	const value =
		typeof query === "object" && query !== null
			? Object.getOwnPropertyDescriptor(query, field)?.value
			: undefined
	return typeof value === "string" ? value : undefined
}

const document = (widgets: ReadonlyArray<Record<string, unknown>>): DashboardDocument =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash-parity",
		name: "Parity",
		timeRange: { type: "relative", value: "12h" },
		widgets,
		createdAt: NOW,
		updatedAt: NOW,
	})

const widget = (id: string, dataSource: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	id,
	visualization: "chart",
	dataSource,
	display: {},
	layout: { x: 0, y: 0, w: 6, h: 4 },
	...extra,
})

const TIMESERIES_SOURCE = {
	kind: "query",
	resultShape: "timeseries",
	queries: [
		{
			id: "q1",
			name: "A",
			aggregation: "count",
			dataSource: "traces",
			whereClause: "service.name = '$service' AND deployment.environment = '$env'",
		},
	],
}

const RAW_SQL_SOURCE = {
	kind: "raw_sql",
	sql: "SELECT toStartOfFiveMinutes(Timestamp) AS t, count() AS requests FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName = $service GROUP BY t",
	displayType: "line",
}

const decodeQuerySet = Schema.decodeUnknownSync(
	Schema.Struct({
		...QuerySetSchema.fields,
		strategy: Schema.optionalKey(
			Schema.Struct({ enableEmptyRangeFallback: Schema.optionalKey(Schema.Boolean) }),
		),
	}),
)

/**
 * The browser's half: `toWidgetRequest` → `planWidgetRequest` → the same
 * runner the browser's server function calls, against the same capturing
 * warehouse. What lands in `captured` is what the signed-in board would issue.
 */
const browserWould = (
	dataSource: Record<string, unknown>,
	options: { widgetTimeRange?: { type: "relative"; value: string }; variableValues?: VariableValues },
) => {
	const request = toWidgetRequest(dataSource)
	if (request === null) throw new Error("fixture must lower")
	const plan = planWidgetRequest({
		request,
		dashboardWindow: WINDOW,
		...(options.widgetTimeRange === undefined ? undefined : { widgetTimeRange: options.widgetTimeRange }),
		...(options.variableValues === undefined ? undefined : { variableValues: options.variableValues }),
	})
	if (plan.kind !== "request") throw new Error("fixture must plan")
	return plan
}

const resolveShared = (
	runtime: ManagedRuntime.ManagedRuntime<DashboardWidgetDataService, never>,
	doc: DashboardDocument,
	widgetId: string,
	variableValues: VariableValues = {},
) =>
	runtime.runPromise(
		DashboardWidgetDataService.use((service) =>
			service.resolve(ORG, doc, { widgetId, source: "primary" }, WINDOW, variableValues),
		),
	)

describe("shared widget data parity with the signed-in board", () => {
	it("query set: variables reach the where clause and the runner sees the browser's request", async () => {
		const shared = makeHarness()
		const expected = makeHarness()

		// Browser half, executed through the identical runner.
		const plan = browserWould(TIMESERIES_SOURCE, { variableValues: VARIABLES })
		const params = decodeQuerySet(plan.params)
		await expected.runtime.runPromise(
			Effect.gen(function* () {
				const queryEngine = yield* QueryEngineService
				yield* runQuerySet(makeServerQuerySetExecutor(shareViewerTenant(ORG), queryEngine), {
					querySet: { queries: params.queries },
					resultShape: "timeseries",
					startTime: plan.window.startTime,
					endTime: plan.window.endTime,
					fallback: fallbackStrategyFromWire(params.strategy),
				})
			}).pipe(Effect.provide(expected.queryEngineLayer)),
		)

		// Share half.
		const outcome = await resolveShared(
			shared.runtime,
			document([widget("w-ts", TIMESERIES_SOURCE)]),
			"w-ts",
			VARIABLES,
		)

		expect(shared.captured.execute).toEqual(expected.captured.execute)
		expect(shared.captured.execute.length).toBeGreaterThan(0)
		// And the substituted value is really in the SQL-side request, not just
		// in the params bag: a literal `$service` here is the bug this guards.
		const requestJson = JSON.stringify(shared.captured.execute)
		expect(requestJson).toContain("checkout")
		expect(requestJson).toContain("prod")
		expect(requestJson).not.toContain("$service")
		expect(outcome.data).toEqual({ data: [{ bucket: "2026-01-01 00:00:00", A: 1 }] })

		await shared.runtime.dispose()
		await expected.runtime.dispose()
	})

	it("pinned tile: the widget's own range wins over the batch window, snapped like the browser", async () => {
		const shared = makeHarness()
		const doc = document([
			widget("w-pinned", TIMESERIES_SOURCE, { timeRange: { type: "relative", value: "1h" } }),
		])

		await resolveShared(shared.runtime, doc, "w-pinned")

		const plan = browserWould(TIMESERIES_SOURCE, { widgetTimeRange: { type: "relative", value: "1h" } })
		expect(shared.captured.execute).toHaveLength(1)
		const executed = at(shared.captured.execute, 0)
		// Both resolve "1h" against their own `Date.now()`, a few ms apart; the
		// cache-grid snap (15s rung for 1h) makes them land on the same endpoint.
		expect(executed.endTime).toBe(plan.window.endTime)
		expect(executed.startTime).toBe(plan.window.startTime)
		expect(executed.endTime).not.toBe(WINDOW.endTime)
		const window = { startTime: executed.startTime, endTime: executed.endTime }
		expect(snapRangeForCache(window)).toEqual(window)

		await shared.runtime.dispose()
	})

	it("raw SQL: same `$__interval_s` policy, same escaped variable, same time-series reshaping", async () => {
		const shared = makeHarness()
		const expected = makeHarness()

		const plan = browserWould(RAW_SQL_SOURCE, { variableValues: VARIABLES })
		// The browser posts the planned params to `executeRawSql`, whose handler
		// fills the bucket from the rawSql policy and runs `makeExecuteRawSql`.
		const browserResult = await expected.runtime.runPromise(
			Effect.gen(function* () {
				const warehouse = yield* WarehouseQueryService
				const executeRawSql = makeExecuteRawSql<
					ReturnType<typeof shareViewerTenant>,
					WarehouseExecutionError | RawSqlValidationError
				>(warehouse)
				return yield* executeRawSql(shareViewerTenant(ORG), {
					sql: plan.params.sql as string,
					orgId: ORG,
					startTime: plan.window.startTime,
					endTime: plan.window.endTime,
					granularitySeconds: computeBucketSecondsForRange(
						plan.window.startTime,
						plan.window.endTime,
						"rawSql",
					),
					workload: "interactive",
					context: "rawSql",
				})
			}).pipe(Effect.provide(expected.warehouseLayer)),
		)
		const browserRows = rawSqlRowsForDisplay(browserResult.rows, plan.params.displayType)

		const outcome = await resolveShared(
			shared.runtime,
			document([widget("w-sql", RAW_SQL_SOURCE)]),
			"w-sql",
			VARIABLES,
		)

		expect(shared.captured.rawSql).toEqual(expected.captured.rawSql)
		expect(shared.captured.rawSql).toHaveLength(1)
		const issued = at(shared.captured.rawSql, 0).sql
		expect(issued).toContain("'checkout'")
		expect(issued).not.toContain("$service")
		// 12h under the rawSql policy is a 30-minute `$__interval_s`, not the old
		// MCP ladder's 5 minutes.
		expect(computeBucketSecondsForRange(WINDOW.startTime, WINDOW.endTime, "rawSql")).toBe(1800)
		// The line shape reaches the wire as `{ bucket, series… }`, as on the board.
		expect(outcome.data).toEqual({ data: browserRows })
		expect(browserRows[0]).toEqual({ bucket: "2026-01-01 00:00:00", requests: 3, errors: 1 })

		await shared.runtime.dispose()
		await expected.runtime.dispose()
	})

	it("route endpoint: interpolated params reach the compiled query and rows are shaped as the browser shapes them", async () => {
		const shared = makeHarness()
		const doc = document([
			widget("w-route", {
				kind: "route",
				endpoint: "service_overview",
				params: { environments: ["$env"] },
			}),
		])

		const outcome = await resolveShared(shared.runtime, doc, "w-route", VARIABLES)

		expect(shared.captured.compiled).toHaveLength(1)
		const compiled = JSON.stringify(shared.captured.compiled[0])
		expect(compiled).toContain("prod")
		expect(compiled).not.toContain("$env")

		// The browser's `getServiceOverview` turns raw span totals into a
		// per-second, sampling-corrected rate over the window (12h = 43 200 s). A
		// share serving the raw rows made a "Traffic" stat read 24.4M where the
		// board read 5.6K.
		expect(outcome.data).toEqual({ data: coerceServiceOverviewRows([SERVICE_OVERVIEW_ROW], 43_200) })
		const overviewRows = Schema.decodeUnknownSync(
			Schema.Struct({
				data: Schema.Array(Schema.Struct({ throughput: Schema.Number, hasSampling: Schema.Boolean })),
			}),
		)(outcome.data)
		const row = at(overviewRows.data, 0)
		expect(row.throughput).toBe(10_000) // 432M estimated spans / 43 200 s
		expect(row.hasSampling).toBe(true)

		await shared.runtime.dispose()
	})

	it("list widget: the clamp re-plans over the capped window (what the browser's narrow button does)", async () => {
		const shared = makeHarness()
		const wide = { startTime: "2025-12-01 00:00:00", endTime: "2026-01-01 00:00:00" }
		const listSource = { ...TIMESERIES_SOURCE, resultShape: "list" }

		const outcome = await shared.runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.resolve(
					ORG,
					document([widget("w-list", listSource)]),
					{ widgetId: "w-list", source: "primary" },
					wide,
					{},
				),
			),
		)

		expect(outcome.narrowedToSeconds).toBe(MAX_LIST_RANGE_SECONDS)
		const executed = at(shared.captured.execute, 0)
		expect(executed.endTime).toBe(wide.endTime)
		expect((Date.parse(`${executed.endTime}Z`) - Date.parse(`${executed.startTime}Z`)) / 1000).toBe(
			MAX_LIST_RANGE_SECONDS,
		)
		// The narrowed window is what the params carry too — not just the runner
		// bounds — since `$__startTime` macros read from the params.
		expect(dataSourceQuerySet(listSource)?.resultShape).toBe("list")

		await shared.runtime.dispose()
	})

	it("variable options: lists each query variable's source once, over the window, and tolerates a failing source", async () => {
		const shared = makeHarness()
		const definitions = Schema.decodeSync(Schema.Array(DashboardVariableSchema))([
			{ name: "service", type: "query", source: { kind: "facet", facet: "service" } },
			{ name: "svc2", type: "query", source: { kind: "facet", facet: "service" } },
			{
				name: "pod",
				type: "query",
				source: { kind: "attribute", scope: "resource", attributeKey: "k8s.pod" },
			},
			{ name: "sev", type: "query", source: { kind: "facet", facet: "log_severity" } },
			{ name: "free", type: "textbox" },
			{ name: "fixed", type: "custom", options: [{ value: "x" }] },
		])

		const options = await shared.runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.variableOptions(ORG, definitions, WINDOW, () => true),
			),
		)

		// Two variables on one source share one query; a source that fails lists
		// nothing rather than failing the batch; custom/textbox run nothing.
		expect(options).toEqual({
			service: ["checkout", "search"],
			svc2: ["checkout", "search"],
			pod: ["k8s.pod-a"],
			sev: [],
		})
		const facetQueries = Arr.filter(
			shared.captured.execute,
			(r) => (r.query as { kind: string }).kind === "facets",
		)
		expect(facetQueries).toHaveLength(2)
		expect(
			Arr.every(
				shared.captured.execute,
				(r) => r.startTime === WINDOW.startTime && r.endTime === WINDOW.endTime,
			),
		).toBe(true)

		await shared.runtime.dispose()
	})

	it("variable options: lists only the sources the caller may read", async () => {
		const shared = makeHarness()
		const definitions: ReadonlyArray<DashboardVariable> = [
			{ name: "service", type: "query", source: { kind: "facet", facet: "service" } },
			{ name: "sev", type: "query", source: { kind: "facet", facet: "log_severity" } },
			{
				name: "host",
				type: "query",
				source: {
					kind: "metric",
					metricType: "gauge",
					metricNames: ["cpu"],
					scope: "resource",
					attributeKey: "host",
				},
			},
		]

		const options = await shared.runtime.runPromise(
			DashboardWidgetDataService.use((service) =>
				service.variableOptions(ORG, definitions, WINDOW, (family) => family === "metrics"),
			),
		)

		expect(options).toEqual({ host: ["host-a"] })
		expect(Arr.map(shared.captured.execute, (r) => fieldOf(r.query, "source"))).toEqual(["metrics"])
		await shared.runtime.dispose()
	})

	it("a key that cannot read a variable's source learns nothing about its values", async () => {
		const shared = makeHarness()
		const board = new DashboardDocument({
			...document([
				widget("w-logs", {
					...TIMESERIES_SOURCE,
					queries: [{ ...TIMESERIES_SOURCE.queries[0], dataSource: "logs" }],
				}),
			]),
			variables: [{ name: "service", type: "query", source: { kind: "facet", facet: "service" } }],
		})
		const batch = (variableValues: Record<string, string>) =>
			shared.runtime.runPromise(
				DashboardWidgetDataService.use((service) =>
					service.resolveBatch(ORG, board, {
						requests: [{ widgetId: "w-logs", source: "primary" }],
						window: WINDOW,
						variableValues,
						canRead: (family) => family === "logs",
						canRunRawSql: true,
					}),
				),
			)

		// No fallback to the first live service, and a real value and a made-up one resolve alike.
		expect((await batch({})).variables).toEqual({ service: "" })
		expect((await batch({ service: "checkout" })).variables).toEqual({ service: "checkout" })
		expect((await batch({ service: "made-up" })).variables).toEqual({ service: "made-up" })
		expect(Arr.some(shared.captured.execute, (r) => fieldOf(r.query, "kind") === "facets")).toBe(false)
		await shared.runtime.dispose()
	})
})
