import { Clock, Effect, Metric } from "effect"
import type { BucketCacheOutcome } from "@maple/query-engine/caching"
import * as metrics from "@maple/backend/observability/QueryEngineMetrics"

export const recordCacheOutcome = (hit: boolean) =>
	Metric.update(hit ? metrics.cacheHitsTotal : metrics.cacheMissesTotal, 1)

export const recordExecuteDuration = (startMs: number) =>
	Effect.flatMap(Clock.currentTimeMillis, (now) => Metric.update(metrics.executeDurationMs, now - startMs))

// A live request almost always fetches the latest buckets, even when the cache
// served most of the window. Coverage measures how much work we saved.
const BUCKET_CACHE_HIT_COVERAGE = 0.9

export const recordBucketCacheOutcome = (outcome: BucketCacheOutcome) =>
	Effect.gen(function* () {
		yield* Metric.update(metrics.bucketCacheBucketsHit, outcome.bucketsHit)
		yield* Metric.update(metrics.bucketCacheBucketsMissed, outcome.bucketsMissed)
		yield* Metric.update(metrics.bucketCacheBucketsRequested, outcome.requestedBuckets)
		yield* Metric.update(metrics.bucketCacheWarehouseQueries, outcome.warehouseQueryCount)
		yield* Metric.update(metrics.bucketCacheSegmentHits, outcome.segmentsHit)
		yield* Metric.update(metrics.bucketCacheSegmentMisses, outcome.segmentsMissed)
		yield* Metric.update(metrics.bucketCacheSegmentTimeouts, outcome.segmentsTimedOut)
		yield* Metric.update(metrics.bucketCacheSegmentErrors, outcome.segmentsErrored)
		yield* Metric.update(metrics.bucketCacheMissingRanges, outcome.missingRangeCount)
		const coverage = outcome.requestedBuckets === 0 ? 1 : outcome.bucketsHit / outcome.requestedBuckets
		yield* Metric.update(metrics.bucketCacheCoverageRatio, coverage)
		yield* recordCacheOutcome(coverage >= BUCKET_CACHE_HIT_COVERAGE)
		yield* Effect.annotateCurrentSpan({
			"cache.bucketsHit": outcome.bucketsHit,
			"cache.bucketsMissed": outcome.bucketsMissed,
			"cache.missingRangeCount": outcome.missingRangeCount,
		})
	})
