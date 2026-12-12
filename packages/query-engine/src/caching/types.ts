import type { EdgeCacheReadStatus } from "@maple/cache"
import type { OrgId } from "@maple/domain"
import type { TimeseriesPoint } from "@maple/domain/query-engine"

/**
 * Inclusive start, exclusive end. Epoch milliseconds.
 */
export interface TimeRange {
	readonly startMs: number
	readonly endMs: number
}

/**
 * A cached bucket represents the result points for a step-aligned window.
 * `points` is a readonly slice of `TimeseriesPoint`; bucket keys (ISO 8601)
 * live inside the points themselves.
 */
export interface CachedBucket {
	readonly startMs: number
	readonly endMs: number
	readonly points: ReadonlyArray<TimeseriesPoint>
}

export interface BucketedCacheData {
	readonly version: 1
	readonly fingerprint: string
	readonly bucketSeconds: number
	readonly buckets: ReadonlyArray<CachedBucket>
}

export interface BucketCacheSegmentData {
	readonly version: 2
	readonly fingerprint: string
	readonly bucketSeconds: number
	readonly segmentStartMs: number
	readonly segmentEndMs: number
	readonly buckets: ReadonlyArray<CachedBucket>
}

export interface MissingRange {
	readonly range: TimeRange
	/**
	 * Set by `findMissingRanges`: true when the gap lies wholly at or below
	 * `fluxBoundaryMs`, false when wholly above. After `coalesceMissingRanges`, a
	 * merged span may cross `fluxBoundaryMs` (so `cachable` is true whenever any
	 * merged gap was cachable); write-back always runs `pointsToCoveredBuckets` on
	 * every filled range, which stops at `endMs > fluxBoundaryMs` so live buckets
	 * are never persisted.
	 */
	readonly cachable: boolean
}

export interface CoalesceMissingRangesOptions {
	readonly bucketMs: number
	readonly spanMs: number
	readonly maxRanges?: number
}

export interface BucketCacheOutcome {
	readonly points: ReadonlyArray<TimeseriesPoint>
	readonly requestedBuckets: number
	readonly bucketsHit: number
	readonly bucketsMissed: number
	readonly missingRangeCount: number
	readonly warehouseQueryCount: number
	readonly segmentsHit: number
	readonly segmentsMissed: number
	readonly segmentsTimedOut: number
	/**
	 * Segments whose read the edge cache declined to issue because that bucket's
	 * reads were already timing out. Distinct from `segmentsTimedOut`: the read
	 * never went out, so it cost nothing and held no connection slot. A non-zero
	 * value means the breaker is doing its job — treat it as a signal about
	 * connection pressure, not as a cache failure.
	 */
	readonly segmentsSkipped: number
	readonly segmentsErrored: number
}

export interface BucketCacheRequest {
	readonly orgId: OrgId
	/** The reader's data scope (`Policy.dataScopeKey`), so a namespace-limited role keys apart. */
	readonly dataScopeKey: string
	readonly query: unknown
	readonly bucketSeconds: number
	readonly startMs: number
	readonly endMs: number
}

export interface BucketWindow extends TimeRange {
	readonly bucketMs: number
	readonly segmentMs: number
	readonly fluxBoundaryMs: number
}

export interface SegmentRead {
	readonly segmentStartMs: number
	readonly status: EdgeCacheReadStatus | "error"
	readonly buckets: ReadonlyArray<CachedBucket>
}

export interface FilledRange {
	readonly range: TimeRange
	readonly points: ReadonlyArray<TimeseriesPoint>
}
