import { floor } from "@maple/math"
import type { TimeseriesPoint } from "@maple/domain/query-engine"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Config,
	Context,
	Effect,
	Layer,
	Option,
	String as Str,
} from "effect"
import { EdgeCacheService, EdgeCacheWriteDeferral, type EdgeCacheServiceApi } from "@maple/cache"
import { cacheOutcome } from "./outcome"
import { alignDown, planFills, segmentsToRead } from "./ranges"
import { bucketsToWrite, groupSettledBuckets } from "./segment-writes"
import { CACHE_VERSION, generateFingerprint, isBucketCacheSegmentData, segmentKey } from "./segments"
import type {
	BucketCacheOutcome,
	BucketCacheRequest,
	BucketCacheSegmentData,
	BucketWindow,
	SegmentRead,
	StoredBucket,
	TimeRange,
} from "./types"

export type {
	BucketCacheOutcome,
	BucketCacheRequest,
	BucketCacheSegmentData,
	BucketedCacheData,
	CachedBucket,
	CoalesceMissingRangesOptions,
	MissingRange,
	TimeRange,
} from "./types"
export { coalesceMissingRanges, findMissingRanges } from "./ranges"
export { mergeAndDeduplicateBuckets, pointsToBuckets } from "./segment-writes"
export { generateFingerprint } from "./segments"

const BUCKET_CACHE_NAMESPACE = "qe-ts-buckets"

export interface BucketCacheServiceApi {
	readonly enabled: boolean
	readonly getOrComputeBuckets: <E, R>(
		request: BucketCacheRequest,
		computeRange: (range: TimeRange) => Effect.Effect<ReadonlyArray<TimeseriesPoint>, E, R>,
		/**
		 * Warm the tenant route once before a multi-range fill. Concurrent
		 * cold lookups can each spend ~2.9s reading the same Postgres config.
		 * Zero or one fill cannot benefit. Keep this Effect outside the request
		 * so cache identity only depends on the query and its scope.
		 */
		prepare?: Effect.Effect<void>,
	) => Effect.Effect<BucketCacheOutcome, E, R>
}

const enabledConfig = Config.Boolean("QE_BUCKET_CACHE_ENABLED").pipe(Config.withDefault(true))
const ttlSecondsConfig = Config.Number("QE_BUCKET_CACHE_TTL_SECONDS").pipe(Config.withDefault(86400))
const fluxSecondsConfig = Config.Number("QE_BUCKET_CACHE_FLUX_SECONDS").pipe(Config.withDefault(60))
const segmentBucketsConfig = Config.Number("QE_BUCKET_CACHE_SEGMENT_BUCKETS").pipe(Config.withDefault(120))
// Do not raise the default above six. Cloudflare counts pending cache.match()
// calls against the Worker's connection limit. Queuing a seventh read consumes
// its timeout budget before it can even start.
// https://developers.cloudflare.com/workers/platform/limits/
const readConcurrencyConfig = Config.Number("QE_BUCKET_CACHE_READ_CONCURRENCY").pipe(Config.withDefault(6))
// Cap how many missing sub-ranges fan out to the warehouse per cache miss. A
// single cold dashboard request only ever splits into a few ranges, but
// "unbounded" let a burst of concurrent misses multiply into a warehouse
// stampede (the mechanism behind the eval-bucket-cache regression). Bound it.
const fillConcurrencyConfig = Config.Number("QE_BUCKET_CACHE_FILL_CONCURRENCY").pipe(Config.withDefault(4))

interface SegmentContext {
	readonly orgId: BucketCacheRequest["orgId"]
	readonly fingerprint: string
	readonly bucketSeconds: number
	readonly window: BucketWindow
	readonly ttlSeconds: number
	readonly fluxSeconds: number
}

const readSegment = (
	cache: EdgeCacheServiceApi,
	{ orgId, fingerprint, bucketSeconds, window, ttlSeconds, fluxSeconds }: SegmentContext,
	segmentStartMs: number,
): Effect.Effect<SegmentRead> => {
	const key = segmentKey(orgId, fingerprint, segmentStartMs)
	return cache.rawGetDetailed<unknown>(BUCKET_CACHE_NAMESPACE, key).pipe(
		Effect.zipWith(Clock.currentTimeMillis, (read, nowMs): SegmentRead => {
			if (read.status !== "hit" || Option.isNone(read.value)) {
				return { segmentStartMs, status: read.status, buckets: [] }
			}
			const data = read.value.value
			const valid = isBucketCacheSegmentData(data, {
				fingerprint,
				bucketSeconds,
				bucketMs: window.bucketMs,
				segmentStartMs,
				segmentEndMs: Num.sum(segmentStartMs, window.segmentMs),
			})
			if (!valid) return { segmentStartMs, status: "miss", buckets: [] }
			// Limit by both the original expiry and today's policy. Never reuse
			// a future-dated fill if two workers disagree about the current time.
			const buckets = Arr.filter(
				data.buckets,
				(bucket) =>
					bucket.fetchedAtMs >= Num.sum(bucket.endMs, Num.multiply(fluxSeconds, 1000)) &&
					bucket.fetchedAtMs <= nowMs &&
					nowMs < bucket.expiresAtMs &&
					Num.subtract(nowMs, bucket.fetchedAtMs) < Num.multiply(ttlSeconds, 1000),
			)
			return { segmentStartMs, status: buckets.length > 0 ? "hit" : "miss", buckets }
		}),
		Effect.catch((error) =>
			Effect.logWarning("Bucket cache segment read failed").pipe(
				Effect.annotateLogs({
					fingerprint: Str.slice(0, 12)(fingerprint),
					orgId,
					segmentStartMs,
					error: error.cause,
				}),
				Effect.as({ segmentStartMs, status: "error", buckets: [] } as const),
			),
		),
	)
}

const writeSegment = (
	cache: EdgeCacheServiceApi,
	{ orgId, fingerprint, bucketSeconds, window, ttlSeconds }: SegmentContext,
	segmentStartMs: number,
	buckets: ReadonlyArray<StoredBucket>,
) => {
	const key = segmentKey(orgId, fingerprint, segmentStartMs)
	const payload: BucketCacheSegmentData = {
		version: CACHE_VERSION,
		fingerprint,
		bucketSeconds,
		segmentStartMs,
		segmentEndMs: Num.sum(segmentStartMs, window.segmentMs),
		buckets,
	}
	return cache.rawPut(BUCKET_CACHE_NAMESPACE, key, payload, ttlSeconds).pipe(
		Effect.tapError((error) =>
			Effect.logWarning("Bucket cache segment write failed").pipe(
				Effect.annotateLogs({
					fingerprint: Str.slice(0, 12)(fingerprint),
					orgId,
					segmentStartMs,
					bucketCount: buckets.length,
					error: error.cause,
				}),
			),
		),
		Effect.ignore,
	)
}

const annotateOutcome = (outcome: BucketCacheOutcome) => {
	const coverageRatio =
		outcome.requestedBuckets === 0 ? 1 : Num.divideUnsafe(outcome.bucketsHit, outcome.requestedBuckets)
	return Effect.annotateCurrentSpan({
		"cache.requestedBuckets": outcome.requestedBuckets,
		"cache.bucketsHit": outcome.bucketsHit,
		"cache.bucketsReused": outcome.bucketsReused,
		"cache.reuse_ratio":
			outcome.requestedBuckets === 0
				? 1
				: Num.divideUnsafe(outcome.bucketsReused, outcome.requestedBuckets),
		"cache.bucketsMissed": outcome.bucketsMissed,
		"cache.coverage_ratio": coverageRatio,
		"cache.missingRangeCount": outcome.missingRangeCount,
		"cache.warehouse_query_count": outcome.warehouseQueryCount,
		"cache.warehouse_avoided": outcome.warehouseQueryCount === 0,
		"cache.segments_hit": outcome.segmentsHit,
		"cache.segments_missed": outcome.segmentsMissed,
		"cache.segments_timed_out": outcome.segmentsTimedOut,
		"cache.segments_skipped": outcome.segmentsSkipped,
		"cache.segments_errored": outcome.segmentsErrored,
	})
}

export class BucketCacheService extends Context.Service<BucketCacheService, BucketCacheServiceApi>()(
	"@maple/query-engine/caching/BucketCacheService",
	{
		make: Effect.gen(function* () {
			const edgeCache = yield* EdgeCacheService
			const enabled = yield* enabledConfig
			const ttlSeconds = yield* ttlSecondsConfig
			const fluxSeconds = yield* fluxSecondsConfig
			const configuredFillConcurrency = yield* fillConcurrencyConfig
			const configuredSegmentBucketCount = yield* segmentBucketsConfig
			const configuredReadConcurrency = yield* readConcurrencyConfig
			const fillConcurrency = Num.ReducerMax.combine(1, floor(configuredFillConcurrency))
			const segmentBucketCount = Num.ReducerMax.combine(1, floor(configuredSegmentBucketCount))
			const readConcurrency = Num.ReducerMax.combine(1, floor(configuredReadConcurrency))

			const getOrComputeBuckets = Effect.fn("BucketCacheService.getOrComputeBuckets")(function* <E, R>(
				request: BucketCacheRequest,
				computeRange: (range: TimeRange) => Effect.Effect<ReadonlyArray<TimeseriesPoint>, E, R>,
				prepare?: Effect.Effect<void>,
			) {
				const bucketMs = Num.multiply(request.bucketSeconds, 1000)
				const segmentMs = Num.multiply(bucketMs, segmentBucketCount)
				// Align down to a bucket boundary so `findMissingRanges` never splits a
				// single bucket across the cachable prefix and the live-tail query.
				const currentTimeMs = yield* Clock.currentTimeMillis
				const fluxBoundaryMs = alignDown(
					Num.subtract(currentTimeMs, Num.multiply(fluxSeconds, 1000)),
					bucketMs,
				)

				const { orgId, bucketSeconds, startMs, endMs } = request
				const window: BucketWindow = { startMs, endMs, bucketMs, segmentMs, fluxBoundaryMs }
				const fingerprint = yield* Effect.promise(() =>
					generateFingerprint(orgId, request.dataScopeKey, request.query, bucketSeconds),
				)
				const segment = { orgId, fingerprint, bucketSeconds, window, ttlSeconds, fluxSeconds }
				yield* Effect.annotateCurrentSpan({
					"cache.fingerprint": Str.slice(0, 12)(fingerprint),
					"cache.bucketSeconds": bucketSeconds,
					"cache.rangeMs": Num.subtract(endMs, startMs),
					orgId,
				})

				// Keep I/O request-local. A Worker isolate cannot await another
				// request's cold miss, even when both share a cache key.
				return yield* Effect.gen(function* () {
					const reads = yield* Effect.forEach(
						segmentsToRead(window),
						(start) => readSegment(edgeCache, segment, start),
						{ concurrency: readConcurrency },
					)
					const plan = planFills(window, reads)
					if (prepare !== undefined && plan.ranges.length > 1) yield* prepare
					// Start the TTL when we query the warehouse, before any deferred writes.
					const fetchedAtMs = yield* Clock.currentTimeMillis
					const fills = yield* Effect.forEach(
						plan.ranges,
						(range) => computeRange(range).pipe(Effect.map((points) => ({ range, points }))),
						{ concurrency: fillConcurrency },
					)

					const fresh = groupSettledBuckets(window, fills, fetchedAtMs, ttlSeconds)
					if (fresh.size > 0) {
						const previous = new Map<number, SegmentRead>()
						for (const read of reads) previous.set(read.segmentStartMs, read)
						const writeSegments = Effect.forEach(
							fresh,
							([start, buckets]) =>
								writeSegment(
									edgeCache,
									segment,
									start,
									bucketsToWrite(previous.get(start), buckets),
								),
							{ concurrency: readConcurrency, discard: true },
						)
						const deferWrite = yield* EdgeCacheWriteDeferral
						const context = yield* Effect.context()
						yield* deferWrite(Effect.provideContext(writeSegments, context))
					}

					const outcome = cacheOutcome(window, reads, plan, fills)
					yield* annotateOutcome(outcome)
					return outcome
				}).pipe(
					Effect.withSpan("BucketCacheService.readOrCompute", {
						attributes: { "cache.segmentBucketCount": segmentBucketCount },
					}),
				)
			})

			return { enabled, getOrComputeBuckets } satisfies BucketCacheServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
