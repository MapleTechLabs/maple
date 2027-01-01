import * as Policy from "@maple/domain/policy"
import { describe, it } from "@effect/vitest"
import { TestClock } from "effect/testing"
import { Array as Arr, ConfigProvider, Effect, Layer, Option, Schema, String as Str } from "effect"
import { strict as assert } from "node:assert"
import { MetricName, OrgId, UserId } from "@maple/domain"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { makeRecordingTracer, spansNamed } from "@maple/backend-testing/recording-tracer"
import { RETENTION_SIGNALS } from "@maple/domain/retention"
import { OrgClickHouseSettingsPersistenceError } from "@maple/domain/http"
import {
	OrgClickHouseRuntimeConfig,
	type OrgClickHouseRuntimeConfigApi,
	type RuntimeBackendConfig,
} from "../org/OrgClickHouseRuntimeConfig"
import { QueryEngineService } from "./QueryEngineService"
import { PromqlQueryService } from "../promql/PromqlQueryService"
import {
	DEFAULT_READ_HORIZON,
	RetentionService,
	type RetentionReadHorizon,
	type RetentionServiceApi,
} from "../retention/RetentionService"
import { WarehouseQueryService, type WarehouseQueryServiceApi } from "./WarehouseQueryService"
import { CurrentDataScope, CurrentRetentionHorizon, effectiveRetentionHorizon } from "./data-scope"
import { resolveOverride } from "./route-credentials"
import { BucketCacheService } from "@maple/query-engine/caching"
import {
	EdgeCacheService,
	makeEdgeCacheService,
	makeMemoryBackend,
	type EdgeCacheServiceApi,
} from "@maple/cache"
import type { TenantContext } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { fakeCompiledQuery, makeWarehouseServiceStub, resolveFakeQuery } from "./warehouse-test-support"

/**
 * Which cache a dashboard request actually lands on, and what that costs.
 *
 * `QueryEngineService.execute` picks between two very differently-priced paths
 * — the segment/bucket cache and the legacy whole-response blob cache — under
 * different fallback conditions. A request that quietly takes the blob path
 * is indistinguishable, from the outside, from a bucket cache with a terrible
 * hit rate: same symptom, completely different fix. These tests pin which path
 * each shape of request takes by observing the cache namespace it touches
 * (`qe-ts-buckets` vs `qe-execute`), which is the same discriminator the
 * `cache.path` span attribute reports in production.
 */

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

const tenant: TenantContext = {
	orgId: asOrgId("org_test"),
	userId: asUserId("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const BUCKET_NAMESPACE = "qe-ts-buckets"
const BLOB_NAMESPACE = "qe-execute"

const makeConfig = (overrides: Record<string, string> = {}) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			QE_BUCKET_CACHE_ENABLED: "true",
			QE_BUCKET_CACHE_TTL_SECONDS: "86400",
			QE_BUCKET_CACHE_FLUX_SECONDS: "0",
			...overrides,
		}),
	)

/** Wraps a real edge cache so behaviour is unchanged but namespaces are recorded. */
const makeObservedEdgeCache = () => {
	const namespaces: string[] = []
	const inner = makeEdgeCacheService(makeMemoryBackend())
	const observed: EdgeCacheServiceApi = {
		getOrCompute: (options, compute) => {
			namespaces.push(options.bucket)
			return inner.getOrCompute(options, compute)
		},
		invalidate: inner.invalidate,
		rawGetDetailed: (bucket, key) => {
			namespaces.push(bucket)
			return inner.rawGetDetailed(bucket, key)
		},
		rawGet: inner.rawGet,
		rawPut: inner.rawPut,
		rawDelete: inner.rawDelete,
	}
	return {
		layer: Layer.succeed(EdgeCacheService, observed),
		namespaces,
		touched: (namespace: string) => namespaces.includes(namespace),
	}
}

/**
 * Warehouse stub returning three 5-minute trace buckets. Rows are fixed, so a
 * point served from cache and a point computed fresh are necessarily identical
 * — any divergence is the cache's doing, not the query's.
 */
const traceRow = (bucket: string, count: number) => ({
	bucket,
	groupName: "all",
	// `name`/`value` let the same fixed rows decode as a breakdown result too,
	// so one stub serves both cache paths.
	name: "all",
	value: count,
	count,
	spanCount: count,
	avgDuration: 0,
	p50Duration: 0,
	p95Duration: 0,
	p99Duration: 0,
	errorRate: 0,
	// The count query selects a single `total`. Rows decode against the compiled
	// query's derived schema now, so the one fixture has to satisfy every shape
	// it is fed to.
	total: count,
	satisfiedCount: 0,
	toleratingCount: 0,
	apdexScore: 0,
	estimatedSpanCount: 0,
})

const ROWS = [
	traceRow("2026-01-01 00:00:00", 2),
	traceRow("2026-01-01 00:05:00", 3),
	traceRow("2026-01-01 00:10:00", 5),
]

type RowsForQuery = (sql: string) => typeof ROWS
const makeStub = (counter: { n: number }, rows: RowsForQuery = () => ROWS): WarehouseQueryServiceApi =>
	makeWarehouseServiceStub({
		query: () => Effect.die(new Error("query not expected")),
		compiledQuery: fakeCompiledQuery((_tenant, compiled) => {
			counter.n += 1
			return compiled.decodeRows(rows(compiled.sql)).pipe(Effect.orDie)
		}),
		compiledQueryWithCapabilities: (_tenant, compile) => {
			counter.n += 1
			return resolveFakeQuery(compile).pipe(
				Effect.flatMap((compiled) => compiled.decodeRows(rows(compiled.sql))),
				Effect.orDie,
			)
		},
		compiledQueryFirst: (_tenant, input) => {
			counter.n += 1
			return resolveFakeQuery(input).pipe(
				Effect.flatMap((compiled) => compiled.decodeFirstRow(rows(compiled.sql))),
				Effect.orDie,
			)
		},
		// Deliberately does not touch `counter`: warming resolves route config, it
		// does not issue a warehouse query, and these tests assert query counts.
		warmRoute: () => Effect.void,
		ingest: () => Effect.void,
	})

const makeLayer = (
	counter: { n: number },
	edge: ReturnType<typeof makeObservedEdgeCache>,
	config = makeConfig(),
	rows?: RowsForQuery,
	readHorizon?: (orgId: string) => RetentionReadHorizon,
) => {
	const base = Layer.effect(QueryEngineService, QueryEngineService.make).pipe(
		Layer.provide(Layer.effect(PromqlQueryService, PromqlQueryService.make)),
		Layer.provide(Layer.succeed(WarehouseQueryService, makeStub(counter, rows))),
		Layer.provide(edge.layer),
		Layer.provide(BucketCacheService.layer.pipe(Layer.provide(edge.layer))),
		Layer.provide(config),
	)
	if (readHorizon === undefined) return base
	const retentionStub: RetentionServiceApi = {
		get: () => Effect.die(new Error("get not expected")),
		readHorizon: (orgId) => Effect.succeed(readHorizon(orgId)),
		setOrganization: () => Effect.die(new Error("setOrganization not expected")),
		updateOrganization: () => Effect.die(new Error("updateOrganization not expected")),
		updateSource: () => Effect.die(new Error("updateSource not expected")),
		setSource: () => Effect.die(new Error("setSource not expected")),
	}
	return base.pipe(Layer.provide(Layer.succeed(RetentionService, retentionStub)))
}

const timeseriesRequest = (overrides: Partial<{ startTime: string; endTime: string }> = {}) =>
	new QueryEngineExecuteRequest({
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 00:15:00",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			bucketSeconds: 300,
		},
		...overrides,
	})

describe("QueryEngineService.execute — cache path selection", () => {
	it.live("routes a normal dashboard timeseries request through the bucket cache", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()

		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const first = yield* qe.execute(tenant, timeseriesRequest())
			const second = yield* qe.execute(tenant, timeseriesRequest())

			assert.equal(
				edge.touched(BUCKET_NAMESPACE),
				true,
				"a plain timeseries widget must use the bucket cache",
			)
			assert.equal(
				edge.touched(BLOB_NAMESPACE),
				false,
				"it must not silently fall back to the whole-response blob cache",
			)
			// The repeat is fully covered, so it costs no warehouse work...
			assert.equal(counter.n, 1)
			// ...and returns exactly what the first call did.
			assert.deepEqual(second, first)
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})

	it.live("falls back to the blob cache for a non-timeseries query", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		const request = new QueryEngineExecuteRequest({
			startTime: "2026-01-01 00:00:00",
			endTime: "2026-01-01 00:15:00",
			query: {
				kind: "breakdown",
				source: "traces",
				metric: "count",
				groupBy: "service",
			},
		})

		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			yield* qe.execute(tenant, request)

			assert.equal(edge.touched(BLOB_NAMESPACE), true)
			assert.equal(edge.touched(BUCKET_NAMESPACE), false)
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})

	it.live("falls back to the blob cache when the window is shorter than one bucket", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		// 5-minute buckets, but only a 1-minute window: there is no whole bucket
		// to cache, so the bucket path has nothing to offer.
		const request = timeseriesRequest({
			startTime: "2026-01-01 00:00:00",
			endTime: "2026-01-01 00:01:00",
		})

		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			yield* qe.execute(tenant, request)

			assert.equal(edge.touched(BLOB_NAMESPACE), true)
			assert.equal(edge.touched(BUCKET_NAMESPACE), false)
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})

	it.live("preserves a sub-second tail when refilling the final bucket", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			yield* qe.execute(tenant, timeseriesRequest())
			const partial = yield* qe.execute(
				tenant,
				timeseriesRequest({ endTime: "2026-01-01 00:10:00.125" }),
			)
			assert.equal(partial.result.kind, "timeseries")
			assert.equal(partial.result.data.length, 3)
			assert.equal(counter.n, 2)
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})

	it.live("rejects an inverted range before any cache lookup", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		const startTime = "2026-01-01 00:00:01"
		const endTime = "2026-01-01 00:00:08"
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			yield* qe.execute(tenant, timeseriesRequest({ startTime, endTime }))
			const failure = yield* Effect.flip(
				qe.execute(
					tenant,
					timeseriesRequest({
						startTime: endTime,
						endTime: startTime,
					}),
				),
			)
			assert.equal(failure._tag, "@maple/http/errors/QueryEngineValidationError")
			assert.deepEqual(edge.namespaces, [BLOB_NAMESPACE])
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})

	it.live("validates the full point budget before computing only the missing suffix", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		const request = (endTime: string) =>
			new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime,
				query: { kind: "timeseries", source: "traces", metric: "count", bucketSeconds: 60 },
			})
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const overBudget = request("2026-01-02 01:01:00") // 1,501 buckets
			const cold = yield* Effect.flip(qe.execute(tenant, overBudget))
			assert.equal(cold._tag, "@maple/http/errors/QueryEngineValidationError")
			assert.equal(edge.namespaces.length, 0)
			yield* qe.execute(tenant, request("2026-01-02 01:00:00")) // 1,500 buckets
			const reads = edge.namespaces.length
			const warm = yield* Effect.flip(qe.execute(tenant, overBudget))
			assert.equal(warm._tag, cold._tag)
			assert.equal(warm.message, cold.message)
			assert.equal(edge.namespaces.length, reads)
			assert.equal(counter.n, 1)
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})

	it.live("caches a top-N chart only for its exact window and excludes the end boundary", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		// Checkout wins the first five minutes. Over ten minutes, search
		// wins and its first point must replace the earlier winner.
		const rows: RowsForQuery = (sql) => {
			const first = "2026-01-01 00:00:00"
			const second = "2026-01-01 00:05:00"
			if (!Str.includes(sql, first)) return [{ ...traceRow(second, 20), groupName: "search" }]
			if (Str.includes(sql, second)) return [{ ...traceRow(first, 10), groupName: "checkout" }]
			return [
				{ ...traceRow(first, 2), groupName: "search" },
				{ ...traceRow(second, 20), groupName: "search" },
			]
		}
		const request = (endTime: string) =>
			new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime,
				query: {
					kind: "timeseries",
					source: "traces",
					metric: "count",
					bucketSeconds: 300,
					groupBy: ["service"],
					seriesLimit: 1,
				},
			})
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const window = request("2026-01-01 00:10:00")
			const short = yield* qe.execute(tenant, request("2026-01-01 00:05:00"))
			assert.equal(short.result.kind, "timeseries")
			assert.deepEqual(
				Arr.map(short.result.data, (point) => point.series),
				[{ checkout: 10 }],
			)
			const result = yield* qe.execute(tenant, window)
			assert.equal(result.result.kind, "timeseries")
			assert.deepEqual(
				Arr.map(result.result.data, (point) => point.series),
				[{ search: 2 }, { search: 20 }],
			)
			assert.deepEqual(yield* qe.execute(tenant, window), result)
			assert.equal(counter.n, 2)
			// A snapped key would serve the previous ranking for this longer window.
			yield* qe.execute(tenant, request("2026-01-01 00:10:08"))
			assert.equal(counter.n, 3)
			assert.equal(edge.touched(BUCKET_NAMESPACE), false)
			assert.equal(edge.touched(BLOB_NAMESPACE), true)
		}).pipe(Effect.provide(makeLayer(counter, edge, makeConfig(), rows)))
	})

	it.live("uses the blob cache for every request when the bucket cache is disabled", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()

		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			yield* qe.execute(tenant, timeseriesRequest())

			assert.equal(edge.touched(BLOB_NAMESPACE), true)
			assert.equal(edge.touched(BUCKET_NAMESPACE), false)
		}).pipe(Effect.provide(makeLayer(counter, edge, makeConfig({ QE_BUCKET_CACHE_ENABLED: "false" }))))
	})
})

describe("QueryEngineService.execute — repeated dashboard load", () => {
	it.effect("keeps disjoint short log counts and direct reads apart while sharing exact repeats", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		const first = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 00:00:04" }
		const second = { startTime: "2026-01-01 00:00:06", endTime: "2026-01-01 00:00:10" }
		const rows: RowsForQuery = (sql) => [
			traceRow(first.startTime, Str.includes(sql, second.startTime) ? 0 : 1),
		]
		return Effect.gen(function* () {
			yield* TestClock.setTime(Date.UTC(2026, 0, 1, 0, 0, 10))
			const qe = yield* QueryEngineService
			const count = (range: typeof first) =>
				qe.execute(
					tenant,
					new QueryEngineExecuteRequest({
						...range,
						query: { kind: "count", source: "logs" },
					}),
				)
			assert.deepEqual((yield* count(first)).result.data, { total: 1 })
			assert.deepEqual((yield* count(second)).result.data, { total: 0 })
			assert.deepEqual((yield* count(first)).result.data, { total: 1 })
			assert.equal(counter.n, 2)

			const read = Effect.sync(() => ++counter.n)
			const direct = (range: typeof first) => qe.cachedDirect(tenant, "route", range, read, 30)
			assert.equal(yield* direct(first), 3)
			assert.equal(yield* direct(second), 4)
			assert.equal(yield* direct(first), 3)
			assert.equal(counter.n, 4)
		}).pipe(Effect.provide(makeLayer(counter, edge, makeConfig(), rows)))
	})

	for (const { chart, query } of [
		{
			chart: "increase",
			query: {
				kind: "timeseries",
				source: "metrics",
				metric: "increase",
				filters: { metricName: MetricName.make("requests"), metricType: "sum" },
			},
		},
		{
			chart: "histogram",
			query: {
				kind: "timeseries",
				source: "metrics",
				metric: "p95",
				filters: { metricName: MetricName.make("latency"), metricType: "histogram" },
			},
		},
	] as const) {
		it.effect(`shares one read between live refreshes of a sliding ${chart} chart`, () => {
			const counter = { n: 0 }
			const windows: Array<ReadonlyArray<string>> = []
			const rows: RowsForQuery = (sql) => {
				windows.push(
					Arr.filter(["10:00:00", "10:00:03", "10:00:09", "10:00:15"], (end) =>
						Str.includes(sql, `2026-01-01 ${end}`),
					),
				)
				return []
			}
			const now = Date.UTC(2026, 0, 1, 10)
			// The last hour, as a page asks for it `seconds` after ten, seen at `age` later.
			const refresh = (seconds: number, age = 0) =>
				Effect.gen(function* () {
					const endMs = now + seconds * 1000
					yield* TestClock.setTime(endMs + age)
					const qe = yield* QueryEngineService
					yield* qe.execute(
						tenant,
						new QueryEngineExecuteRequest({
							startTime: formatWarehouseDateTime(endMs - 3_600_000),
							endTime: formatWarehouseDateTime(endMs),
							query,
						}),
					)
				})
			return Effect.gen(function* () {
				yield* refresh(3)
				yield* refresh(9)
				assert.equal(counter.n, 1, "both refreshes ask for the same fifteen seconds")
				assert.deepEqual(windows, [["10:00:00"]], "and read the window the entry is keyed on")

				yield* refresh(15)
				assert.equal(counter.n, 2, "data is held back for no longer than the TTL")

				yield* refresh(9, 60_000)
				assert.equal(counter.n, 3)
				assert.deepEqual(windows[2], ["10:00:09"], "a window in the past is read as asked")
			}).pipe(Effect.provide(makeLayer(counter, makeObservedEdgeCache(), makeConfig(), rows)))
		})
	}

	it.live("merges a cached empty tail into the same grouped all-metrics chart as a cold read", () => {
		const counter = { n: 0 }
		const start = "2026-01-01 00:00:00"
		const rows: RowsForQuery = (sql) =>
			Str.includes(sql, start) ? [{ ...traceRow(start, 5), groupName: "checkout" }] : []
		const request = (startTime: string) =>
			new QueryEngineExecuteRequest({
				startTime,
				endTime: "2026-01-01 00:10:00",
				query: {
					kind: "timeseries",
					source: "traces",
					metric: "count",
					allMetrics: true,
					groupBy: ["service"],
					bucketSeconds: 60,
				},
			})
		const read = (warm: boolean) =>
			Effect.gen(function* () {
				const qe = yield* QueryEngineService
				if (warm) yield* qe.execute(tenant, request("2026-01-01 00:05:00"))
				return yield* qe.execute(tenant, request(start))
			}).pipe(Effect.provide(makeLayer(counter, makeObservedEdgeCache(), makeConfig(), rows)))
		return Effect.gen(function* () {
			const cold = yield* read(false)
			assert.equal(cold.result.kind, "timeseries")
			assert.equal(cold.result.data[0]?.series["count::checkout"], 5)
			assert.deepEqual(cold.result.data[5]?.series, {})
			const { tracer, spans } = makeRecordingTracer()
			assert.deepEqual(yield* read(true).pipe(Effect.withTracer(tracer)), cold)
			const fills = spansNamed(spans, "BucketCacheService.readOrCompute")
			assert.equal(fills.at(-1)?.attributes.get("cache.bucketsReused"), 5)
			assert.equal(counter.n, 3)
		})
	})

	it.live("caches log count by canonical definition identity", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		const request = new QueryEngineExecuteRequest({
			startTime: "2026-01-01 00:00:00",
			endTime: "2026-01-01 00:15:00",
			query: { kind: "count", source: "logs", filters: { severity: "ERROR" } },
		})

		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			yield* qe.execute(tenant, request)
			yield* qe.execute(tenant, request)

			assert.equal(edge.touched(BLOB_NAMESPACE), true)
			assert.equal(counter.n, 1, "the repeat must reuse the definition-level result cache")
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})

	it.live("costs one warehouse query no matter how many times the widget refreshes", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()

		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const responses = yield* Effect.forEach(
				Array.from({ length: 6 }, () => timeseriesRequest()),
				(request) => qe.execute(tenant, request),
			)

			assert.equal(counter.n, 1, "refreshing an unchanged widget must not re-query")
			// Every refresh returns the same data — a hit that drifted would be a
			// worse failure than a miss.
			for (const response of responses) {
				assert.deepEqual(response, responses[0])
			}
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})

	it.live("keeps two orgs on separate entries for an identical request", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		const otherTenant: TenantContext = { ...tenant, orgId: asOrgId("org_other") }

		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			yield* qe.execute(tenant, timeseriesRequest())
			yield* qe.execute(otherTenant, timeseriesRequest())

			// The second org must not be served from the first's entries.
			assert.equal(counter.n, 2)
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})
})

// A namespace-limited role is filtered further down, in the warehouse. Its answers must never
// share a cache entry with a reader of all data in the same org, whether or not a partition is set.
describe("QueryEngineService caches keep data scopes apart", () => {
	const limitedGrants = Policy.grantsOf(
		[Policy.CUSTOM_ROLE_CLERK_KEY],
		Policy.decodeCustomPermissions(Policy.encodePermissions([Policy.SCOPED_READ])),
	)
	const admin: TenantContext = { ...tenant, permissions: Policy.allPermissions }
	const limited = (namespaces: ReadonlyArray<string>): TenantContext => ({
		...tenant,
		userId: asUserId("user_limited"),
		permissions: limitedGrants,
		namespaces,
	})
	const breakdown = new QueryEngineExecuteRequest({
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 00:15:00",
		query: { kind: "breakdown", source: "traces", metric: "count", groupBy: "service" },
	})

	const cases = [
		{ path: "bucket cache", request: timeseriesRequest() },
		{ path: "blob cache", request: breakdown },
	]

	for (const { path, request } of cases) {
		it.live(`misses across scopes and hits within one on the ${path}`, () => {
			const counter = { n: 0 }
			const edge = makeObservedEdgeCache()
			return Effect.gen(function* () {
				const qe = yield* QueryEngineService
				yield* qe.execute(admin, request)
				yield* qe.execute(limited(["checkout"]), request)
				assert.equal(counter.n, 2, "a limited reader must not get the admin's cached answer")
				yield* qe.execute(limited(["checkout"]), request)
				assert.equal(counter.n, 2, "the same scope shares its entries")
				yield* qe.execute(limited(["payments"]), request)
				assert.equal(counter.n, 3, "another namespace list keys apart")
				yield* qe.execute(admin, request)
				assert.equal(counter.n, 3, "the admin still hits its own entry")
			}).pipe(Effect.provide(makeLayer(counter, edge)))
		})
	}

	it.live("keys a direct route on the request's data scope as well as the tenant's", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		const read = Effect.sync(() => {
			counter.n += 1
			return counter.n
		})
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const first = yield* qe.cachedDirect(admin, "route", { a: 1 }, read)
			const scoped = yield* qe.cachedDirect(admin, "route", { a: 1 }, read).pipe(
				Effect.provideService(CurrentDataScope, {
					_tag: "Namespaces",
					namespaces: ["checkout"],
				}),
			)
			const again = yield* qe.cachedDirect(admin, "route", { a: 1 }, read)
			assert.equal(first, 1)
			assert.equal(scoped, 2, "a read under a limited request scope must not reuse the unscoped entry")
			assert.equal(again, 1)
		}).pipe(Effect.provide(makeLayer(counter, edge)))
	})
})

describe("QueryEngineService caches partition by the org's ClickHouse", () => {
	const settingsError = new OrgClickHouseSettingsPersistenceError({ message: "unreachable" })
	const database = (name: string): Option.Option<RuntimeBackendConfig> =>
		Option.some({
			backend: "clickhouse",
			url: "https://clickhouse.example.com",
			user: "reader",
			password: "hunter2",
			database: name,
		})

	it.live("reads again on every cache after the org switches database, and never mixes the two", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		let config: Effect.Effect<
			Option.Option<RuntimeBackendConfig>,
			OrgClickHouseSettingsPersistenceError
		> = Effect.succeedNone
		const settings: OrgClickHouseRuntimeConfigApi = {
			resolveRuntimeConfig: () => Effect.suspend(() => config),
			primeRuntimeConfigs: () => Effect.die(new Error("primeRuntimeConfigs not expected")),
			invalidateRuntimeConfig: () => Effect.die(new Error("invalidateRuntimeConfig not expected")),
			isWarehouseWriteReady: () => Effect.die(new Error("isWarehouseWriteReady not expected")),
		}
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const breakdown = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:15:00",
				query: { kind: "breakdown", source: "traces", metric: "count", groupBy: "service" },
			})
			const readAll = Effect.gen(function* () {
				const before = counter.n
				yield* qe.execute(tenant, timeseriesRequest())
				yield* qe.execute(tenant, breakdown)
				yield* qe.cachedDirect(
					tenant,
					"route",
					{ a: 1 },
					Effect.sync(() => ++counter.n),
				)
				return counter.n - before
			})
			assert.equal(yield* readAll, 3)
			assert.equal(yield* readAll, 0, "the managed warehouse keeps its entries")
			config = Effect.succeed(database("first"))
			assert.equal(yield* readAll, 3)
			config = Effect.succeed(database("second"))
			assert.equal(yield* readAll, 3)
			assert.equal(yield* readAll, 0, "an unchanged destination keeps its entries")
			config = Effect.fail(settingsError)
			assert.equal(yield* readAll, 3, "an unknown destination reads nothing cached")
		}).pipe(
			Effect.provide(
				makeLayer(counter, edge).pipe(
					Layer.provide(Layer.succeed(OrgClickHouseRuntimeConfig, settings)),
				),
			),
		)
	})
})

describe("QueryEngineService caches keep one ClickHouse per entry", () => {
	const config = (database: string, password = "old"): Option.Option<RuntimeBackendConfig> =>
		Option.some({
			backend: "clickhouse",
			url: "https://clickhouse.example.com",
			user: "reader",
			password,
			database,
		})
	const settingsOf = (
		current: () => Option.Option<RuntimeBackendConfig>,
	): OrgClickHouseRuntimeConfigApi => ({
		resolveRuntimeConfig: () => Effect.sync(current),
		primeRuntimeConfigs: () => Effect.die(new Error("primeRuntimeConfigs not expected")),
		invalidateRuntimeConfig: () => Effect.die(new Error("invalidateRuntimeConfig not expected")),
		isWarehouseWriteReady: () => Effect.die(new Error("isWarehouseWriteReady not expected")),
	})
	const breakdown = new QueryEngineExecuteRequest({
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 00:15:00",
		query: { kind: "breakdown", source: "traces", metric: "count", groupBy: "service" },
	})

	it.live("reads the destination in the key on every cache, even when the settings change mid-miss", () => {
		const edge = makeObservedEdgeCache()
		const settings = { queue: [] as Array<Option.Option<RuntimeBackendConfig>>, last: config("a") }
		const service = settingsOf(() => (settings.last = settings.queue.shift() ?? settings.last))
		const reads: Array<string> = []
		const route = resolveOverride({ orgClickHouseSettings: service }, tenant, "test").pipe(
			Effect.orDie,
			Effect.map(
				Option.match({
					onNone: () => "managed",
					onSome: ({ database, password }) => `${database}:${password}`,
				}),
			),
			Effect.tap((read) => Effect.sync(() => void reads.push(read))),
		)
		const stub = makeStub({ n: 0 })
		const warehouse: WarehouseQueryServiceApi = {
			...stub,
			compiledQueryWithCapabilities: (t, compile, options) =>
				Effect.andThen(route, stub.compiledQueryWithCapabilities(t, compile, options)),
		}
		const layer = Layer.effect(QueryEngineService, QueryEngineService.make).pipe(
			Layer.provide(Layer.effect(PromqlQueryService, PromqlQueryService.make)),
			Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
			Layer.provide(edge.layer),
			Layer.provide(BucketCacheService.layer.pipe(Layer.provide(edge.layer))),
			Layer.provide(makeConfig()),
			Layer.provide(Layer.succeed(OrgClickHouseRuntimeConfig, service)),
		)
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const paths = [
				Effect.asVoid(qe.execute(tenant, timeseriesRequest())),
				Effect.asVoid(qe.execute(tenant, breakdown)),
				Effect.asVoid(qe.cachedDirect(tenant, "route", { a: 1 }, route)),
			]
			// The key is built from the first of each pair, the read resolves the second.
			const readAll = (key: Option.Option<RuntimeBackendConfig>, next: typeof key) =>
				Effect.gen(function* () {
					reads.length = 0
					yield* Effect.forEach(paths, (path) =>
						Effect.andThen(
							Effect.sync(() => void (settings.queue = [key, next])),
							path,
						),
					)
					return [...reads]
				})
			assert.deepEqual(yield* readAll(config("a"), config("b")), ["a:old", "a:old", "a:old"])
			assert.deepEqual(yield* readAll(Option.none(), config("b")), ["managed", "managed", "managed"])
			assert.deepEqual(
				yield* readAll(config("c"), config("c", "rotated")),
				["c:rotated", "c:rotated", "c:rotated"],
				"a rotated password still applies to the same database",
			)
			assert.deepEqual(yield* readAll(config("b"), config("b")), ["b:old", "b:old", "b:old"])
		}).pipe(Effect.provide(layer))
	})

	it.live("does not read entries stored before the key named a destination", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		const readAll = Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const before = counter.n
			yield* qe.execute(tenant, timeseriesRequest())
			yield* qe.execute(tenant, breakdown)
			yield* qe.cachedDirect(
				tenant,
				"route",
				{ a: 1 },
				Effect.sync(() => ++counter.n),
			)
			return counter.n - before
		})
		const managed = makeLayer(counter, edge).pipe(
			Layer.provide(Layer.succeed(OrgClickHouseRuntimeConfig, settingsOf(Option.none))),
		)
		return Effect.gen(function* () {
			// Without the settings service the key is the old unqualified one.
			assert.equal(yield* readAll.pipe(Effect.provide(makeLayer(counter, edge))), 3)
			assert.equal(yield* readAll.pipe(Effect.provide(managed)), 3)
			assert.equal(yield* readAll.pipe(Effect.provide(managed)), 0)
		})
	})
})

describe("QueryEngineService caches partition by org retention read horizon", () => {
	const horizon = (tracesDays: number): RetentionReadHorizon => ({
		days: { ...DEFAULT_READ_HORIZON.days, traces: tracesDays },
		configured: RETENTION_SIGNALS,
	})
	const breakdown = new QueryEngineExecuteRequest({
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 00:15:00",
		query: { kind: "breakdown", source: "traces", metric: "count", groupBy: "service" },
	})

	for (const { path, bucket, request } of [
		{ path: "bucket cache", bucket: BUCKET_NAMESPACE, request: timeseriesRequest() },
		{ path: "blob cache", bucket: BLOB_NAMESPACE, request: breakdown },
	]) {
		it.live(`partitions ${path} entries when an org's retention horizon changes`, () => {
			const counter = { n: 0 }
			const edge = makeObservedEdgeCache()
			let currentHorizon: RetentionReadHorizon = DEFAULT_READ_HORIZON
			return Effect.gen(function* () {
				const qe = yield* QueryEngineService
				yield* qe.execute(tenant, request)
				yield* qe.execute(tenant, request)
				assert.equal(counter.n, 1, "same horizon hits cache")

				currentHorizon = horizon(7)
				yield* qe.execute(tenant, request)
				assert.equal(counter.n, 2, "bounding retention must miss the default entry")
				yield* qe.execute(tenant, request)
				assert.equal(counter.n, 2, "repeat under 7d horizon hits")

				currentHorizon = horizon(30)
				yield* qe.execute(tenant, request)
				assert.equal(counter.n, 3, "changing retention from 7d to 30d must miss")

				currentHorizon = horizon(7)
				yield* qe.execute(tenant, request)
				assert.equal(counter.n, 3, "returning to 7d hits its partitioned entry")
				assert.equal(edge.touched(bucket), true)
			}).pipe(Effect.provide(makeLayer(counter, edge, makeConfig(), undefined, () => currentHorizon)))
		})
	}

	it.live("partitions qe-direct entries when an org's retention horizon changes", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		let currentHorizon: RetentionReadHorizon = DEFAULT_READ_HORIZON
		const read = Effect.sync(() => {
			counter.n += 1
			return counter.n
		})
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const v1 = yield* qe.cachedDirect(tenant, "route", { a: 1 }, read)
			const v1Hit = yield* qe.cachedDirect(tenant, "route", { a: 1 }, read)
			assert.equal(v1, 1)
			assert.equal(v1Hit, 1)

			currentHorizon = horizon(7)
			const v2 = yield* qe.cachedDirect(tenant, "route", { a: 1 }, read)
			assert.equal(v2, 2, "changing retention horizon must partition qe-direct")

			currentHorizon = horizon(30)
			const v3 = yield* qe.cachedDirect(tenant, "route", { a: 1 }, read)
			assert.equal(v3, 3, "changing horizon again must miss qe-direct")
			assert.equal(edge.touched("qe-direct"), true)
		}).pipe(Effect.provide(makeLayer(counter, edge, makeConfig(), undefined, () => currentHorizon)))
	})

	for (const { path, request } of [
		{ path: "bucket cache", request: timeseriesRequest() },
		{ path: "blob cache", request: breakdown },
	]) {
		it.live(`pins the cache-key retention horizon across ${path} miss execution`, () => {
			const edge = makeObservedEdgeCache()
			let currentHorizon: RetentionReadHorizon = horizon(7)
			const observedHorizons: Array<RetentionReadHorizon> = []
			const counter = { n: 0 }

			const retentionStub: RetentionServiceApi = {
				get: () => Effect.die(new Error("get not expected")),
				readHorizon: () =>
					Effect.sync(() => {
						const h = currentHorizon
						// Flip the org's policy immediately after the cache key reads it,
						// simulating a retention update landing mid-miss.
						if (h.days.traces === 7) currentHorizon = horizon(30)
						return h
					}),
				setOrganization: () => Effect.die(new Error("setOrganization not expected")),
				updateOrganization: () => Effect.die(new Error("updateOrganization not expected")),
				updateSource: () => Effect.die(new Error("updateSource not expected")),
				setSource: () => Effect.die(new Error("setSource not expected")),
			}

			const baseStub = makeStub(counter)
			const recordHorizon = effectiveRetentionHorizon(tenant.orgId, retentionStub.readHorizon).pipe(
				Effect.tap((h) => Effect.sync(() => void observedHorizons.push(h))),
			)
			const warehouse: WarehouseQueryServiceApi = {
				...baseStub,
				compiledQuery: fakeCompiledQuery((t, compiled, options) =>
					recordHorizon.pipe(Effect.andThen(baseStub.compiledQuery(t, compiled, options))),
				),
				compiledQueryWithCapabilities: (t, compile, options) =>
					recordHorizon.pipe(
						Effect.andThen(baseStub.compiledQueryWithCapabilities(t, compile, options)),
					),
			}

			const layer = Layer.effect(QueryEngineService, QueryEngineService.make).pipe(
				Layer.provide(Layer.effect(PromqlQueryService, PromqlQueryService.make)),
				Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
				Layer.provide(edge.layer),
				Layer.provide(BucketCacheService.layer.pipe(Layer.provide(edge.layer))),
				Layer.provide(makeConfig()),
				Layer.provide(Layer.succeed(RetentionService, retentionStub)),
			)

			return Effect.gen(function* () {
				const qe = yield* QueryEngineService
				yield* qe.execute(tenant, request)
				// Cache key was built with 7d; warehouse miss must also run with 7d even though
				// live RetentionService.readHorizon already moved to 30d.
				assert.deepEqual(
					Arr.map(observedHorizons, (h) => h.days.traces),
					[7],
				)
				assert.equal(counter.n, 1)

				// A subsequent request sees the live 30d horizon, misses the 7d entry, and runs at 30d.
				yield* qe.execute(tenant, request)
				assert.deepEqual(
					Arr.map(observedHorizons, (h) => h.days.traces),
					[7, 30],
				)
				assert.equal(counter.n, 2)
			}).pipe(Effect.provide(layer))
		})
	}

	it.live("pins even an unbounded default retention horizon across cachedDirect miss execution", () => {
		const counter = { n: 0 }
		const edge = makeObservedEdgeCache()
		let currentHorizon: RetentionReadHorizon = DEFAULT_READ_HORIZON
		const readHorizon = () => {
			const h = currentHorizon
			if (h.configured.length === 0) currentHorizon = horizon(7)
			return h
		}
		return Effect.gen(function* () {
			const qe = yield* QueryEngineService
			const seen = yield* qe.cachedDirect(
				tenant,
				"route",
				{ a: 1 },
				Effect.gen(function* () {
					counter.n += 1
					const pinned = yield* CurrentRetentionHorizon
					return Option.isSome(pinned) ? pinned.value.horizon.configured.length : -1
				}),
			)
			assert.equal(seen, 0, "default unbounded horizon must stay pinned through the miss")
			assert.equal(counter.n, 1)

			// Next call reads the updated 7d horizon and misses the unbounded entry.
			const next = yield* qe.cachedDirect(
				tenant,
				"route",
				{ a: 1 },
				Effect.gen(function* () {
					counter.n += 1
					const pinned = yield* CurrentRetentionHorizon
					return Option.isSome(pinned) ? pinned.value.horizon.days.traces : -1
				}),
			)
			assert.equal(next, 7)
			assert.equal(counter.n, 2)
		}).pipe(Effect.provide(makeLayer(counter, edge, makeConfig(), undefined, readHorizon)))
	})
})
