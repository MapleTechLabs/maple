import { Number as Num, Clock, Effect, Metric } from "effect"
import type { BucketCacheOutcome } from "@maple/query-engine/caching"
import * as metrics from "@maple/backend-platform/observability/QueryEngineMetrics"

export const recordCacheOutcome = (hit: boolean) =>
	Metric.update(hit ? metrics.cacheHitsTotal : metrics.cacheMissesTotal, 1)

export const recordExecuteDuration = (startMs: number) =>
	Effect.flatMap(Clock.currentTimeMillis, (now) =>
		Metric.update(metrics.executeDurationMs, Num.subtract(now, startMs)),
	)

export const recordBucketCacheOutcome = (outcome: BucketCacheOutcome) =>
	Effect.gen(function* () {
		yield* Metric.update(metrics.bucketCacheBucketsHit, outcome.bucketsHit)
		yield* Metric.update(metrics.bucketCacheBucketsReused, outcome.bucketsReused)
		yield* Metric.update(metrics.bucketCacheBucketsMissed, outcome.bucketsMissed)
		yield* Metric.update(metrics.bucketCacheBucketsRequested, outcome.requestedBuckets)
		yield* Metric.update(metrics.bucketCacheWarehouseQueries, outcome.warehouseQueryCount)
		yield* Metric.update(metrics.bucketCacheSegmentHits, outcome.segmentsHit)
		yield* Metric.update(metrics.bucketCacheSegmentMisses, outcome.segmentsMissed)
		yield* Metric.update(metrics.bucketCacheSegmentTimeouts, outcome.segmentsTimedOut)
		yield* Metric.update(metrics.bucketCacheSegmentErrors, outcome.segmentsErrored)
		yield* Metric.update(metrics.bucketCacheMissingRanges, outcome.missingRangeCount)
		const coverage =
			outcome.requestedBuckets === 0
				? 1
				: Num.divideUnsafe(outcome.bucketsHit, outcome.requestedBuckets)
		yield* Metric.update(metrics.bucketCacheCoverageRatio, coverage)
		const avoided = outcome.warehouseQueryCount === 0
		yield* recordCacheOutcome(avoided)
		yield* Effect.annotateCurrentSpan({
			"cache.hit": avoided,
			"cache.warehouse_avoided": avoided,
			"cache.warehouse_query_count": outcome.warehouseQueryCount,
			"cache.bucketsReused": outcome.bucketsReused,
			"cache.bucketsHit": outcome.bucketsHit,
			"cache.bucketsMissed": outcome.bucketsMissed,
			"cache.missingRangeCount": outcome.missingRangeCount,
		})
	})
