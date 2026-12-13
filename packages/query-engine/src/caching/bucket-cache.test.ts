import { ceil, floor } from "@maple/math"
import { assert, describe, it } from "@effect/vitest"
import {
	DateTime,
	Number as Num,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { OrgId } from "@maple/domain"
import type { TimeseriesPoint } from "@maple/domain/query-engine"
import {
	BucketCacheService,
	generateFingerprint,
	type BucketCacheSegmentData,
	type TimeRange,
} from "./bucket-cache"
import { segmentKey } from "./segments"
import {
	EdgeCacheService,
	EdgeCacheWriteDeferral,
	makeEdgeCacheService,
	makeMemoryBackend,
	MemoryCacheBackendLive,
	type EdgeCacheBackend,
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

const makeBucketLive = (backend: EdgeCacheBackend, readTimeoutMs?: number) =>
	BucketCacheService.layer.pipe(
		Layer.provide(Layer.succeed(EdgeCacheService, makeEdgeCacheService(backend, readTimeoutMs))),
	)

const BucketTestLive = BucketLive.pipe(Layer.provide(makeConfig()))

const makeBucketTestLive = (backend: EdgeCacheBackend, config = makeConfig(), readTimeoutMs?: number) =>
	makeBucketLive(backend, readTimeoutMs).pipe(Layer.provide(config))

// These exercise the live cache backend and compute flux boundaries relative to
// the real clock, so they run under it.live rather than the default TestClock.
describe("BucketCacheService.getOrComputeBuckets", () => {
	it.live("fetches the whole range on a cold start, then serves the same range from cache", () => {
		const request = {
			orgId,
			dataScopeKey: "all",
			query: { source: "traces", kind: "timeseries" },
			bucketSeconds: 60,
			startMs: 0,
			endMs: 3 * MIN,
		}

		const computeCalls: Array<{ startMs: number; endMs: number }> = []

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const compute = ({ startMs, endMs }: { startMs: number; endMs: number }) => {
				computeCalls.push({ startMs, endMs })
				return Effect.succeed([
					point(DateTime.formatIso(DateTime.makeUnsafe(startMs)), { v: 1 }),
					point(DateTime.formatIso(DateTime.makeUnsafe(startMs + MIN)), { v: 2 }),
					point(DateTime.formatIso(DateTime.makeUnsafe(startMs + 2 * MIN)), { v: 3 }),
				] satisfies TimeseriesPoint[])
			}
			const first = yield* svc.getOrComputeBuckets(request, compute)
			const second = yield* svc.getOrComputeBuckets(request, compute)

			assert.strictEqual(computeCalls.length, 1)
			assert.deepStrictEqual(computeCalls[0], { startMs: 0, endMs: 3 * MIN })
			assert.isTrue(first.bucketsMissed > 0)
			assert.strictEqual(first.requestedBuckets, 3)
			assert.strictEqual(first.warehouseQueryCount, 1)
			assert.strictEqual(first.points.length, 3)

			assert.strictEqual(second.bucketsHit, 3)
			assert.strictEqual(second.bucketsMissed, 0)
			assert.strictEqual(second.missingRangeCount, 0)
			assert.strictEqual(second.warehouseQueryCount, 0)
			assert.strictEqual(second.points.length, 3)
		}).pipe(Effect.provide(BucketTestLive))
	})

	it.live("refetches only the tail slice when the window shifts forward", () => {
		const startOriginal = 0
		const endOriginal = 3 * MIN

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
			const base = {
				orgId,
				dataScopeKey: "all",
				query: { source: "traces", kind: "timeseries" },
				bucketSeconds: 60,
			}
			yield* svc.getOrComputeBuckets({ ...base, startMs: startOriginal, endMs: endOriginal }, compute)
			const second = yield* svc.getOrComputeBuckets(
				{ ...base, startMs: startOriginal + MIN, endMs: endOriginal + MIN },
				compute,
			)

			assert.strictEqual(computeCalls.length, 2)
			assert.deepStrictEqual(computeCalls[1], { startMs: 3 * MIN, endMs: 4 * MIN })
			assert.strictEqual(second.missingRangeCount, 1)
			assert.strictEqual(second.points.length, 3)
		}).pipe(Effect.provide(BucketTestLive))
	})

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

	it.live("treats a version-skewed cache payload as a miss", () => {
		const request = {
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

		let computed = 0
		const compute = () => {
			computed++
			return Effect.succeed(okPoints)
		}

		return Effect.gen(function* () {
			const edge = yield* EdgeCacheService
			const svc = yield* BucketCacheService

			// Pre-seed a payload with a future version that should be ignored.
			const fingerprint = yield* Effect.promise(() =>
				generateFingerprint(
					request.orgId,
					request.dataScopeKey,
					request.query,
					request.bucketSeconds,
				),
			)
			const cacheKey = segmentKey(request.orgId, fingerprint, 0)
			const future = {
				version: 99,
				fingerprint,
				bucketSeconds: 60,
				segmentStartMs: 0,
				segmentEndMs: 120 * MIN,
				buckets: [],
			}
			yield* edge.rawPut("qe-ts-buckets", cacheKey, future, 60)

			const outcome = yield* svc.getOrComputeBuckets(request, compute)

			assert.strictEqual(computed, 1)
			assert.isTrue(outcome.bucketsMissed > 0)
			assert.strictEqual(outcome.points.length, 3)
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

	it.live("stores bounded fixed-size segments instead of one growing query blob", () => {
		const reads: string[] = []
		const writes: Array<{ key: string; value: unknown }> = []
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: (_bucket, key) =>
				Effect.sync(() => {
					reads.push(key)
					return undefined
				}),
			put: (_bucket, key, value) =>
				Effect.sync(() => {
					writes.push({ key, value })
				}),
			delete: () => Effect.void,
		}
		const request = {
			orgId,
			dataScopeKey: "all",
			query: { source: "traces", kind: "timeseries" },
			bucketSeconds: 60,
			startMs: 0,
			endMs: 5 * MIN,
		}
		const compute = ({ startMs, endMs }: { startMs: number; endMs: number }) => {
			const points: TimeseriesPoint[] = []
			for (let cursor = startMs; cursor < endMs; cursor += MIN) {
				points.push(point(DateTime.formatIso(DateTime.makeUnsafe(cursor)), { v: cursor }))
			}
			return Effect.succeed(points)
		}

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const outcome = yield* svc.getOrComputeBuckets(request, compute)

			assert.strictEqual(reads.length, 3)
			assert.strictEqual(writes.length, 3)
			assert.strictEqual(outcome.segmentsMissed, 3)
			for (const write of writes) {
				const segment = write.value as BucketCacheSegmentData
				assert.isAtMost(segment.buckets.length, 2)
				assert.strictEqual(segment.segmentEndMs - segment.segmentStartMs, 2 * MIN)
			}
		}).pipe(
			Effect.provide(makeBucketTestLive(backend, makeConfig({ QE_BUCKET_CACHE_SEGMENT_BUCKETS: "2" }))),
		)
	})

	it.live("repopulates a timed-out segment with fresh settled buckets only", () => {
		const writes: BucketCacheSegmentData[] = []
		let computes = 0
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () => Effect.never,
			put: (_bucket, _hash, value) =>
				Effect.sync(() => {
					writes.push(value as BucketCacheSegmentData)
				}),
			delete: () => Effect.void,
		}
		const request = {
			orgId,
			dataScopeKey: "all",
			query: { source: "logs", kind: "timeseries" },
			bucketSeconds: 60,
			startMs: 0,
			endMs: 2 * MIN,
		}

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const outcome = yield* svc.getOrComputeBuckets(request, () => {
				computes++
				return Effect.succeed([point(DateTime.formatIso(DateTime.makeUnsafe(0)), { v: 1 })])
			})

			assert.strictEqual(computes, 1)
			assert.strictEqual(outcome.segmentsTimedOut, 1)
			assert.strictEqual(outcome.warehouseQueryCount, 1)

			// A read that never answered leaves the stored contents unknown, so the
			// write must carry only the freshly computed (settled, immutable)
			// buckets — never a merge that would present an empty read as the whole
			// segment. Writing nothing at all would leave the segment permanently
			// cold under sustained timeouts.
			assert.strictEqual(writes.length, 1)
			assert.deepStrictEqual(
				Arr.map(Arr.getUnsafe(writes, 0).buckets, (b) => b.startMs),
				[0, MIN],
			)
		}).pipe(Effect.provide(makeBucketTestLive(backend, makeConfig(), 10)), Effect.timeout(200))
	})

	it.live("caches explicit empty-bucket coverage for sparse query results", () => {
		let computes = 0
		const request = {
			orgId,
			dataScopeKey: "all",
			query: { source: "metrics", kind: "timeseries", filter: "no matches" },
			bucketSeconds: 60,
			startMs: 0,
			endMs: 3 * MIN,
		}

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const compute = () => {
				computes++
				return Effect.succeed([] as ReadonlyArray<TimeseriesPoint>)
			}
			const first = yield* svc.getOrComputeBuckets(request, compute)
			const second = yield* svc.getOrComputeBuckets(request, compute)

			assert.strictEqual(computes, 1)
			assert.strictEqual(first.warehouseQueryCount, 1)
			assert.strictEqual(second.bucketsHit, 3)
			assert.strictEqual(second.warehouseQueryCount, 0)
			assert.deepStrictEqual(second.points, [])
		}).pipe(Effect.provide(BucketTestLive))
	})

	// Uses a real wall-clock sleep to keep both fibers in-flight simultaneously,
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
		const compute = ({ startMs, endMs }: { startMs: number; endMs: number }) => {
			computeCalls++
			const out: TimeseriesPoint[] = []
			for (let t = startMs; t < endMs; t += MIN) {
				out.push(point(DateTime.formatIso(DateTime.makeUnsafe(t)), { v: t }))
			}
			return Effect.sleep("5 millis").pipe(Effect.as(out))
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

	it.effect(
		"aligns mid-bucket fluxBoundaryMs down to bucketMs and never persists buckets past flux",
		() => {
			const computeCalls: Array<{ startMs: number; endMs: number }> = []
			const persistedSegments: BucketCacheSegmentData[] = []
			const inner = makeMemoryBackend()
			const backend: EdgeCacheBackend = {
				name: inner.name,
				get: inner.get,
				put: (b, key, value, ttl, nowMs) =>
					Effect.sync(() => {
						persistedSegments.push(value as BucketCacheSegmentData)
					}).pipe(Effect.andThen(inner.put(b, key, value, ttl, nowMs))),
				delete: inner.delete,
			}
			// Simulate ClickHouse aggregating only events in [startMs, endMs]:
			// a full 60s bucket has value 60; a split half-bucket has value 30.
			const compute = ({ startMs, endMs }: { startMs: number; endMs: number }) => {
				computeCalls.push({ startMs, endMs })
				const out: TimeseriesPoint[] = []
				const first = floor(startMs / MIN) * MIN
				for (let t = first; t < endMs; t += MIN) {
					const overlap =
						Num.ReducerMin.combine(endMs, t + MIN) - Num.ReducerMax.combine(startMs, t)
					out.push(point(DateTime.formatIso(DateTime.makeUnsafe(t)), { v: overlap / 1000 }))
				}
				return Effect.succeed(out)
			}

			return Effect.gen(function* () {
				// Now = 03:30, fluxSeconds = 60 → raw flux boundary is 02:30 (mid-bucket).
				// Flooring fluxBoundaryMs to 02:00 keeps [02:00, 03:00) intact and uncached,
				// while touching settled + live gaps coalesce into a single warehouse query.
				yield* TestClock.setTime(3 * MIN + 30_000)
				const fluxBoundaryMs = 2 * MIN
				const svc = yield* BucketCacheService
				const outcome = yield* svc.getOrComputeBuckets(
					{
						orgId,
						dataScopeKey: "all",
						query: { source: "traces", kind: "timeseries", midBucketFlux: true },
						bucketSeconds: 60,
						startMs: 0,
						endMs: 3 * MIN + 30_000,
					},
					compute,
				)

				assert.deepStrictEqual(computeCalls, [{ startMs: 0, endMs: 3 * MIN + 30_000 }])
				assert.deepStrictEqual(
					Arr.map(outcome.points, (p) => [p.bucket, p.series.v]),
					[
						[DateTime.formatIso(DateTime.makeUnsafe(0)), 60],
						[DateTime.formatIso(DateTime.makeUnsafe(MIN)), 60],
						[DateTime.formatIso(DateTime.makeUnsafe(2 * MIN)), 60],
						[DateTime.formatIso(DateTime.makeUnsafe(3 * MIN)), 30],
					],
				)
				assert.strictEqual(persistedSegments.length, 1)
				const persistedBuckets = Arr.flatMap(persistedSegments, (segment) => segment.buckets)
				assert.deepStrictEqual(
					Arr.map(persistedBuckets, (b) => b.startMs),
					[0, MIN],
				)
				for (const persisted of persistedBuckets) {
					assert.isAtMost(persisted.endMs, fluxBoundaryMs)
				}
			}).pipe(
				Effect.provide(
					makeBucketTestLive(backend, makeConfig({ QE_BUCKET_CACHE_FLUX_SECONDS: "60" })),
				),
			)
		},
	)

	it.effect("skips guaranteed-miss segment reads at or past fluxBoundaryMs", () => {
		const readKeys: string[] = []
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: (_bucket, key) =>
				Effect.sync(() => {
					readKeys.push(key)
					return undefined
				}),
			put: () => Effect.void,
			delete: () => Effect.void,
		}

		return Effect.gen(function* () {
			// Segment size = 2 buckets = 2m. Now = 3m, fluxSeconds = 60 -> fluxBoundaryMs = 2m.
			// Range [0, 4m) spans segment 0 (< 2m) and segment 2m (>= 2m). Only segment 0 is read.
			yield* TestClock.setTime(3 * MIN)
			const svc = yield* BucketCacheService
			yield* svc.getOrComputeBuckets(
				{
					orgId,
					dataScopeKey: "all",
					query: { source: "traces", kind: "timeseries", skipPastFlux: true },
					bucketSeconds: 60,
					startMs: 0,
					endMs: 4 * MIN,
				},
				() => Effect.succeed([]),
			)
			assert.strictEqual(readKeys.length, 1)
			assert.isTrue(Str.endsWith(":0")(Arr.getUnsafe(readKeys, 0)))
		}).pipe(
			Effect.provide(
				makeBucketTestLive(
					backend,
					makeConfig({ QE_BUCKET_CACHE_FLUX_SECONDS: "60", QE_BUCKET_CACHE_SEGMENT_BUCKETS: "2" }),
				),
			),
		)
	})

	it.live("defers segment rawPut writes through EdgeCacheWriteDeferral when provided", () => {
		const puts: string[] = []
		const deferred: Array<Effect.Effect<void>> = []
		const inner = makeMemoryBackend()
		const backend: EdgeCacheBackend = {
			name: inner.name,
			get: inner.get,
			put: (b, key, value, ttl, nowMs) =>
				Effect.sync(() => {
					puts.push(key)
				}).pipe(Effect.andThen(inner.put(b, key, value, ttl, nowMs))),
			delete: inner.delete,
		}

		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const request = {
				orgId,
				dataScopeKey: "all",
				query: { source: "traces", kind: "timeseries", deferredPut: true },
				bucketSeconds: 60,
				startMs: 0,
				endMs: 2 * MIN,
			}
			yield* svc
				.getOrComputeBuckets(request, () =>
					Effect.succeed([
						point(DateTime.formatIso(DateTime.makeUnsafe(0)), { v: 1 }),
						point(DateTime.formatIso(DateTime.makeUnsafe(MIN)), { v: 2 }),
					]),
				)
				.pipe(
					Effect.provideService(EdgeCacheWriteDeferral, (work) =>
						Effect.sync(() => {
							deferred.push(work)
						}),
					),
				)

			assert.strictEqual(puts.length, 0)
			assert.strictEqual(deferred.length, 1)

			yield* Effect.forEach(deferred, (work) => work, { discard: true })
			assert.strictEqual(puts.length, 1)

			// Subsequent read observes the populated segment.
			const hit = yield* svc.getOrComputeBuckets(request, () => Effect.succeed([]))
			assert.strictEqual(hit.bucketsHit, 2)
			assert.strictEqual(hit.warehouseQueryCount, 0)
		}).pipe(Effect.provide(makeBucketTestLive(backend)))
	})

	it.live(
		"does not let an inclusive sub-range end boundary clobber an adjacent cached bucket on backward pan",
		() => {
			const base = {
				orgId,
				dataScopeKey: "all",
				query: { source: "traces", kind: "timeseries", backwardPan: true },
				bucketSeconds: 60,
			}

			return Effect.gen(function* () {
				const svc = yield* BucketCacheService

				// Step 1: warm [2m, 4m) with authoritative cached values.
				yield* svc.getOrComputeBuckets({ ...base, startMs: 2 * MIN, endMs: 4 * MIN }, () =>
					Effect.succeed([
						point(DateTime.formatIso(DateTime.makeUnsafe(2 * MIN)), { v: 100 }),
						point(DateTime.formatIso(DateTime.makeUnsafe(3 * MIN)), { v: 200 }),
					]),
				)

				// Step 2: pan backward to [0, 4m). ClickHouse's inclusive `<= endTime` on
				// missing range [0, 2m) emits a spurious/partial point at 2m ({ v: 1 }).
				const panned = yield* svc.getOrComputeBuckets(
					{ ...base, startMs: 0, endMs: 4 * MIN },
					({ startMs, endMs }) => {
						assert.deepStrictEqual({ startMs, endMs }, { startMs: 0, endMs: 2 * MIN })
						return Effect.succeed([
							point(DateTime.formatIso(DateTime.makeUnsafe(0)), { v: 10 }),
							point(DateTime.formatIso(DateTime.makeUnsafe(MIN)), { v: 20 }),
							point(DateTime.formatIso(DateTime.makeUnsafe(2 * MIN)), { v: 1 }),
						])
					},
				)

				assert.deepStrictEqual(
					Arr.map(panned.points, (p) => [p.bucket, p.series.v]),
					[
						[DateTime.formatIso(DateTime.makeUnsafe(0)), 10],
						[DateTime.formatIso(DateTime.makeUnsafe(MIN)), 20],
						// Cached bucket at 2m must remain 100, never overwritten by the boundary point.
						[DateTime.formatIso(DateTime.makeUnsafe(2 * MIN)), 100],
						[DateTime.formatIso(DateTime.makeUnsafe(3 * MIN)), 200],
					],
				)
			}).pipe(Effect.provide(BucketTestLive))
		},
	)

	it.live("matches a fresh scan while sliding, shrinking and expanding across sparse segments", () =>
		Effect.gen(function* () {
			const svc = yield* BucketCacheService
			// One event per second except for an empty minute and a sparse tail.
			const events = Arr.filter(
				Array.from({ length: 12 * 60 }, (_, i) => i * 1000),
				(ms) => ms < 3 * MIN || (ms >= 4 * MIN && ms < 11 * MIN + 5_000),
			)
			for (const bucketSeconds of [15, 60]) {
				const step = bucketSeconds * 1000
				const scan = ({ startMs, endMs }: TimeRange) => {
					const counts = new Map<number, number>()
					for (const ms of events) {
						if (ms < startMs || ms >= endMs) continue
						const bucket = floor(ms / step) * step
						counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
					}
					return Array.from(counts, ([ms, count]) =>
						point(DateTime.formatIso(DateTime.makeUnsafe(ms)), { count }),
					)
				}
				const windows = [
					[0, 12 * MIN],
					[0, 11 * MIN + 125],
					[15_750, 9 * MIN + 250],
					[3 * MIN, 4 * MIN],
					[5 * MIN - 125, 6 * MIN + 125],
					[0, 11 * MIN],
					[0, 12 * MIN],
				] as const
				for (const [index, [startMs, endMs]] of windows.entries()) {
					const request = {
						orgId,
						dataScopeKey: "all",
						query: { kind: "timeseries" },
						bucketSeconds,
						startMs,
						endMs,
					}
					const result = yield* svc.getOrComputeBuckets(request, (range) =>
						Effect.succeed(scan(range)),
					)
					assert.deepStrictEqual(result.points, scan(request))
					// The cold scan covered every full bucket, including the empty ones.
					const fullBuckets = floor(endMs / step) - ceil(startMs / step)
					assert.strictEqual(result.bucketsHit, index === 0 ? 0 : fullBuckets)
					assert.isAtMost(result.warehouseQueryCount, 2)
				}
			}
		}).pipe(
			Effect.provide(
				BucketLive.pipe(Layer.provide(makeConfig({ QE_BUCKET_CACHE_SEGMENT_BUCKETS: "4" }))),
			),
		),
	)

	it.live("uses an empty fresh result immediately when a fill spans a cached bucket", () =>
		Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const request = {
				orgId,
				dataScopeKey: "all",
				query: { kind: "timeseries" },
				bucketSeconds: 60,
				startMs: 0,
				endMs: 3 * MIN,
			}
			yield* svc.getOrComputeBuckets({ ...request, startMs: MIN, endMs: 2 * MIN }, () =>
				Effect.succeed([point(DateTime.formatIso(DateTime.makeUnsafe(MIN)), { v: 3 })]),
			)
			const refreshed = yield* svc.getOrComputeBuckets(request, (range) => {
				assert.deepStrictEqual(range, { startMs: 0, endMs: 3 * MIN })
				return Effect.succeed([])
			})
			const again = yield* svc.getOrComputeBuckets(request, () => Effect.die("expected a full hit"))
			assert.deepStrictEqual(again.points, [])
			assert.deepStrictEqual(refreshed.points, again.points)
		}).pipe(Effect.provide(BucketTestLive)),
	)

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

	it.live("keeps the first partial bucket when request.startMs is not bucket-aligned", () => {
		return Effect.gen(function* () {
			const svc = yield* BucketCacheService
			const outcome = yield* svc.getOrComputeBuckets(
				{
					orgId,
					dataScopeKey: "all",
					query: { source: "traces", kind: "timeseries", unalignedStart: true },
					bucketSeconds: 60,
					startMs: 30_000,
					endMs: 3 * MIN,
				},
				() =>
					Effect.succeed([
						// ClickHouse `toStartOfInterval` buckets [00:30, 01:00) at 00:00.
						point(DateTime.formatIso(DateTime.makeUnsafe(0)), { v: 5 }),
						point(DateTime.formatIso(DateTime.makeUnsafe(MIN)), { v: 10 }),
						point(DateTime.formatIso(DateTime.makeUnsafe(2 * MIN)), { v: 15 }),
					]),
			)

			assert.deepStrictEqual(
				Arr.map(outcome.points, (p) => [p.bucket, p.series.v]),
				[
					[DateTime.formatIso(DateTime.makeUnsafe(0)), 5],
					[DateTime.formatIso(DateTime.makeUnsafe(MIN)), 10],
					[DateTime.formatIso(DateTime.makeUnsafe(2 * MIN)), 15],
				],
			)
		}).pipe(Effect.provide(BucketTestLive))
	})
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

	it.effect("does not restore an early fill after increasing the live window", () =>
		Effect.gen(function* () {
			const backend = makeMemoryBackend()
			const read = (flux: number, count: number) =>
				Effect.flatMap(BucketCacheService, (svc) =>
					svc.getOrComputeBuckets(request, () =>
						Effect.succeed([point(DateTime.formatIso(DateTime.makeUnsafe(0)), { count })]),
					),
				).pipe(
					Effect.provide(
						makeBucketTestLive(
							backend,
							makeConfig({ QE_BUCKET_CACHE_FLUX_SECONDS: String(flux) }),
						),
					),
				)
			yield* TestClock.setTime(2 * MIN)
			yield* read(60, 1)
			yield* TestClock.setTime(3 * MIN)
			const live = yield* read(300, 2)
			yield* TestClock.setTime(6 * MIN)
			const settled = yield* read(300, 2)
			assert.strictEqual(settled.warehouseQueryCount, 1)
			assert.deepStrictEqual(settled.points, live.points)
			assert.strictEqual((yield* read(300, 3)).warehouseQueryCount, 0)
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

	it.effect("counts deferred write time against the original fill lifetime", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(5 * MIN)
			const svc = yield* BucketCacheService
			const deferred: Array<Effect.Effect<void>> = []
			yield* svc
				.getOrComputeBuckets(request, () => Effect.succeed([]))
				.pipe(
					Effect.provideService(EdgeCacheWriteDeferral, (work) =>
						Effect.sync(() => {
							deferred.push(work)
						}),
					),
				)
			yield* TestClock.adjust("30 seconds")
			yield* Arr.getUnsafe(deferred, 0)
			assert.strictEqual(
				(yield* svc.getOrComputeBuckets(request, () => Effect.succeed([]))).bucketsReused,
				1,
			)
			yield* TestClock.adjust("30 seconds")
			assert.strictEqual(
				(yield* svc.getOrComputeBuckets(request, () => Effect.succeed([]))).bucketsReused,
				0,
			)
		}).pipe(
			Effect.provide(
				makeBucketTestLive(makeMemoryBackend(), makeConfig({ QE_BUCKET_CACHE_TTL_SECONDS: "60" })),
			),
		),
	)
})
