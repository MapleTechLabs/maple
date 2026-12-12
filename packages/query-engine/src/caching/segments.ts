import type { OrgId } from "@maple/domain"
import type { TimeseriesPoint } from "@maple/domain/query-engine"
import { canonicalJSON, normalizeCacheSetArrays } from "@maple/query-client"
import { Array as Arr, String as Str } from "effect"
import type { BucketCacheSegmentData, CachedBucket } from "./types"

export const CACHE_VERSION = 2 as const
export const segmentKey = (orgId: OrgId, fingerprint: string, segmentStartMs: number) =>
	`v${CACHE_VERSION}:${orgId}:${fingerprint}:${segmentStartMs}`

const sha256Hex = async (input: string): Promise<string> => {
	const bytes = new TextEncoder().encode(input)
	const digest = await crypto.subtle.digest("SHA-256", bytes)
	const view = new Uint8Array(digest)
	let out = ""
	for (const byte of view) {
		out += Str.padStart(2, "0")(byte.toString(16))
	}
	return out
}

export const generateFingerprint = async (
	orgId: OrgId | string,
	dataScopeKey: string,
	query: unknown,
	bucketSeconds: number,
): Promise<string> => {
	const canonical = canonicalJSON({
		orgId,
		dataScopeKey,
		query: normalizeCacheSetArrays(query),
		bucketSeconds,
	})
	return sha256Hex(canonical)
}

export const isBucketCacheSegmentData = (
	value: unknown,
	expected: {
		readonly fingerprint: string
		readonly bucketSeconds: number
		readonly bucketMs: number
		readonly segmentStartMs: number
		readonly segmentEndMs: number
	},
): value is BucketCacheSegmentData => {
	if (value === null || typeof value !== "object") return false
	const data = value as Partial<BucketCacheSegmentData>
	if (
		data.version !== CACHE_VERSION ||
		data.fingerprint !== expected.fingerprint ||
		data.bucketSeconds !== expected.bucketSeconds ||
		data.segmentStartMs !== expected.segmentStartMs ||
		data.segmentEndMs !== expected.segmentEndMs ||
		!Arr.isArray(data.buckets)
	) {
		return false
	}
	return Arr.every<CachedBucket>(data.buckets, (cachedBucket) => {
		if (cachedBucket === null || typeof cachedBucket !== "object") return false
		return (
			Number.isFinite(cachedBucket.startMs) &&
			Number.isFinite(cachedBucket.endMs) &&
			cachedBucket.startMs >= expected.segmentStartMs &&
			cachedBucket.endMs <= expected.segmentEndMs &&
			cachedBucket.endMs - cachedBucket.startMs === expected.bucketMs &&
			cachedBucket.startMs % expected.bucketMs === 0 &&
			Arr.isArray(cachedBucket.points) &&
			Arr.every(cachedBucket.points, (point: unknown) => {
				if (point === null || typeof point !== "object") return false
				const candidate = point as Partial<TimeseriesPoint>
				return (
					typeof candidate.bucket === "string" &&
					candidate.series !== null &&
					typeof candidate.series === "object"
				)
			})
		)
	})
}
