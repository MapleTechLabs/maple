import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, String as Str } from "effect"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import {
	WarehouseConfigError,
	WarehouseQuotaExceededError,
	type WarehouseReadError,
} from "@maple/domain/http/warehouse-errors"
import {
	baselineWarehouseCapabilities,
	deriveWarehouseCapabilities,
	type WarehouseCapabilities,
} from "../capabilities"
import { makeQueryEngineExecute } from "./query-engine"
import { tenant, makeWarehouseStub, makeTraceTimeseriesRow, timeseriesData } from "./runtime-test-support"

describe("Trace facets and stats", () => {
	// The sidebar's two reads: a failure on the first one is what either returns.
	const traceSidebarStub = (
		failRollup: () => WarehouseReadError,
		capabilities: WarehouseCapabilities = baselineWarehouseCapabilities(),
	) => {
		const queries: Array<string> = []
		const stub = makeWarehouseStub({
			capabilities,
			sqlQuery: (_tenant, sql) => {
				queries.push(sql)
				return Str.includes("trace_facets_hourly")(sql)
					? Effect.fail(failRollup())
					: Effect.succeed(
							Str.includes("facetType")(sql)
								? [{ name: "api", count: 3, facetType: "service" }]
								: [
										{
											minDurationMs: 1,
											maxDurationMs: 9,
											p50DurationMs: 4,
											p95DurationMs: 8,
										},
									],
						)
			},
		})
		const execute = makeQueryEngineExecute(stub)
		return { queries, execute }
	}
	const sidebarRequest = (kind: "facets" | "stats") => ({
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-08 00:00:00",
		query: { kind, source: "traces" as const },
	})

	it.effect("reads trace_list_mv when the cluster lacks trace_facets_hourly", () =>
		Effect.gen(function* () {
			for (const kind of ["facets", "stats"] as const) {
				const { queries, execute } = traceSidebarStub(
					() =>
						new WarehouseConfigError({
							message: "Unknown table expression identifier 'trace_facets_hourly'",
							pipeName: "tracesFacets",
							clickhouseType: "UNKNOWN_TABLE",
						}),
				)
				const response = yield* execute(tenant, sidebarRequest(kind))

				assert.strictEqual(queries.length, 2, kind)
				assert.ok(Str.includes("trace_facets_hourly")(queries[0] ?? ""), kind)
				assert.ok(!Str.includes("trace_facets_hourly")(queries[1] ?? ""), kind)
				assert.strictEqual(response.result.kind, kind)
			}
		}),
	)

	it.effect("skips trace_facets_hourly up front when the capability probe found it absent", () =>
		Effect.gen(function* () {
			const probed = deriveWarehouseCapabilities({
				indexes: [],
				columns: [{ table: "traces", name: "TraceId" }],
				optionalTables: ["trace_facets_hourly"],
			})
			for (const kind of ["facets", "stats"] as const) {
				const { queries, execute } = traceSidebarStub(() => {
					throw new Error("rollup must not be read")
				}, probed)
				const response = yield* execute(tenant, sidebarRequest(kind))

				assert.strictEqual(queries.length, 1, kind)
				assert.ok(!Str.includes("trace_facets_hourly")(queries[0] ?? ""), kind)
				assert.strictEqual(response.result.kind, kind)
			}
		}),
	)

	it.effect("surfaces a rollup read that failed for another reason instead of rereading raw", () =>
		Effect.gen(function* () {
			const { queries, execute } = traceSidebarStub(
				() =>
					new WarehouseQuotaExceededError({
						message: "Timeout exceeded while reading from table default.trace_facets_hourly",
						pipeName: "tracesFacets",
						setting: "max_execution_time",
					}),
			)
			const failure = yield* Effect.flip(execute(tenant, sidebarRequest("facets")))

			assert.strictEqual(queries.length, 1)
			assert.strictEqual(failure._tag, "@maple/http/errors/WarehouseQuotaExceededError")
		}),
	)
})
describe("Trace timeseries", () => {
	it.effect("fills missing buckets while preserving existing traces values", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: () =>
						Effect.succeed([
							makeTraceTimeseriesRow({ count: 2 }),
							makeTraceTimeseriesRow({ groupName: "__proto__", count: 7 }),
							makeTraceTimeseriesRow({
								bucket: "2026-01-01 00:10:00",
								count: 5,
							}),
						]),
				}),
			)

			const request = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:15:00",
				query: {
					kind: "timeseries",
					source: "traces",
					metric: "count",
					groupBy: ["service"],
					bucketSeconds: 300,
				},
			})

			const response = yield* execute(tenant, request)

			assert.strictEqual(response.result.kind, "timeseries")
			assert.strictEqual(response.result.source, "traces")
			const data = timeseriesData(response.result)
			assert.strictEqual(data.length, 4)
			assert.deepStrictEqual(data[0], {
				bucket: "2026-01-01T00:00:00.000Z",
				series: { checkout: 2, ["__proto__"]: 7 },
			})
			assert.deepStrictEqual(data[1], {
				bucket: "2026-01-01T00:05:00.000Z",
				series: {},
			})
			assert.deepStrictEqual(data[2], {
				bucket: "2026-01-01T00:10:00.000Z",
				series: { checkout: 5 },
			})
			assert.deepStrictEqual(data[3], {
				bucket: "2026-01-01T00:15:00.000Z",
				series: {},
			})
		}),
	)

	it.effect("preserves grouped all-metrics rows in one bucket", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: () =>
						Effect.succeed([
							makeTraceTimeseriesRow({
								groupName: "checkout",
								count: 3,
								p95Duration: 25,
								errorRate: 0.1,
								apdexScore: 0.95,
								estimatedSpanCount: 6,
							}),
							makeTraceTimeseriesRow({
								groupName: "payments",
								count: 7,
								p95Duration: 50,
								errorRate: 0.2,
								apdexScore: 0.9,
								estimatedSpanCount: 14,
							}),
						]),
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "timeseries",
						source: "traces",
						metric: "count",
						allMetrics: true,
						groupBy: ["service"],
						bucketSeconds: 300,
					},
				}),
			)

			assert.strictEqual(response.result.kind, "timeseries")
			const data = timeseriesData(response.result)
			assert.deepStrictEqual(data[0]?.series, {
				"count::checkout": 3,
				"avg_duration::checkout": 0,
				"p50_duration::checkout": 0,
				"p95_duration::checkout": 25,
				"p99_duration::checkout": 0,
				"error_rate::checkout": 0.1,
				"apdex::checkout": 0.95,
				"estimated_span_count::checkout": 6,
				"count::payments": 7,
				"avg_duration::payments": 0,
				"p50_duration::payments": 0,
				"p95_duration::payments": 50,
				"p99_duration::payments": 0,
				"error_rate::payments": 0.2,
				"apdex::payments": 0.9,
				"estimated_span_count::payments": 14,
			})
		}),
	)

	it.effect("serves a timeseries over the service pages' longest presets", () =>
		Effect.gen(function* () {
			let queried = false
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: () =>
						Effect.sync(() => {
							queried = true
							return []
						}),
				}),
			)
			const exit = yield* Effect.exit(
				execute(
					tenant,
					new QueryEngineExecuteRequest({
						startTime: "2025-11-06 00:00:00",
						endTime: "2026-11-07 01:00:00", // "12mo" plus the DST hour
						query: {
							kind: "timeseries",
							source: "traces",
							metric: "count",
							allMetrics: true,
							groupBy: ["service"],
							filters: { rootSpansOnly: true },
							bucketSeconds: 86400,
						},
					}),
				),
			)

			assert.isTrue(Exit.isSuccess(exit))
			assert.isTrue(queried)
		}),
	)

	it.effect("forwards http method grouping for traces timeseries", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql) => {
						receivedSql = sql
						return Effect.succeed([
							makeTraceTimeseriesRow({
								groupName: "GET",
								count: 3,
							}),
						])
					},
				}),
			)

			const request = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				query: {
					kind: "timeseries",
					source: "traces",
					metric: "count",
					groupBy: ["http_method"],
					bucketSeconds: 300,
				},
			})

			const response = yield* execute(tenant, request)

			assert.include(receivedSql ?? "", "http.method")
			assert.deepStrictEqual(response.result, {
				kind: "timeseries",
				source: "traces",
				data: [
					{
						bucket: "2026-01-01T00:00:00.000Z",
						series: { GET: 3 },
					},
					{
						bucket: "2026-01-01T00:05:00.000Z",
						series: {},
					},
				],
			})
		}),
	)

	it.effect("maps apdex traces execution and forwards the apdex threshold", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql) => {
						receivedSql = sql
						return Effect.succeed([
							makeTraceTimeseriesRow({
								count: 20,
								satisfiedCount: 15,
								toleratingCount: 2,
								apdexScore: 0.8,
							}),
						])
					},
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "timeseries",
						source: "traces",
						metric: "apdex",
						groupBy: ["service"],
						bucketSeconds: 300,
						apdexThresholdMs: 300,
					},
				}),
			)

			assert.include(receivedSql ?? "", "300")
			assert.include(receivedSql ?? "", "apdexScore")
			assert.deepStrictEqual(response.result, {
				kind: "timeseries",
				source: "traces",
				data: [
					{
						bucket: "2026-01-01T00:00:00.000Z",
						series: { checkout: 0.8 },
					},
					{
						bucket: "2026-01-01T00:05:00.000Z",
						series: {},
					},
				],
			})
		}),
	)
})
