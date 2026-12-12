import * as Policy from "@maple/domain/policy"
// BOUNDARY-FILE: Test doubles mirror intentionally untyped external callbacks.
import { describe, it } from "@effect/vitest"
import { TestClock } from "effect/testing"
import {
	Deferred,
	Effect,
	Exit,
	Fiber,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { strict as nodeAssert } from "node:assert"
import { MetricName, OrgId, ServiceName, UserId } from "@maple/domain"
import {
	type QueryBuilderQueryDraftPayload,
	QueryEngineValidationError,
	RawSqlValidationError,
	WarehouseConfigError,
	WarehouseQuotaExceededError,
	WarehouseUpstreamError,
	type TenantContext,
	type WarehouseReadError,
} from "@maple/domain/http"
import {
	baselineWarehouseCapabilities,
	deriveWarehouseCapabilities,
	type WarehouseCapabilities,
} from "@maple/query-engine"
import {
	QueryEngineExecuteRequest,
	type QueryEngineResult,
	type TimeseriesPoint,
} from "@maple/domain/query-engine"
import {
	type AlertEvaluateRequest,
	type QueryTenant,
	makeQueryEngineEvaluate,
	makeQueryEngineExecute,
	withAlertEvaluationScope,
} from "@maple/query-engine/runtime"
import { buildBreakdownQuerySpec, buildTimeseriesQuerySpec } from "@maple/query-engine/query-builder"
import { QuerySpec } from "@maple/domain/query-engine"
import type { SqlQueryOptions } from "@maple/query-engine/profiles"
import type { CompiledQuery, QueryBuilderError } from "@maple/query-engine/ch"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { defined } from "../../testing/defined"

const assert: typeof nodeAssert & {
	isTrue: (value: unknown) => void
	isDefined: (value: unknown) => void
	include: (actual: string, expected: string) => void
} = Object.assign(nodeAssert, {
	isTrue: (value: unknown) => nodeAssert.strictEqual(value, true),
	isDefined: (value: unknown) => nodeAssert.notStrictEqual(value, undefined),
	include: (actual: string, expected: string) => nodeAssert.ok(Str.includes(expected)(actual)),
})

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asServiceName = Schema.decodeUnknownSync(ServiceName)
const asMetricName = Schema.decodeUnknownSync(MetricName)

const tenant: TenantContext = {
	orgId: asOrgId("org_test"),
	userId: asUserId("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const makeTraceTimeseriesRow = (
	overrides: Partial<{
		bucket: string
		groupName: string
		count: number
		avgDuration: number
		p50Duration: number
		p95Duration: number
		p99Duration: number
		errorRate: number
		satisfiedCount: number
		toleratingCount: number
		apdexScore: number
		spanCount: number
		estimatedSpanCount: number
	}> = {},
) => ({
	bucket: "2026-01-01 00:00:00",
	groupName: "checkout",
	count: 0,
	spanCount: 0,
	avgDuration: 0,
	p50Duration: 0,
	p95Duration: 0,
	p99Duration: 0,
	errorRate: 0,
	satisfiedCount: 0,
	toleratingCount: 0,
	apdexScore: 0,
	estimatedSpanCount: 0,
	...overrides,
})

type StubWarehouse = Parameters<typeof makeQueryEngineExecute>[0]
/** Answers every statement the engine issues, raw or compiled, from one function. */
type SqlStub = (
	tenant: QueryTenant,
	sql: string,
	options?: SqlQueryOptions,
) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, WarehouseReadError>

function makeTinybirdStub(
	overrides: Partial<StubWarehouse> & { readonly sqlQuery?: SqlStub } = {},
): StubWarehouse {
	const unexpected = (name: string) => () =>
		Effect.die(new Error(`Unexpected tinybird call in test: ${name}`))
	const sqlQuery: SqlStub = overrides.sqlQuery ?? unexpected("sqlQuery")

	return {
		rawSqlQuery: overrides.rawSqlQuery ?? sqlQuery,
		compiledQuery:
			overrides.compiledQuery ??
			((tenant, compiled, options) =>
				sqlQuery(tenant, compiledQueryOf(compiled).sql, options).pipe(
					Effect.flatMap((rows) => compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie)),
				)),
		compiledQueryWithCapabilities:
			overrides.compiledQueryWithCapabilities ??
			((tenant, compile, options) => {
				const compiled = Effect.runSync(compile(baselineWarehouseCapabilities()))
				return sqlQuery(tenant, compiledQueryOf(compiled).sql, options).pipe(
					Effect.flatMap((rows) => compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie)),
				)
			}),
	}
}

const timeseriesData = (result: QueryEngineResult): ReadonlyArray<TimeseriesPoint> => {
	if (result.kind !== "timeseries") {
		throw new Error(`expected timeseries result, got ${result.kind}`)
	}
	return result.data
}

describe("makeQueryEngineExecute", () => {
	const getFailure = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
		Option.getOrUndefined(Exit.findErrorOption(exit))

	it.effect("executes log timeseries through its canonical definition", () =>
		Effect.gen(function* () {
			let context: string | undefined
			let profile: string | undefined
			let receivedSql = ""
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					compiledQueryWithCapabilities: <Output>(
						_tenant: unknown,
						compile: (
							capabilities: ReturnType<typeof baselineWarehouseCapabilities>,
						) => Effect.Effect<CompiledQuery<Output>, QueryBuilderError>,
						options?: SqlQueryOptions,
					) =>
						compile(baselineWarehouseCapabilities()).pipe(
							Effect.orDie,
							Effect.flatMap((compiled) => {
								receivedSql = compiledQueryOf(compiled).sql
								context = options?.context
								profile = options?.profile
								return compiled
									.decodeRows([makeTraceTimeseriesRow({ count: 7 })])
									.pipe(Effect.orDie)
							}),
						),
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "timeseries",
						source: "logs",
						metric: "count",
						groupBy: ["service"],
						bucketSeconds: 300,
					},
				}),
			)

			assert.strictEqual(context, "logsTimeseries")
			assert.strictEqual(profile, "aggregation")
			assert.include(receivedSql, "OrgId = 'org_test'")
			assert.deepStrictEqual(response.result, {
				kind: "timeseries",
				source: "logs",
				data: [
					{ bucket: "2026-01-01T00:00:00.000Z", series: { checkout: 7 } },
					{ bucket: "2026-01-01T00:05:00.000Z", series: {} },
				],
			})
		}),
	)

	it.effect("executes product-event timeseries and breakdowns through their definitions", () =>
		Effect.gen(function* () {
			const calls: Array<{ context: string | undefined; profile: string | undefined; sql: string }> = []
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant, sql, options) => {
						calls.push({ context: options?.context, profile: options?.profile, sql })
						return Effect.succeed(
							Str.includes("AS bucket")(sql)
								? [
										{
											bucket: "2026-01-01 00:00:00",
											groupName: "signup_completed",
											value: 3,
											eventCount: 5,
										},
									]
								: [{ name: "/pricing", value: 12 }],
						)
					},
				}),
			)

			const series = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "timeseries",
						source: "product_events",
						metric: "persons",
						groupBy: ["event_name"],
						filters: { eventNames: ["signup_completed"], country: "DE" },
						bucketSeconds: 300,
					},
				}),
			)
			assert.deepStrictEqual(series.result, {
				kind: "timeseries",
				source: "product_events",
				data: [
					{ bucket: "2026-01-01T00:00:00.000Z", series: { signup_completed: 3 } },
					{ bucket: "2026-01-01T00:05:00.000Z", series: {} },
				],
			})

			const breakdown = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "breakdown",
						source: "product_events",
						metric: "sessions",
						groupBy: "page_path",
						filters: { hosts: ["maple.dev"] },
						limit: 5,
					},
				}),
			)
			assert.deepStrictEqual(breakdown.result, {
				kind: "breakdown",
				source: "product_events",
				data: [{ name: "/pricing", value: 12 }],
			})

			assert.deepStrictEqual(
				Arr.map(calls, (call) => [call.context, call.profile]),
				[
					["productEventsTimeseries", "aggregation"],
					["productEventsBreakdown", "aggregation"],
				],
			)
			assert.include(defined(calls[0]).sql, "OrgId = 'org_test'")
			assert.include(defined(calls[0]).sql, "session_replays")
			assert.include(defined(calls[1]).sql, "Host IN ('maple.dev')")
		}),
	)

	it.effect("keeps log count execution policy on the definition", () =>
		Effect.gen(function* () {
			let context: string | undefined
			let profile: string | undefined
			let maxBlockSize: number | undefined
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					compiledQueryWithCapabilities: <Output>(
						_tenant: unknown,
						compile: (
							capabilities: ReturnType<typeof baselineWarehouseCapabilities>,
						) => Effect.Effect<CompiledQuery<Output>, QueryBuilderError>,
						options?: SqlQueryOptions,
					) =>
						compile(baselineWarehouseCapabilities()).pipe(
							Effect.orDie,
							Effect.flatMap((compiled) => {
								context = options?.context
								profile = options?.profile
								maxBlockSize = options?.settings?.maxBlockSize
								return compiledQueryOf(compiled)
									.decodeRows([{ total: 42 }])
									.pipe(Effect.orDie)
							}),
						),
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "count",
						source: "logs",
						filters: { search: "timeout" },
					},
				}),
			)

			assert.strictEqual(context, "logsCount")
			assert.strictEqual(profile, "discovery")
			assert.strictEqual(maxBlockSize, 512)
			assert.deepStrictEqual(response.result, {
				kind: "count",
				source: "logs",
				data: { total: 42 },
			})
		}),
	)

	it.effect("runs a builder body filter as a Body search with the capped block size", () =>
		Effect.gen(function* () {
			const calls: Array<{
				context: string | undefined
				sql: string
				maxBlockSize: number | undefined
			}> = []
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant, sql, options) => {
						calls.push({
							context: options?.context,
							sql,
							maxBlockSize: options?.settings?.maxBlockSize,
						})
						return Effect.succeed([])
					},
				}),
			)
			const addOns = { groupBy: false, having: false, orderBy: false, limit: false, legend: false }
			const draft: QueryBuilderQueryDraftPayload = {
				id: "q1",
				name: "A",
				enabled: true,
				hidden: false,
				dataSource: "logs",
				aggregation: "count",
				whereClause: 'body contains "timeout"',
				stepInterval: "",
				orderByDirection: "desc",
				addOns,
				groupBy: [],
				having: "",
				orderBy: "",
				limit: "",
				legend: "",
			}

			const timeseries = buildTimeseriesQuerySpec(draft)
			const breakdown = buildBreakdownQuerySpec({
				...draft,
				addOns: { ...addOns, groupBy: true },
				groupBy: ["service.name"],
			})
			for (const query of [{ ...timeseries.query, bucketSeconds: 300 }, breakdown.query]) {
				yield* execute(
					tenant,
					new QueryEngineExecuteRequest({
						startTime: "2026-01-01 00:00:00",
						endTime: "2026-01-01 00:05:00",
						query: Schema.decodeUnknownSync(QuerySpec)(query),
					}),
				)
			}

			assert.deepStrictEqual(
				Arr.map(calls, (call) => [call.context, call.maxBlockSize]),
				[
					["logsTimeseries", 512],
					["logsBreakdown", 512],
				],
			)
			for (const call of calls) assert.include(call.sql, "Body ILIKE '%timeout%'")
		}),
	)

	// The sidebar's two reads: a failure on the first one is what either returns.
	const traceSidebarStub = (
		failRollup: () => unknown,
		capabilities: WarehouseCapabilities = baselineWarehouseCapabilities(),
	) => {
		const queries: Array<string> = []
		const stub = makeTinybirdStub({
			sqlQuery: (_tenant, sql) => {
				queries.push(sql)
				return Str.includes("trace_facets_hourly")(sql)
					? Effect.fail(failRollup() as WarehouseConfigError)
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
		const execute = makeQueryEngineExecute({
			...stub,
			compiledQueryWithCapabilities: (tenant, compile, options) =>
				stub.compiledQuery(tenant, Effect.runSync(compile(capabilities)), options),
		})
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
				assert.ok(Str.includes("trace_facets_hourly")(defined(queries[0])), kind)
				assert.ok(!Str.includes("trace_facets_hourly")(defined(queries[1])), kind)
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
				const { queries, execute } = traceSidebarStub(
					() => new Error("rollup must not be read"),
					probed,
				)
				const response = yield* execute(tenant, sidebarRequest(kind))

				assert.strictEqual(queries.length, 1, kind)
				assert.ok(!Str.includes("trace_facets_hourly")(defined(queries[0])), kind)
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
			const exit = yield* Effect.exit(execute(tenant, sidebarRequest("facets")))

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(queries.length, 1)
			assert.strictEqual(
				(getFailure(exit) as { _tag?: string } | undefined)?._tag,
				"@maple/http/errors/WarehouseQuotaExceededError",
			)
		}),
	)

	it.effect("fills missing buckets while preserving existing traces values", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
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

	it.effect("preserves traces series when Tinybird buckets are datetime strings", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.succeed([
							makeTraceTimeseriesRow({ count: 2 }),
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
				series: { checkout: 2 },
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
				makeTinybirdStub({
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
				makeTinybirdStub({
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

	it.effect("still refuses a breakdown wider than its own ceiling", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({ sqlQuery: () => Effect.die(new Error("should not be called")) }),
			)
			const exit = yield* Effect.exit(
				execute(
					tenant,
					new QueryEngineExecuteRequest({
						startTime: "2026-08-01 00:00:00",
						endTime: "2026-11-01 00:00:00",
						query: {
							kind: "breakdown",
							source: "traces",
							metric: "count",
							groupBy: "service",
							filters: { serviceName: asServiceName("checkout") },
						},
					}),
				),
			)

			assert.include(
				(getFailure(exit) as { message?: string } | undefined)?.message ?? "",
				"Time range too large",
			)
		}),
	)

	it.effect("rejects timeseries requests that exceed the point budget", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(makeTinybirdStub())
			const request = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:33:21",
				query: {
					kind: "timeseries",
					source: "traces",
					metric: "count",
					bucketSeconds: 1,
				},
			})

			const exit = yield* Effect.exit(execute(tenant, request))
			const failure = getFailure(exit) as { _tag?: string; message?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/QueryEngineValidationError")
			assert.strictEqual(failure?.message, "Timeseries query too expensive")
		}),
	)

	it.effect("rejects invalid traces attribute grouping when attribute key is missing", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(makeTinybirdStub())
			const request = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				query: {
					kind: "timeseries",
					source: "traces",
					metric: "count",
					groupBy: ["attribute"],
				},
			})

			const exit = yield* Effect.exit(execute(tenant, request))
			const failure = getFailure(exit) as { _tag?: string; message?: string } | undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/QueryEngineValidationError")
			assert.strictEqual(failure?.message, "Invalid traces attribute filters")
		}),
	)

	it.effect("forwards http method grouping for traces timeseries", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant: unknown, sql: unknown) => {
						receivedSql = sql as string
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

	it.effect("routes metric-scoped attributeKeys to the raw metric table", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant: unknown, sql: unknown) => {
						receivedSql = sql as string
						return Effect.succeed([{ attributeKey: "region", usageCount: 12 }])
					},
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "attributeKeys",
						source: "metrics",
						metricName: "http.server.duration",
						metricType: "gauge",
					},
				}),
			)

			assert.include(receivedSql ?? "", "metrics_gauge")
			assert.include(receivedSql ?? "", "arrayJoin(mapKeys(metrics_gauge.Attributes))")
			assert.include(receivedSql ?? "", "MetricName = 'http.server.duration'")
			assert.deepStrictEqual(response.result, {
				kind: "attributeKeys",
				source: "metrics",
				data: [{ key: "region", count: 12 }],
			})
		}),
	)

	it.effect("keeps unscoped metrics attributeKeys on the hourly rollup", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant: unknown, sql: unknown) => {
						receivedSql = sql as string
						return Effect.succeed([{ attributeKey: "region", usageCount: 12 }])
					},
				}),
			)

			yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: { kind: "attributeKeys", source: "metrics" },
				}),
			)

			assert.include(receivedSql ?? "", "attribute_keys_hourly")
			assert.include(receivedSql ?? "", "AttributeScope = 'metric'")
		}),
	)

	it.effect("routes metric-scoped attributeValues to the raw metric table", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant: unknown, sql: unknown) => {
						receivedSql = sql as string
						return Effect.succeed([{ attributeValue: "eu-west-1", usageCount: 7 }])
					},
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "attributeValues",
						source: "metrics",
						scope: "metric",
						attributeKey: "region",
						metricName: "http.server.duration",
						metricType: "sum",
					},
				}),
			)

			assert.include(receivedSql ?? "", "metrics_sum")
			assert.include(receivedSql ?? "", "Attributes['region']")
			assert.include(receivedSql ?? "", "MetricName = 'http.server.duration'")
			assert.deepStrictEqual(response.result, {
				kind: "attributeValues",
				source: "metrics",
				data: [{ value: "eu-west-1", count: 7 }],
			})
		}),
	)

	it.effect("maps apdex traces execution and forwards the apdex threshold", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant: unknown, sql: unknown) => {
						receivedSql = sql as string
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

	it.effect("aggregates metrics timeseries into an all series when groupBy=none", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.succeed([
							// The warehouse already combined the series; an ungrouped row has no label.
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "",
								value: 14,
								dataPointCount: 5,
								seriesCount: 2,
							},
						]),
				}),
			)

			const request = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				query: {
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["none"],
					bucketSeconds: 300,
					filters: {
						metricName: asMetricName("request.duration"),
						metricType: "histogram",
					},
				},
			})

			const response = yield* execute(tenant, request)

			assert.deepStrictEqual(response.result, {
				kind: "timeseries",
				source: "metrics",
				data: [
					{
						bucket: "2026-01-01T00:00:00.000Z",
						series: { all: 14 },
					},
					{
						bucket: "2026-01-01T00:05:00.000Z",
						series: {},
					},
				],
			})
		}),
	)

	it.effect("preserves per-service metrics timeseries when groupBy=service", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "api",
								value: 10,
								dataPointCount: 1,
								seriesCount: 1,
							},
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "worker",
								value: 20,
								dataPointCount: 1,
								seriesCount: 1,
							},
						]),
				}),
			)

			const request = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				query: {
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["service"],
					bucketSeconds: 300,
					filters: {
						metricName: asMetricName("cpu.usage"),
						metricType: "gauge",
					},
				},
			})

			const response = yield* execute(tenant, request)

			assert.deepStrictEqual(response.result, {
				kind: "timeseries",
				source: "metrics",
				data: [
					{
						bucket: "2026-01-01T00:00:00.000Z",
						series: { api: 10, worker: 20 },
					},
					{
						bucket: "2026-01-01T00:05:00.000Z",
						series: {},
					},
				],
			})
		}),
	)

	it.effect("enriches opted-in trace-list rows with every service from the paged trace ids", () =>
		Effect.gen(function* () {
			const receivedSql: string[] = []
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant: unknown, sql: unknown) => {
						const query = String(sql)
						receivedSql.push(query)
						if (Str.includes("FROM service_map_spans")(query)) {
							return Effect.succeed([
								{
									traceId: "trace-1",
									services: ["gateway", "checkout", "payments"],
								},
							])
						}

						return Effect.succeed([
							{
								traceId: "trace-1",
								timestamp: "2026-01-01 00:01:00",
								spanId: "span-1",
								parentSpanId: "",
								serviceName: "gateway",
								spanName: "GET /checkout",
								durationMs: 120,
								statusCode: "Ok",
								spanKind: "Server",
								hasError: 0,
								spanAttributes: {},
								resourceAttributes: {},
							},
							{
								traceId: "trace-1",
								timestamp: "2026-01-01 00:02:00",
								spanId: "span-2",
								parentSpanId: "span-1",
								serviceName: "checkout",
								spanName: "charge",
								durationMs: 80,
								statusCode: "Ok",
								spanKind: "Server",
								hasError: 0,
								spanAttributes: {},
								resourceAttributes: {},
							},
							{
								traceId: "trace-2",
								timestamp: "2026-01-01 00:03:00",
								spanId: "span-3",
								parentSpanId: "",
								serviceName: "worker",
								spanName: "job",
								durationMs: 50,
								statusCode: "Ok",
								spanKind: "Internal",
								hasError: 0,
								spanAttributes: {},
								resourceAttributes: {},
							},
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
						kind: "list",
						source: "traces",
						limit: 100,
						columns: ["services"],
						filters: { rootSpansOnly: true },
					},
				}),
			)

			assert.strictEqual(response.result.kind, "list")
			assert.deepStrictEqual(
				Arr.map(response.result.data, (row) => row.services),
				[["gateway", "checkout", "payments"], ["gateway", "checkout", "payments"], ["worker"]],
			)
			assert.strictEqual(receivedSql.length, 2)
			const serviceSql = receivedSql[1] ?? ""
			assert.include(serviceSql, "FROM service_map_spans")
			assert.include(serviceSql, "TraceId IN ('trace-1', 'trace-2')")
			// The page's own span, padded ±1h by the query.
			assert.include(serviceSql, "subtractHours(toDateTime('2026-01-01 00:01:00'), 1)")
			assert.include(serviceSql, "addHours(toDateTime('2026-01-01 00:03:00'), 1)")
		}),
	)

	it.effect("falls back to each row service when trace-list enrichment fails", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant: unknown, sql: unknown) =>
						Str.includes("FROM service_map_spans")(String(sql))
							? Effect.fail(
									new WarehouseUpstreamError({
										pipeName: "traceListServices",
										message: "temporary enrichment failure",
										upstreamStatus: 503,
									}),
								)
							: Effect.succeed([
									{
										traceId: "trace-1",
										timestamp: "2026-01-01 00:01:00",
										spanId: "span-1",
										parentSpanId: "",
										serviceName: "gateway",
										spanName: "GET /checkout",
										durationMs: 120,
										statusCode: "Ok",
										spanKind: "Server",
										hasError: 0,
										spanAttributes: {},
										resourceAttributes: {},
									},
								]),
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "list",
						source: "traces",
						columns: ["services"],
						filters: { rootSpansOnly: true },
					},
				}),
			)

			assert.strictEqual(response.result.kind, "list")
			assert.deepStrictEqual(response.result.data[0]?.services, ["gateway"])
		}),
	)

	it.effect("serves the 1mo preset across a DST change for every kind it feeds", () =>
		Effect.gen(function* () {
			// "1mo" in Europe/Berlin on 2026-11-07: 31 days plus the hour the clocks went back.
			const window = { startTime: "2026-10-07 12:30:00", endTime: "2026-11-07 13:30:00" }
			const queries: ReadonlyArray<QueryEngineExecuteRequest["query"]> = [
				{
					kind: "breakdown",
					source: "traces",
					metric: "count",
					groupBy: "service",
					filters: { serviceName: asServiceName("checkout") },
				},
				{ kind: "facets", source: "traces" },
				{ kind: "stats", source: "traces" },
			]
			for (const query of queries) {
				let called = false
				const execute = makeQueryEngineExecute(
					makeTinybirdStub({
						sqlQuery: () => {
							called = true
							return Effect.succeed([])
						},
					}),
				)
				yield* Effect.exit(execute(tenant, new QueryEngineExecuteRequest({ ...window, query })))
				assert.strictEqual(called, true, query.kind)
			}
		}),
	)

	it.effect("rejects breakdown queries over 24h with no narrowing filter", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: () => Effect.die(new Error("should not be called")),
				}),
			)

			const exit = yield* Effect.exit(
				execute(
					tenant,
					new QueryEngineExecuteRequest({
						startTime: "2026-01-01 00:00:00",
						endTime: "2026-01-05 00:00:00", // 4 days, no filters
						query: {
							kind: "breakdown",
							source: "traces",
							metric: "count",
							groupBy: "service",
						},
					}),
				),
			)

			const failure = getFailure(exit)
			assert.isDefined(failure)
			assert.include(
				(failure as { message?: string })?.message ?? "",
				"Breakdown query too broad without filters",
			)
		}),
	)

	it.effect("runs a product-event breakdown over a quarter with no filter", () =>
		Effect.gen(function* () {
			let sql = ""
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant, issued) => {
						sql = issued
						return Effect.succeed([{ name: "signup_completed", value: 40 }])
					},
				}),
			)
			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-04-01 00:00:00", // 90 days, no filters
					query: {
						kind: "breakdown",
						source: "product_events",
						metric: "users",
						groupBy: "event_name",
					},
				}),
			)
			assert.deepStrictEqual(response.result, {
				kind: "breakdown",
				source: "product_events",
				data: [{ name: "signup_completed", value: 40 }],
			})
			assert.include(sql, "FROM product_events")
		}),
	)

	it.effect("still bounds a product-event breakdown, at 93 days", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({ sqlQuery: () => Effect.die(new Error("should not be called")) }),
			)
			const failure = getFailure(
				yield* Effect.exit(
					execute(
						tenant,
						new QueryEngineExecuteRequest({
							startTime: "2026-01-01 00:00:00",
							endTime: "2026-06-01 00:00:00", // 151 days
							query: {
								kind: "breakdown",
								source: "product_events",
								metric: "count",
								groupBy: "event_name",
							},
						}),
					),
				),
			)
			assert.include((failure as { message?: string })?.message ?? "", "Time range too large")
			assert.include(
				Arr.join((failure as { details?: ReadonlyArray<string> })?.details ?? [], " "),
				"93 days",
			)
		}),
	)

	it.effect("sums a numeric prop by the event's session country", () =>
		Effect.gen(function* () {
			let sql = ""
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: (_tenant, issued) => {
						sql = issued
						return Effect.succeed([{ name: "DE", value: 1280 }])
					},
				}),
			)
			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-08 00:00:00",
					query: {
						kind: "breakdown",
						source: "product_events",
						metric: "sum",
						groupBy: "country",
						filters: { eventNames: ["plan_started"], valueAttributeKey: "amount" },
					},
				}),
			)
			assert.deepStrictEqual(response.result, {
				kind: "breakdown",
				source: "product_events",
				data: [{ name: "DE", value: 1280 }],
			})
			assert.include(sql, "toFloat64OrNull(product_events.Attributes['amount'])")
			assert.include(sql, "max(session_replays.Country)")
		}),
	)

	it.effect("refuses a numeric product-event metric that names no prop", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({ sqlQuery: () => Effect.die(new Error("should not be called")) }),
			)
			const failure = getFailure(
				yield* Effect.exit(
					execute(
						tenant,
						new QueryEngineExecuteRequest({
							startTime: "2026-01-01 00:00:00",
							endTime: "2026-01-02 00:00:00",
							query: { kind: "timeseries", source: "product_events", metric: "avg" },
						}),
					),
				),
			)
			assert.include(
				(failure as { message?: string })?.message ?? "",
				"Invalid product events numeric metric",
			)
		}),
	)

	it.effect("allows breakdown queries over 24h when a serviceName filter is present", () =>
		Effect.gen(function* () {
			let called = false
			const execute = makeQueryEngineExecute(
				makeTinybirdStub({
					sqlQuery: () => {
						called = true
						return Effect.succeed([])
					},
				}),
			)

			yield* Effect.exit(
				execute(
					tenant,
					new QueryEngineExecuteRequest({
						startTime: "2026-01-01 00:00:00",
						endTime: "2026-01-05 00:00:00",
						query: {
							kind: "breakdown",
							source: "traces",
							metric: "count",
							groupBy: "service",
							filters: { serviceName: asServiceName("checkout") },
						},
					}),
				),
			)

			assert.isTrue(called)
		}),
	)
})

describe("raw breakdown span budget", () => {
	const getFailure = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
		Option.getOrUndefined(Exit.findErrorOption(exit))

	// Four days, span-name grouping: not servable from the entry-span rollup.
	const spanNameBreakdown = new QueryEngineExecuteRequest({
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-05 00:00:00",
		query: {
			kind: "breakdown",
			source: "traces",
			metric: "count",
			groupBy: "span_name",
			filters: { serviceName: asServiceName("checkout") },
		},
	})

	const stubWithVolume = (
		volume: Effect.Effect<ReadonlyArray<Record<string, unknown>>, WarehouseUpstreamError>,
	) => {
		const ran: Array<string> = []
		const execute = makeQueryEngineExecute(
			makeTinybirdStub({
				sqlQuery: (_tenant: unknown, sql: unknown) => {
					if (Str.includes("FROM service_usage")(String(sql))) return volume
					ran.push(String(sql))
					return Effect.succeed([])
				},
			}),
		)
		return { execute, ran }
	}

	it.effect("refuses a breakdown whose services hold more spans than the budget, before scanning", () =>
		Effect.gen(function* () {
			// Only checkout counts: the other service is outside the filter. 64-bit
			// sums may arrive as JSON strings.
			const { execute, ran } = stubWithVolume(
				Effect.succeed([
					{
						serviceName: "checkout",
						spanCount: "300000000",
						firstHourSpanCount: "0",
						lastHourSpanCount: "0",
					},
					{
						serviceName: "ingest",
						spanCount: "5000000000",
						firstHourSpanCount: "0",
						lastHourSpanCount: "0",
					},
				]),
			)

			const failure = getFailure(yield* Effect.exit(execute(tenant, spanNameBreakdown)))

			assert.ok(Schema.is(QueryEngineValidationError)(failure))
			assert.include(Arr.join(failure.details, "\n"), "Narrow the time range to 64 hours or less")
			assert.deepStrictEqual(ran, [])
		}),
	)

	it.effect("runs a breakdown whose services fit the budget even when the org does not", () =>
		Effect.gen(function* () {
			const { execute, ran } = stubWithVolume(
				Effect.succeed([
					{
						serviceName: "checkout",
						spanCount: "50000000",
						firstHourSpanCount: "0",
						lastHourSpanCount: "0",
					},
					{
						serviceName: "ingest",
						spanCount: "5000000000",
						firstHourSpanCount: "0",
						lastHourSpanCount: "0",
					},
				]),
			)

			yield* execute(tenant, spanNameBreakdown)

			assert.strictEqual(ran.length, 1)
			assert.include(ran[0] ?? "", "FROM traces")
		}),
	)

	it.effect("runs the breakdown when the span estimate fails", () =>
		Effect.gen(function* () {
			const { execute, ran } = stubWithVolume(
				Effect.fail(
					new WarehouseUpstreamError({
						pipeName: "breakdownSpanEstimate",
						message: "temporary failure",
						upstreamStatus: 503,
					}),
				),
			)

			yield* execute(tenant, spanNameBreakdown)

			assert.strictEqual(ran.length, 1)
		}),
	)
})

describe("makeQueryEngineEvaluate", () => {
	const countRequest: AlertEvaluateRequest = {
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 00:05:00",
		reducer: "sum",
		sampleCountStrategy: "trace_count",
		source: {
			kind: "spec",
			query: { kind: "timeseries", source: "traces", metric: "count", bucketSeconds: 60 },
		},
	}
	const countRows = [
		makeTraceTimeseriesRow({ count: 10, spanCount: 1 }),
		makeTraceTimeseriesRow({ bucket: "2026-01-01 00:01:00", count: 20, spanCount: 2 }),
	]

	it.effect(
		"shares concurrent bucket reads across reducers while retaining their answers and actual sample counts",
		() =>
			Effect.gen(function* () {
				let calls = 0
				const evaluate = makeQueryEngineEvaluate(
					makeTinybirdStub({
						sqlQuery: () =>
							Effect.gen(function* () {
								calls++
								yield* Effect.yieldNow
								return countRows
							}),
					}),
				)
				const results = yield* withAlertEvaluationScope(
					Effect.all(
						[
							evaluate(tenant, countRequest),
							evaluate(
								{ ...tenant },
								{
									...countRequest,
									reducer: "max",
									source: {
										kind: "spec",
										query: {
											bucketSeconds: 60,
											metric: "count",
											source: "traces",
											kind: "timeseries",
										},
									},
								},
							),
						],
						{ concurrency: "unbounded" },
					),
				)
				assert.strictEqual(calls, 1)
				const first = defined(defined(results[0])[0])
				const second = defined(defined(results[1])[0])
				assert.strictEqual(first.value, 30)
				assert.strictEqual(second.value, 20)
				assert.strictEqual(first.sampleCount, 3)
				assert.strictEqual(second.sampleCount, 3)
			}),
	)

	it.effect("isolates invocation caches and leaves ordinary evaluations uncached", () =>
		Effect.gen(function* () {
			let calls = 0
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.sync(() => {
							calls++
							return countRows
						}),
				}),
			)
			const pair = Effect.all([evaluate(tenant, countRequest), evaluate(tenant, countRequest)], {
				concurrency: "unbounded",
			})
			yield* Effect.all([withAlertEvaluationScope(pair), withAlertEvaluationScope(pair)], {
				concurrency: "unbounded",
			})
			assert.strictEqual(calls, 2)
			yield* pair
			assert.strictEqual(calls, 4)
		}),
	)

	it.effect("separates tenants, warehouse instances, windows, and query metrics", () =>
		Effect.gen(function* () {
			let calls = 0
			const sqlQuery = () =>
				Effect.sync(() => {
					calls++
					return countRows
				})
			const evaluate = makeQueryEngineEvaluate(makeTinybirdStub({ sqlQuery }))
			const otherWarehouse = makeQueryEngineEvaluate(makeTinybirdStub({ sqlQuery }))
			yield* withAlertEvaluationScope(
				Effect.gen(function* () {
					yield* evaluate(tenant, countRequest)
					yield* evaluate({ ...tenant, orgId: asOrgId("org_other") }, countRequest)
					yield* otherWarehouse(tenant, countRequest)
					yield* evaluate(tenant, { ...countRequest, endTime: "2026-01-01 00:06:00" })
					yield* evaluate(tenant, {
						...countRequest,
						source: {
							kind: "spec",
							query: {
								kind: "timeseries",
								source: "traces",
								metric: "error_rate",
								bucketSeconds: 60,
							},
						},
					})
				}),
			)
			assert.strictEqual(calls, 5)
		}),
	)

	it.effect("does not retain a failed bucket lookup", () =>
		Effect.gen(function* () {
			let calls = 0
			const failure = new WarehouseUpstreamError({
				message: "temporarily unavailable",
				pipeName: "tracesAlertEval",
				upstreamStatus: 503,
			})
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.suspend(() =>
							++calls === 1 ? Effect.fail(failure) : Effect.succeed(countRows),
						),
				}),
			)
			yield* withAlertEvaluationScope(
				Effect.gen(function* () {
					assert(Exit.isFailure(yield* Effect.exit(evaluate(tenant, countRequest))))
					assert.strictEqual(defined((yield* evaluate(tenant, countRequest))[0]).value, 30)
				}),
			)
			assert.strictEqual(calls, 2)
		}),
	)

	it.effect("retries an interrupted lookup and expires successful results", () =>
		Effect.gen(function* () {
			let calls = 0
			const started = yield* Deferred.make<void>()
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.gen(function* () {
							calls++
							if (calls === 1) {
								yield* Deferred.succeed(started, undefined)
								return yield* Effect.never
							}
							return countRows
						}),
				}),
			)
			yield* withAlertEvaluationScope(
				Effect.gen(function* () {
					const running = yield* evaluate(tenant, countRequest).pipe(
						Effect.forkChild({ startImmediately: true }),
					)
					yield* Deferred.await(started)
					yield* Fiber.interrupt(running)
					assert.strictEqual(defined((yield* evaluate(tenant, countRequest))[0]).value, 30)
					assert.strictEqual(calls, 2)
					yield* evaluate(tenant, countRequest)
					assert.strictEqual(calls, 2)
					yield* TestClock.adjust("91 seconds")
					yield* evaluate(tenant, countRequest)
					assert.strictEqual(calls, 3)
				}),
			)
		}),
	)

	it.effect("bounds retained bucket results within a scheduler invocation", () =>
		Effect.gen(function* () {
			let calls = 0
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.sync(() => {
							calls++
							return countRows
						}),
				}),
			)
			yield* withAlertEvaluationScope(
				Effect.gen(function* () {
					yield* evaluate(tenant, countRequest)
					for (let second = 0; second < 32; second++) {
						yield* evaluate(tenant, {
							...countRequest,
							endTime: `2026-01-01 00:06:${Str.padStart(2, "0")(String(second))}`,
						})
					}
					yield* evaluate(tenant, countRequest)
				}),
			)
			assert.strictEqual(calls, 34)
		}),
	)

	it.effect("does not share potentially volatile raw SQL across reducers", () =>
		Effect.gen(function* () {
			let calls = 0
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					rawSqlQuery: () =>
						Effect.sync(() => {
							calls++
							return [{ value: calls, samples: 1 }]
						}),
				}),
			)
			const request = {
				...countRequest,
				sampleCountStrategy: null,
				source: {
					kind: "raw_sql" as const,
					sql: "SELECT rand() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					windowMinutes: 5,
					intervalMinutes: 1,
				},
			}
			yield* withAlertEvaluationScope(
				Effect.gen(function* () {
					yield* evaluate(tenant, request)
					yield* evaluate(tenant, { ...request, reducer: "max" })
				}),
			)
			assert.strictEqual(calls, 2)
		}),
	)

	// The evaluate path now drives the same dashboard timeseries queries the
	// widget renderer uses, so stub rows always carry `bucket` + `groupName`.
	// Ungrouped alerts collapse to a single-element array with groupKey "all".

	it.effect("evaluates traces error rate alerts from the aggregate path", () =>
		Effect.gen(function* () {
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "all",
								count: 200,
								spanCount: 200,
								avgDuration: 12,
								p50Duration: 10,
								p95Duration: 120,
								p99Duration: 240,
								errorRate: 7.5,
								satisfiedCount: 180,
								toleratingCount: 10,
								apdexScore: 0.925,
								estimatedSpanCount: 200,
							},
						]),
				}),
			)

			const request: AlertEvaluateRequest = {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "trace_count",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "traces",
						metric: "error_rate",
						groupBy: ["none"],
					},
				},
			}

			const response = yield* evaluate(tenant, request)

			assert.strictEqual(response.length, 1)
			assert.strictEqual(response[0]?.groupKey, "all")
			assert.strictEqual(response[0]?.value, 7.5)
			assert.strictEqual(response[0]?.sampleCount, 200)
			assert.strictEqual(response[0]?.hasData, true)
		}),
	)

	it.effect("evaluates traces apdex alerts and returns correct value", () =>
		Effect.gen(function* () {
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "all",
								count: 40,
								spanCount: 40,
								avgDuration: 0,
								p50Duration: 0,
								p95Duration: 0,
								p99Duration: 0,
								errorRate: 0,
								satisfiedCount: 30,
								toleratingCount: 6,
								apdexScore: 0.825,
								estimatedSpanCount: 40,
							},
						]),
				}),
			)

			const response = yield* evaluate(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "trace_count",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "traces",
						metric: "apdex",
						groupBy: ["none"],
						apdexThresholdMs: 350,
					},
				},
			})

			assert.strictEqual(response.length, 1)
			assert.strictEqual(response[0]?.value, 0.825)
			assert.strictEqual(response[0]?.sampleCount, 40)
		}),
	)

	it.effect("evaluates metrics alerts with metric data point sample counts", () =>
		Effect.gen(function* () {
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "",
								value: 18,
								dataPointCount: 5,
								seriesCount: 2,
							},
						]),
				}),
			)

			const response = yield* evaluate(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "metric_data_points",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "metrics",
						metric: "avg",
						groupBy: ["none"],
						filters: {
							metricName: asMetricName("cpu.usage"),
							metricType: "gauge",
						},
					},
				},
			})

			assert.strictEqual(response.length, 1)
			assert.strictEqual(response[0]?.groupKey, "all")
			assert.strictEqual(response[0]?.value, 18)
			assert.strictEqual(response[0]?.sampleCount, 5)
			assert.strictEqual(response[0]?.hasData, true)
		}),
	)

	it.effect("returns hasData=false when the aggregate response has zero samples", () =>
		Effect.gen(function* () {
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () => Effect.succeed([]),
				}),
			)

			const response = yield* evaluate(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "metric_data_points",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "metrics",
						metric: "sum",
						groupBy: ["none"],
						filters: {
							metricName: asMetricName("requests"),
							metricType: "sum",
						},
					},
				},
			})

			assert.strictEqual(response.length, 1)
			assert.strictEqual(response[0]?.groupKey, "all")
			assert.strictEqual(response[0]?.value, null)
			assert.strictEqual(response[0]?.sampleCount, 0)
			assert.strictEqual(response[0]?.hasData, false)
		}),
	)

	it.effect("evaluates logs alerts with log-count sample counts", () =>
		Effect.gen(function* () {
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "all",
								count: 42,
							},
						]),
				}),
			)

			const response = yield* evaluate(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "log_count",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "logs",
						metric: "count",
						groupBy: ["none"],
						filters: {
							serviceName: asServiceName("checkout"),
							severity: "error",
						},
					},
				},
			})

			assert.strictEqual(response.length, 1)
			assert.strictEqual(response[0]?.groupKey, "all")
			assert.strictEqual(response[0]?.value, 42)
			assert.strictEqual(response[0]?.sampleCount, 42)
			assert.strictEqual(response[0]?.hasData, true)
		}),
	)

	it.effect("evaluates grouped logs alerts per service", () =>
		Effect.gen(function* () {
			const evaluate = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "checkout",
								count: 11,
							},
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "billing",
								count: 3,
							},
						]),
				}),
			)

			const response = yield* evaluate(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "log_count",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "logs",
						metric: "count",
						groupBy: ["service"],
						filters: {
							severity: "error",
						},
					},
				},
			})

			assert.deepStrictEqual(response, [
				{
					groupKey: "checkout",
					value: 11,
					sampleCount: 11,
					hasData: true,
				},
				{
					groupKey: "billing",
					value: 3,
					sampleCount: 3,
					hasData: true,
				},
			])
		}),
	)
})

// Raw SQL now flows through the very same `evaluate` as every spec source.
describe("evaluate with a raw_sql source", () => {
	it.effect("translates raw warehouse limits once into the alert validation contract", () =>
		Effect.gen(function* () {
			const evaluateRawSql = makeQueryEngineEvaluate(
				makeTinybirdStub({
					rawSqlQuery: () =>
						Effect.fail(
							new RawSqlValidationError({
								code: "ResourceLimit",
								message: "Raw SQL results may contain at most 5000000 encoded bytes",
							}),
						),
				}),
			)

			const exit = yield* evaluateRawSql(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				source: {
					kind: "raw_sql",
					sql: "SELECT value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					windowMinutes: 5,
					intervalMinutes: 1,
				},
				reducer: "identity",
				sampleCountStrategy: null,
			}).pipe(Effect.exit)
			const failure = Option.getOrUndefined(Exit.findErrorOption(exit)) as
				| { readonly _tag?: string; readonly details?: ReadonlyArray<string> }
				| undefined

			assert.strictEqual(failure?._tag, "@maple/http/errors/QueryEngineValidationError")
			assert.deepStrictEqual(failure?.details, [
				"Raw SQL results may contain at most 5000000 encoded bytes",
			])
		}),
	)

	it.effect("groups raw SQL rows by the `group` column and reduces with the configured reducer", () =>
		Effect.gen(function* () {
			let profile: string | undefined
			let context: string | undefined
			const evaluateRawSql = makeQueryEngineEvaluate(
				makeTinybirdStub({
					rawSqlQuery: (_tenant, _sql, options) => {
						profile = options?.profile
						context = options?.context
						return Effect.succeed([
							{ group: "checkout", value: 10, samples: 4 },
							{ group: "checkout", value: 30, samples: 6 },
							{ group: "payments", value: 5, samples: 2 },
						])
					},
				}),
			)

			const response = yield* evaluateRawSql(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				source: {
					kind: "raw_sql",
					sql: "SELECT group, value FROM otel_traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					windowMinutes: 5,
					intervalMinutes: 1,
				},
				reducer: "max",
				sampleCountStrategy: null,
			})

			const byGroup = Rec.fromEntries(Arr.map(response, (o) => [o.groupKey, o]))
			assert.strictEqual(byGroup.checkout?.value, 30)
			assert.strictEqual(byGroup.checkout?.sampleCount, 10)
			assert.strictEqual(byGroup.checkout?.hasData, true)
			assert.strictEqual(byGroup.payments?.value, 5)
			assert.strictEqual(byGroup.payments?.sampleCount, 2)
			assert.strictEqual(byGroup.payments?.hasData, true)
			assert.strictEqual(profile, "rawAlert")
			assert.strictEqual(context, "alertRawQuery")
		}),
	)

	it.effect("rejects invalid sample counts returned by raw SQL", () =>
		Effect.gen(function* () {
			const evaluateRawSql = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () => Effect.succeed([{ value: 1, samples: -1 }]),
				}),
			)

			const exit = yield* evaluateRawSql(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				source: {
					kind: "raw_sql",
					sql: "SELECT value, samples FROM otel_traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					windowMinutes: 5,
					intervalMinutes: 1,
				},
				reducer: "identity",
				sampleCountStrategy: null,
			}).pipe(Effect.exit)

			assert.isTrue(Exit.isFailure(exit))
			const failure = Option.getOrUndefined(Exit.findErrorOption(exit)) as
				| { details?: readonly string[] }
				| undefined
			assert.deepStrictEqual(failure?.details, [
				"Raw SQL alert samples must be finite and nonnegative.",
			])
		}),
	)

	it.effect("emits a single no-data observation when the query returns no rows", () =>
		Effect.gen(function* () {
			const evaluateRawSql = makeQueryEngineEvaluate(
				makeTinybirdStub({ sqlQuery: () => Effect.succeed([]) }),
			)

			const response = yield* evaluateRawSql(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				source: {
					kind: "raw_sql",
					sql: "SELECT value FROM otel_traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					windowMinutes: 5,
					intervalMinutes: 1,
				},
				reducer: "identity",
				sampleCountStrategy: null,
			})

			assert.deepStrictEqual(response, [
				{ groupKey: "all", value: null, sampleCount: 0, hasData: false },
			])
		}),
	)

	it.effect("fails with a validation error when returned rows omit the value column", () =>
		Effect.gen(function* () {
			const evaluateRawSql = makeQueryEngineEvaluate(
				makeTinybirdStub({
					sqlQuery: () => Effect.succeed([{ bucket: "2026-01-01 00:00:00", errors: 42 }]),
				}),
			)

			const exit = yield* Effect.exit(
				evaluateRawSql(tenant, {
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					source: {
						kind: "raw_sql",
						sql: "SELECT bucket, errors FROM otel_traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
						windowMinutes: 5,
						intervalMinutes: 1,
					},
					reducer: "identity",
					sampleCountStrategy: null,
				}),
			)
			const failure = Option.getOrUndefined(Exit.findErrorOption(exit)) as
				| { _tag?: string; message?: string; details?: readonly string[] }
				| undefined

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(failure?._tag, "@maple/http/errors/QueryEngineValidationError")
			assert.strictEqual(failure?.message, "Invalid raw SQL alert query")
			assert.deepStrictEqual(failure?.details, [
				"Raw SQL alert queries must return a column named value.",
			])
		}),
	)

	it.effect("fails with a validation error when the SQL omits $__orgFilter", () =>
		Effect.gen(function* () {
			const evaluateRawSql = makeQueryEngineEvaluate(
				makeTinybirdStub({ sqlQuery: () => Effect.die(new Error("should not run")) }),
			)

			const exit = yield* Effect.exit(
				evaluateRawSql(tenant, {
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					source: {
						kind: "raw_sql",
						sql: "SELECT value FROM otel_traces",
						windowMinutes: 5,
						intervalMinutes: 1,
					},
					reducer: "identity",
					sampleCountStrategy: null,
				}),
			)

			assert.isTrue(Exit.isFailure(exit))
		}),
	)
})
