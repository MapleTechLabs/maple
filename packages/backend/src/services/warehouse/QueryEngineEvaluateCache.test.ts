import * as Policy from "@maple/domain/policy"
import { describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Option, Ref, Schema, Array as Arr } from "effect"
import { strict as assert } from "node:assert"
import { makeRecordingTracer, spansNamed } from "@maple/backend/testing/recording-tracer"
import { OrgId, UserId } from "@maple/domain"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { type QueryEngineEvaluateRequest } from "@maple/domain/query-engine"
import {
	makeQueryEngineEvaluate,
	makeQueryEngineEvaluateSeries,
	withAlertEvaluationScope,
	type AlertEvaluateRequest,
} from "@maple/query-engine/runtime"
import { CurrentDataScope } from "./data-scope"
import { QueryEngineService } from "./QueryEngineService"
import {
	WarehouseQueryService,
	type WarehouseQueryServiceApi,
} from "@maple/backend/services/warehouse/WarehouseQueryService"
import { BucketCacheService } from "@maple/query-engine/caching"
import { EdgeCacheService, type EdgeCacheServiceApi } from "@maple/cache"
import { traceCacheTtlSeconds } from "@maple/backend/services/warehouse/trace-detail-cache"
import { compiledQueryOf } from "@maple/query-engine/execution"
import type { TenantContext } from "@maple/domain/http"
import type { WarehouseCompiledQueryError } from "@maple/query-engine/execution"
import {
	fakeCompiledQuery,
	makeWarehouseServiceStub,
	resolveFakeQuery,
} from "../../testing/warehouse-test-support"

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

const tenant: TenantContext = {
	orgId: asOrgId("org_test"),
	userId: asUserId("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const traceRow = (
	overrides: Partial<{
		bucket: string
		groupName: string
		count: number
		avgDuration: number
		p50Duration: number
		p95Duration: number
		p99Duration: number
		errorRate: number
		apdexScore: number
		spanCount: number
		estimatedSpanCount: number
	}> = {},
) => ({
	bucket: "2026-01-01 00:00:00",
	groupName: "all",
	count: 0,
	// The sample-count columns follow `count` unless overridden — the reducers
	// read them, so leaving them at 0 makes every fixture "no data".
	spanCount: overrides.count ?? 0,
	estimatedSpanCount: overrides.count ?? 0,
	avgDuration: 0,
	p50Duration: 0,
	p95Duration: 0,
	p99Duration: 0,
	errorRate: 0,
	satisfiedCount: 0,
	toleratingCount: 0,
	apdexScore: 0,
	...overrides,
})

// Three buckets within [00:00, 00:15) at the 5-min grid, counts 2/3/5.
const COUNT_ROWS = [
	traceRow({ bucket: "2026-01-01 00:00:00", count: 2 }),
	traceRow({ bucket: "2026-01-01 00:05:00", count: 3 }),
	traceRow({ bucket: "2026-01-01 00:10:00", count: 5 }),
]

const countRequest = (reducer: QueryEngineEvaluateRequest["reducer"]) =>
	({
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 00:15:00",
		source: {
			kind: "spec",
			query: { kind: "timeseries", source: "traces", metric: "count", bucketSeconds: 300 },
		},
		reducer,
		sampleCountStrategy: "trace_count",
	}) satisfies AlertEvaluateRequest

const evalStub = (rows: ReadonlyArray<Record<string, unknown>>) =>
	({
		rawSqlQuery: () => Effect.die(new Error("rawSqlQuery is not used by evaluate cache tests")),
		compiledQuery: (_tenant, compiled) => compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie),
		compiledQueryWithCapabilities: (_tenant, compile) =>
			Effect.runSync(compile(baselineWarehouseCapabilities())).decodeRows(rows).pipe(Effect.orDie),
	}) satisfies Parameters<typeof makeQueryEngineEvaluate>[0]

describe("makeQueryEngineEvaluate (shared alert-lowering core)", () => {
	it.effect("reduces per-bucket values with sum and sums sample counts", () =>
		Effect.gen(function* () {
			const result = yield* makeQueryEngineEvaluate(evalStub(COUNT_ROWS))(tenant, countRequest("sum"))
			assert.deepStrictEqual(result, [{ groupKey: "all", value: 10, sampleCount: 10, hasData: true }])
		}),
	)

	it.effect("reduces with avg over the populated buckets", () =>
		Effect.gen(function* () {
			const result = yield* makeQueryEngineEvaluate(evalStub(COUNT_ROWS))(tenant, countRequest("avg"))
			assert.deepStrictEqual(result, [
				{ groupKey: "all", value: (2 + 3 + 5) / 3, sampleCount: 10, hasData: true },
			])
		}),
	)

	it.effect("keeps groups separate", () =>
		Effect.gen(function* () {
			const rows = [
				traceRow({ bucket: "2026-01-01 00:00:00", groupName: "a", count: 2 }),
				traceRow({ bucket: "2026-01-01 00:00:00", groupName: "b", count: 3 }),
				traceRow({ bucket: "2026-01-01 00:05:00", groupName: "a", count: 4 }),
			]
			const req = countRequest("sum")
			const result = yield* makeQueryEngineEvaluate(evalStub(rows))(tenant, {
				...req,
				source: { kind: "spec", query: { ...req.source.query, groupBy: ["service"] } },
			})
			assert.deepStrictEqual(result, [
				{ groupKey: "a", value: 6, sampleCount: 6, hasData: true },
				{ groupKey: "b", value: 3, sampleCount: 3, hasData: true },
			])
		}),
	)

	it.effect("emits a single no-data observation when there are no rows", () =>
		Effect.gen(function* () {
			const result = yield* makeQueryEngineEvaluate(evalStub([]))(tenant, countRequest("sum"))
			assert.deepStrictEqual(result, [{ groupKey: "all", value: null, sampleCount: 0, hasData: false }])
		}),
	)
})

describe("makeQueryEngineEvaluateSeries (per-bucket preview core)", () => {
	it.effect("returns one observation per bucket that evaluate reduces to the same scalar", () =>
		Effect.gen(function* () {
			const series = yield* makeQueryEngineEvaluateSeries(evalStub(COUNT_ROWS))(
				tenant,
				countRequest("sum"),
			)
			assert.deepStrictEqual(series, [
				{ bucket: "2026-01-01T00:00:00.000Z", groupKey: "all", value: 2, sampleCount: 2 },
				{ bucket: "2026-01-01T00:05:00.000Z", groupKey: "all", value: 3, sampleCount: 3 },
				{ bucket: "2026-01-01T00:10:00.000Z", groupKey: "all", value: 5, sampleCount: 5 },
			])

			// The reduced evaluate path must agree with the sum of the series.
			const reduced = yield* makeQueryEngineEvaluate(evalStub(COUNT_ROWS))(tenant, countRequest("sum"))
			const total = Arr.reduce(series, 0, (sum, obs) => sum + (obs.value ?? 0))
			assert.equal(reduced[0]?.value, total)
		}),
	)

	it.effect("keeps groups separate with per-bucket granularity", () =>
		Effect.gen(function* () {
			const rows = [
				traceRow({ bucket: "2026-01-01 00:00:00", groupName: "a", count: 2 }),
				traceRow({ bucket: "2026-01-01 00:00:00", groupName: "b", count: 3 }),
				traceRow({ bucket: "2026-01-01 00:05:00", groupName: "a", count: 4 }),
			]
			const req = countRequest("sum")
			const series = yield* makeQueryEngineEvaluateSeries(evalStub(rows))(tenant, {
				...req,
				source: { kind: "spec", query: { ...req.source.query, groupBy: ["service"] } },
			})
			assert.deepStrictEqual(series, [
				{ bucket: "2026-01-01T00:00:00.000Z", groupKey: "a", value: 2, sampleCount: 2 },
				{ bucket: "2026-01-01T00:00:00.000Z", groupKey: "b", value: 3, sampleCount: 3 },
				{ bucket: "2026-01-01T00:05:00.000Z", groupKey: "a", value: 4, sampleCount: 4 },
			])
		}),
	)

	it.effect("returns an empty series when there are no rows", () =>
		Effect.gen(function* () {
			const series = yield* makeQueryEngineEvaluateSeries(evalStub([]))(tenant, countRequest("sum"))
			assert.deepStrictEqual(series, [])
		}),
	)
})

const rawStub = (rows: ReadonlyArray<Record<string, unknown>>) =>
	({
		rawSqlQuery: () => Effect.succeed(rows),
		compiledQuery: () => Effect.die(new Error("compiledQuery is not used by raw SQL tests")),
		compiledQueryWithCapabilities: () =>
			Effect.die(new Error("compiledQueryWithCapabilities is not used by raw SQL tests")),
	}) satisfies Parameters<typeof makeQueryEngineEvaluate>[0]

const rawRequest = (reducer: QueryEngineEvaluateRequest["reducer"]): AlertEvaluateRequest => ({
	startTime: "2026-01-01 00:00:00",
	endTime: "2026-01-01 00:15:00",
	source: {
		kind: "raw_sql",
		sql: "SELECT $__timeGroup(Timestamp) AS bucket, count() AS value FROM Logs WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY bucket",
		windowMinutes: 5,
		intervalMinutes: 1,
	},
	reducer,
	sampleCountStrategy: null,
})

// Raw SQL goes through the very same `evaluate` as every spec source — there is
// no separate entry point to test.
describe("evaluate with a raw_sql source", () => {
	it.effect("reduces bucketed rows exactly like the spec sources do", () =>
		Effect.gen(function* () {
			// Same 2/3/5 shape as COUNT_ROWS, so the reduced result must match
			// the trace built-in's byte for byte.
			const rows = [
				{ bucket: "2026-01-01 00:00:00", value: 2, samples: 2 },
				{ bucket: "2026-01-01 00:05:00", value: 3, samples: 3 },
				{ bucket: "2026-01-01 00:10:00", value: 5, samples: 5 },
			]
			const raw = yield* makeQueryEngineEvaluate(rawStub(rows))(tenant, rawRequest("sum"))
			const spec = yield* makeQueryEngineEvaluate(evalStub(COUNT_ROWS))(tenant, countRequest("sum"))
			assert.deepStrictEqual(raw, spec)
		}),
	)

	it.effect("collapses an unbucketed query into one synthetic bucket", () =>
		Effect.gen(function* () {
			const raw = yield* makeQueryEngineEvaluate(rawStub([{ value: 10, samples: 10 }]))(
				tenant,
				rawRequest("sum"),
			)
			assert.deepStrictEqual(raw, [{ groupKey: "all", value: 10, sampleCount: 10, hasData: true }])
		}),
	)

	it.effect("treats a null value as no data rather than a missing scalar", () =>
		Effect.gen(function* () {
			// `hasData === sampleCount > 0` must hold for raw rows exactly as it does
			// for the spec sources.
			const raw = yield* makeQueryEngineEvaluate(rawStub([{ value: null }]))(tenant, rawRequest("sum"))
			assert.deepStrictEqual(raw, [{ groupKey: "all", value: null, sampleCount: 0, hasData: false }])
		}),
	)
})

const makeConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			QE_BUCKET_CACHE_ENABLED: "true",
			QE_BUCKET_CACHE_TTL_SECONDS: "86400",
			QE_BUCKET_CACHE_FLUX_SECONDS: "0",
		}),
	)

const makeFullStub = (
	rows: ReadonlyArray<Record<string, unknown>>,
	counter: { n: number },
): WarehouseQueryServiceApi =>
	makeWarehouseServiceStub({
		query: () => Effect.die(new Error("query not expected")),
		compiledQuery: fakeCompiledQuery((_tenant, compiled) => {
			counter.n += 1
			return compiled.decodeRows(rows).pipe(Effect.orDie)
		}),
		compiledQueryWithCapabilities: (_tenant, compile) => {
			counter.n += 1
			return resolveFakeQuery(compile).pipe(
				Effect.flatMap((compiled) => compiled.decodeRows(rows)),
				Effect.orDie,
			)
		},
		compiledQueryFirst: (_tenant, input) => {
			counter.n += 1
			return resolveFakeQuery(input).pipe(
				Effect.flatMap((compiled) => compiled.decodeFirstRow(rows)),
				Effect.orDie,
			)
		},
		// Deliberately does not touch `counter`: warming resolves route config, it
		// does not issue a warehouse query, and these tests assert query counts.
		warmRoute: () => Effect.void,
		ingest: () => Effect.void,
	})

describe("QueryEngineService.evaluate", () => {
	it.effect("bypasses edge storage and reports only same-scope scheduler reuse", () =>
		Effect.gen(function* () {
			const edgeOps = yield* Ref.make<ReadonlyArray<string>>([])
			const queries = yield* Ref.make(0)
			const recordEdge = (op: string) => Ref.update(edgeOps, (ops) => [...ops, op])
			const countQuery = Ref.update(queries, (n) => n + 1)
			const base = makeFullStub(COUNT_ROWS, { n: 0 })
			const warehouse: WarehouseQueryServiceApi = {
				...base,
				compiledQuery: fakeCompiledQuery<WarehouseCompiledQueryError>((tenant, compiled, options) =>
					countQuery.pipe(Effect.andThen(base.compiledQuery(tenant, compiled, options))),
				),
				compiledQueryWithCapabilities: (tenant, compile, options) =>
					countQuery.pipe(
						Effect.andThen(base.compiledQueryWithCapabilities(tenant, compile, options)),
					),
			}
			const edge: EdgeCacheServiceApi = {
				getOrCompute: (_options, compute) =>
					recordEdge("getOrCompute").pipe(
						Effect.andThen(Effect.map(compute, (value) => ({ value, hit: false }))),
					),
				invalidate: () => recordEdge("invalidate"),
				rawGetDetailed: () =>
					recordEdge("rawGetDetailed").pipe(
						Effect.as({ status: "miss" as const, value: Option.none(), readMs: 0 }),
					),
				rawGet: () => recordEdge("rawGet").pipe(Effect.as(Option.none())),
				rawPut: () => recordEdge("rawPut"),
				rawDelete: () => recordEdge("rawDelete"),
			}
			const edgeLayer = Layer.succeed(EdgeCacheService, edge)
			const layer = Layer.effect(QueryEngineService, QueryEngineService.make).pipe(
				Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
				Layer.provide(edgeLayer),
				Layer.provide(BucketCacheService.layer.pipe(Layer.provide(edgeLayer))),
				Layer.provide(makeConfig()),
			)

			const { spans, tracer } = makeRecordingTracer()
			const [first, second] = yield* Effect.gen(function* () {
				const qe = yield* QueryEngineService
				const request = countRequest("sum")
				const first = yield* qe.evaluate(tenant, request)
				const second = yield* qe.evaluate(tenant, request)
				yield* withAlertEvaluationScope(
					Effect.gen(function* () {
						yield* qe.evaluate(tenant, request)
						yield* qe.evaluate(tenant, countRequest("max"))
						yield* qe.evaluate(tenant, request).pipe(
							Effect.provideService(CurrentDataScope, {
								_tag: "Namespaces",
								namespaces: ["checkout"],
							}),
						)
					}),
				)
				return [first, second] as const
			}).pipe(Effect.provide(layer), Effect.withTracer(tracer))

			const expected = yield* makeQueryEngineEvaluate(evalStub(COUNT_ROWS))(tenant, countRequest("sum"))
			assert.deepStrictEqual(first, expected)
			assert.deepStrictEqual(second, expected)
			assert.deepStrictEqual(yield* Ref.get(edgeOps), [])
			assert.strictEqual(yield* Ref.get(queries), 4)
			// The "Query Engine Cache" dashboard reads this span; ordinary evaluations bypass the memo.
			assert.deepStrictEqual(
				Arr.map(spansNamed(spans, "QueryEngineService.cachedEvaluate"), (span) => [
					span.attributes.get("cache.hit"),
					span.attributes.get("cache.path"),
				]),
				[
					[false, "none"],
					[false, "none"],
					[false, "invocation"],
					[true, "invocation"],
					[false, "invocation"],
				],
			)
		}),
	)
})

describe("traceCacheTtlSeconds", () => {
	const nowMs = Date.parse("2026-07-17T12:00:00Z")

	it("caches settled traces (window ended >15min ago) for 600s", () => {
		assert.strictEqual(traceCacheTtlSeconds("2026-07-17 11:00:00", nowMs), 600)
		assert.strictEqual(traceCacheTtlSeconds("2026-07-01 00:00:00", nowMs), 600)
	})

	it("keeps live traces (window still recent or in the future) on the 15s default", () => {
		assert.strictEqual(traceCacheTtlSeconds("2026-07-17 11:50:00", nowMs), 15)
		// ±1h windows around a fresh timestamp end in the future.
		assert.strictEqual(traceCacheTtlSeconds("2026-07-17 12:45:00", nowMs), 15)
	})
})
