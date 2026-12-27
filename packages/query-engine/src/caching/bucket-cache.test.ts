import { assert, describe, it } from "@effect/vitest"
import { DateTime, ConfigProvider, Effect, Exit, Latch, Layer, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { OrgId } from "@maple/domain"
import type { TimeseriesPoint } from "@maple/domain/query-engine"
import { BucketCacheService, generateFingerprint } from "./bucket-cache"
import { segmentKey } from "./segments"
import {
	EdgeCacheService,
	makeEdgeCacheService,
	makeMemoryBackend,
	MemoryCacheBackendLive,
} from "@maple/cache"

const asOrgId = Schema.decodeUnknownSync(OrgId)
const orgId = asOrgId("org_test")

const MIN = 60_000

const point = (iso: string, series: Record<string, number> = {}): TimeseriesPoint => ({
	bucket: iso,
	series,
})

const makeConfig = (overrides: Record<string, string> = {}) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			QE_BUCKET_CACHE_ENABLED: "true",
			QE_BUCKET_CACHE_TTL_SECONDS: "86400",
			QE_BUCKET_CACHE_FLUX_SECONDS: "0",
			...overrides,
		}),
	)

const BucketLive = BucketCacheService.layer.pipe(
	Layer.provideMerge(EdgeCacheService.layer),
	Layer.provide(MemoryCacheBackendLive),
)

const BucketTestLive = BucketLive.pipe(Layer.provide(makeConfig()))

// These exercise the live cache backend and compute flux boundaries relative to
// the real clock, so they run under it.live rather than the default TestClock.
describe("BucketCacheService.getOrComputeBuckets", () => {
	it.live("issues one warehouse query when the cached buckets are fragmented", () => {
		// Regression guard for the fan-out that made the cache net-negative in
		// prod: a partially-cached window used to dispatch one query per gap, so
		// warehouse load stayed flat no matter how much was cached.
		const base = {
			orgId,
			dataScopeKey: "all",
			query: { source: "traces", kind: "timeseries", fragmented: true },
			bucketSeconds: 60,
		}

		const computeCalls: Array<{ startMs: number; endMs: number }> = []
		const compute = ({ startMs, endMs }: { startMs: number; endMs: number }) => {
			computeCalls.push({ startMs, endMs })
			const out: TimeseriesPoint[] = []
			for (let t = startMs; t < endMs; t += MIN) {
				out.push(point(DateTime.formatIso(DateTime.makeUnsafe(t)), { v: t }))
			}
			return Effect.succeed(out)
		}

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService

			// Warm two disjoint slices, leaving holes at [1m,2m) and [3m,6m).
			yield* svc.getOrComputeBuckets({ ...base, startMs: 0, endMs: MIN }, compute)
			yield* svc.getOrComputeBuckets({ ...base, startMs: 2 * MIN, endMs: 3 * MIN }, compute)
			computeCalls.length = 0

			const outcome = yield* svc.getOrComputeBuckets({ ...base, startMs: 0, endMs: 6 * MIN }, compute)

			// Multiple gaps, but they collapse into a single warehouse query.
			assert.isTrue(outcome.missingRangeCount > 1)
			assert.strictEqual(outcome.warehouseQueryCount, 1)
			assert.strictEqual(outcome.bucketsHit, 2)
			assert.strictEqual(outcome.bucketsReused, 1)
			assert.strictEqual(computeCalls.length, 1)
			assert.deepStrictEqual(computeCalls[0], { startMs: MIN, endMs: 6 * MIN })

			// Over-fetching the cached middle must not corrupt the result set.
			assert.strictEqual(outcome.points.length, 6)
		}).pipe(Effect.provide(BucketTestLive))
	})

	it.live("propagates errors from compute and does not poison the cache", () => {
		const base = {
			orgId,
			dataScopeKey: "all",
			query: { source: "traces", kind: "timeseries" },
			bucketSeconds: 60,
			startMs: 0,
			endMs: 3 * MIN,
		}

		const okPoints: TimeseriesPoint[] = [
			point(DateTime.formatIso(DateTime.makeUnsafe(0)), { v: 1 }),
			point(DateTime.formatIso(DateTime.makeUnsafe(MIN)), { v: 2 }),
			point(DateTime.formatIso(DateTime.makeUnsafe(2 * MIN)), { v: 3 }),
		]

		let computeAttempt = 0
		const compute = (_range: { startMs: number; endMs: number }) => {
			computeAttempt++
			if (computeAttempt === 1) {
				return Effect.fail(new Error("tinybird down") as never)
			}
			return Effect.succeed(okPoints)
		}

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const failExit = yield* Effect.exit(svc.getOrComputeBuckets(base, compute))
			const ok = yield* svc.getOrComputeBuckets(base, compute)

			assert.isTrue(Exit.isFailure(failExit))
			assert.strictEqual(computeAttempt, 2) // first failed, second recomputed (no poison)
			assert.strictEqual(ok.points.length, 3)
			assert.isTrue(ok.bucketsMissed > 0)
		}).pipe(Effect.provide(BucketTestLive))
	})

	it.live("bypasses cache on a bucketSeconds mismatch (different fingerprint)", () => {
		const base = {
			orgId,
			dataScopeKey: "all",
			query: { source: "traces", kind: "timeseries" },
			startMs: 0,
			endMs: 3 * MIN,
		}

		const computeCalls: Array<{ startMs: number; endMs: number; bucketSeconds: number }> = []
		const makeCompute =
			(bucketSeconds: number) =>
			({ startMs, endMs }: { startMs: number; endMs: number }) => {
				computeCalls.push({ startMs, endMs, bucketSeconds })
				const out: TimeseriesPoint[] = []
				for (let t = startMs; t < endMs; t += bucketSeconds * 1000) {
					out.push(point(DateTime.formatIso(DateTime.makeUnsafe(t)), { v: t }))
				}
				return Effect.succeed(out)
			}

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			yield* svc.getOrComputeBuckets({ ...base, bucketSeconds: 60 }, makeCompute(60))
			// Same range, different step → different fingerprint → full recompute.
			const second = yield* svc.getOrComputeBuckets({ ...base, bucketSeconds: 180 }, makeCompute(180))

			assert.strictEqual(computeCalls.length, 2)
			assert.strictEqual(Arr.getUnsafe(computeCalls, 0).bucketSeconds, 60)
			assert.strictEqual(Arr.getUnsafe(computeCalls, 1).bucketSeconds, 180)
			assert.isTrue(second.bucketsMissed > 0)
		}).pipe(Effect.provide(BucketTestLive))
	})

	it.live("treats a malformed segment payload as a miss instead of defecting", () => {
		const request = {
			orgId,
			dataScopeKey: "all",
			query: { source: "traces", kind: "timeseries", malformedTest: true },
			bucketSeconds: 60,
			startMs: 0,
			endMs: MIN,
		}
		let computed = 0

		return Effect.gen(function* () {
			const edge = yield* EdgeCacheService
			const svc = yield* BucketCacheService
			const fingerprint = yield* Effect.promise(() =>
				generateFingerprint(
					request.orgId,
					request.dataScopeKey,
					request.query,
					request.bucketSeconds,
				),
			)
			yield* edge.rawPut("qe-ts-buckets", segmentKey(request.orgId, fingerprint, 0), "corrupt", 60)

			const outcome = yield* svc.getOrComputeBuckets(request, () => {
				computed++
				return Effect.succeed([point(DateTime.formatIso(DateTime.makeUnsafe(0)), { v: 1 })])
			})

			assert.strictEqual(computed, 1)
			assert.strictEqual(outcome.segmentsMissed, 1)
			assert.strictEqual(outcome.points.length, 1)
		}).pipe(Effect.provide(BucketTestLive))
	})

	// Neither compute returns until both have started, so the requests always overlap,
	// modeling independent requests against the Worker-isolate-scoped service.
	it.live("keeps concurrent identical requests request-local", () => {
		const request = {
			orgId,
			dataScopeKey: "all",
			query: { source: "traces", kind: "timeseries" },
			bucketSeconds: 60,
			startMs: 0,
			endMs: 3 * MIN,
		}

		let computeCalls = 0
		const bothStarted = Latch.makeUnsafe(false)
		const compute = ({ startMs, endMs }: { startMs: number; endMs: number }) => {
			computeCalls++
			if (computeCalls === 2) bothStarted.openUnsafe()
			const out: TimeseriesPoint[] = []
			for (let t = startMs; t < endMs; t += MIN) {
				out.push(point(DateTime.formatIso(DateTime.makeUnsafe(t)), { v: t }))
			}
			return bothStarted.await.pipe(Effect.as(out))
		}

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const [a, b] = yield* Effect.all(
				[svc.getOrComputeBuckets(request, compute), svc.getOrComputeBuckets(request, compute)],
				{ concurrency: "unbounded" },
			)

			assert.strictEqual(computeCalls, 2)
			assert.strictEqual(a.points.length, 3)
			assert.strictEqual(b.points.length, 3)
		}).pipe(Effect.provide(BucketTestLive))
	})

	it.live("refetches a partial tail without leaking or replacing the cached full bucket", () =>
		Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const request = {
				orgId,
				dataScopeKey: "all",
				query: { source: "traces", kind: "timeseries" },
				bucketSeconds: 60,
				startMs: 0,
				endMs: 2 * MIN,
			}
			const head = point(DateTime.formatIso(DateTime.makeUnsafe(0)), { v: 2 })
			const tail = point(DateTime.formatIso(DateTime.makeUnsafe(MIN)), { v: 3 })
			yield* svc.getOrComputeBuckets(request, () => Effect.succeed([head, tail]))

			for (const fresh of [[point(tail.bucket, { v: 1 })], []]) {
				const partial = yield* svc.getOrComputeBuckets({ ...request, endMs: 90_000 }, (range) => {
					assert.deepStrictEqual(range, { startMs: MIN, endMs: 90_000 })
					return Effect.succeed(fresh)
				})
				assert.deepStrictEqual(partial.points, [head, ...fresh])
				assert.strictEqual(partial.bucketsHit, 1)
				assert.strictEqual(partial.bucketsMissed, 1)
			}
			const full = yield* svc.getOrComputeBuckets(request, () => Effect.succeed([]))
			assert.deepStrictEqual(full.points, [head, tail])
			assert.strictEqual(full.warehouseQueryCount, 0)
		}).pipe(Effect.provide(BucketTestLive)),
	)
})

describe("BucketCacheService per-bucket freshness", () => {
	const request = {
		orgId,
		dataScopeKey: "all",
		query: { source: "logs", kind: "timeseries" },
		bucketSeconds: 60,
		startMs: 0,
		endMs: MIN,
	}

	it.effect("expires populated and empty buckets at 24h even after extending the segment at 23h", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(5 * MIN)
			const svc = yield* BucketCacheService
			const first = point(DateTime.formatIso(DateTime.makeUnsafe(0)), { count: 1 })
			const neighbor = point(DateTime.formatIso(DateTime.makeUnsafe(2 * MIN)), { count: 2 })
			const full = { ...request, endMs: 3 * MIN }
			yield* svc.getOrComputeBuckets({ ...request, endMs: 2 * MIN }, () => Effect.succeed([first]))
			yield* TestClock.adjust("23 hours")
			yield* svc.getOrComputeBuckets(full, (range) => {
				assert.deepStrictEqual(range, { startMs: 2 * MIN, endMs: 3 * MIN })
				return Effect.succeed([neighbor])
			})
			yield* TestClock.adjust(60 * MIN - 1)
			const before = yield* svc.getOrComputeBuckets(full, () => Effect.die("expected a full hit"))
			assert.strictEqual(before.bucketsReused, 3)
			assert.deepStrictEqual(before.points, [first, neighbor])

			yield* TestClock.adjust(1)
			const changed = point(first.bucket, { count: 3 })
			const late = point(DateTime.formatIso(DateTime.makeUnsafe(MIN)), { count: 4 })
			const after = yield* svc.getOrComputeBuckets(full, (range) => {
				assert.deepStrictEqual(range, { startMs: 0, endMs: 2 * MIN })
				return Effect.succeed([changed, late])
			})
			assert.strictEqual(after.bucketsReused, 1)
			assert.deepStrictEqual(after.points, [changed, late, neighbor])
		}).pipe(Effect.provide(BucketTestLive)),
	)

	it.effect("uses the stricter of the original and current TTL across policy changes", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(5 * MIN)
			const backend = makeMemoryBackend()
			const load = (ttlSeconds: number) =>
				BucketCacheService.make.pipe(
					Effect.provideService(EdgeCacheService, makeEdgeCacheService(backend)),
					Effect.provide(makeConfig({ QE_BUCKET_CACHE_TTL_SECONDS: String(ttlSeconds) })),
				)
			const short = yield* load(60)
			const long = yield* load(120)
			const other = { ...request, startMs: MIN, endMs: 2 * MIN }
			const empty = () => Effect.succeed([])
			yield* short.getOrComputeBuckets(request, empty)
			yield* TestClock.adjust("30 seconds")
			yield* long.getOrComputeBuckets(other, empty)
			yield* TestClock.adjust("30 seconds")
			// The longer policy cannot restore the first bucket once its original minute has elapsed.
			assert.strictEqual((yield* long.getOrComputeBuckets(request, empty)).warehouseQueryCount, 1)
			assert.strictEqual((yield* short.getOrComputeBuckets(other, empty)).warehouseQueryCount, 0)
			yield* TestClock.adjust("30 seconds")
			assert.strictEqual((yield* short.getOrComputeBuckets(other, empty)).warehouseQueryCount, 1)
		}),
	)

	it.effect("misses a future-dated bucket after the wall clock rolls back", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(5 * MIN)
			const svc = yield* BucketCacheService
			yield* svc.getOrComputeBuckets(request, () => Effect.succeed([]))
			yield* TestClock.setTime(5 * MIN - 1)
			const read = yield* svc.getOrComputeBuckets(request, () => Effect.succeed([]))
			assert.strictEqual(read.warehouseQueryCount, 1)
		}).pipe(Effect.provide(BucketTestLive)),
	)
})
