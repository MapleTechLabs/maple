// Time helpers for the local query layer and for rendering warehouse timestamps.
//
// The CH query builders accept `startTime` / `endTime` as ClickHouse DateTime
// strings (`'YYYY-MM-DD HH:MM:SS'`, UTC); chDB returns tz-less UTC strings too.
// Everything the user reads is rendered in the browser's local zone.

import { floor } from "@maple/math"
import { Number as Num, DateTime, Option, Array as Arr } from "effect"
import { computeBucketSeconds, formatWarehouseDateTime } from "@maple/query-client"
import { toEpochMs } from "@maple/ui/lib/time-format"

/** Format an epoch-ms instant as a ClickHouse DateTime string (UTC, second precision). */
export function toClickHouseDateTime(epochMs: number): string {
	return formatWarehouseDateTime(epochMs)
}

export interface TimeBounds {
	startTime: string
	endTime: string
}

// Time-range presets drive the range select in every toolbar.

export interface TimeRange {
	readonly key: string
	readonly label: string
	readonly minutes: number
}

export const TIME_RANGES: Arr.NonEmptyReadonlyArray<TimeRange> = [
	{ key: "5m", label: "5M", minutes: 5 },
	{ key: "15m", label: "15M", minutes: 15 },
	{ key: "30m", label: "30M", minutes: 30 },
	{ key: "1h", label: "1H", minutes: 60 },
	{ key: "6h", label: "6H", minutes: Num.multiply(6, 60) },
	{ key: "12h", label: "12H", minutes: Num.multiply(12, 60) },
	{ key: "24h", label: "24H", minutes: Num.multiply(24, 60) },
	{ key: "7d", label: "7D", minutes: Num.multiply(Num.multiply(7, 24), 60) },
	{ key: "30d", label: "30D", minutes: Num.multiply(Num.multiply(30, 24), 60) },
]

/** A local store is usually minutes old, so the default window is short enough to chart it. */
export const DEFAULT_RANGE = "1h"

/** The widest preset: what "widen the range" jumps to. */
export const WIDEST_RANGE = "30d"

const MINUTE_MS = Num.multiply(60, 1000)
/** Upper-bound pad so rows stamped slightly ahead (clock skew) or after the anchor still match. */
const END_PAD_MS = Num.multiply(60, MINUTE_MS)

export function isRangeKey(value: string | null | undefined): value is string {
	return Arr.some(TIME_RANGES, (range) => range.key === value)
}

export function resolveRange(key: string | undefined): TimeRange {
	return Arr.findFirst(TIME_RANGES, (r) => r.key === key).pipe(
		Option.orElse(() => Arr.findFirst(TIME_RANGES, (r) => r.key === DEFAULT_RANGE)),
		Option.getOrElse(() => Arr.headNonEmpty(TIME_RANGES)),
	)
}

/** Floor an instant to its minute, so anchors taken seconds apart share one query key. */
export function snapToMinute(epochMs: number): number {
	return Num.multiply(floor(Num.divideUnsafe(epochMs, MINUTE_MS)), MINUTE_MS)
}

/** Resolve a range key to ClickHouse DateTime bounds, padding the upper bound for clock skew. */
export function boundsForRange(
	key: string | undefined,
	anchorMs = DateTime.nowUnsafe().epochMilliseconds,
): TimeBounds {
	const range = resolveRange(key)
	return {
		startTime: toClickHouseDateTime(Num.subtract(anchorMs, Num.multiply(range.minutes, MINUTE_MS))),
		endTime: toClickHouseDateTime(Num.sum(anchorMs, END_PAD_MS)),
	}
}

/**
 * Parse a chDB UTC datetime string (tz-less, optional fraction) to epoch-ms.
 * Returns `null` for empty/invalid input or the zero date chDB emits for an
 * empty aggregate.
 */
/** A warehouse timestamp: a decoded `DateTime.Utc`, or the string ClickHouse sent. */
export type WarehouseTime = DateTime.Utc | string | null | undefined

export function parseClickHouseDateTime(chDateTime: WarehouseTime): number | null {
	if (chDateTime == null || chDateTime === "") return null
	const ms = DateTime.isDateTime(chDateTime) ? DateTime.toEpochMillis(chDateTime) : toEpochMs(chDateTime)
	return Number.isFinite(ms) && ms > 0 ? ms : null
}

/** The stored value, verbatim and zone-marked, for `title` tooltips and copy. */
export function formatUtcTitle(chDateTime: WarehouseTime): string {
	if (chDateTime == null || chDateTime === "") return ""
	return DateTime.isDateTime(chDateTime) ? DateTime.formatIso(chDateTime) : `${chDateTime} UTC`
}

export interface ChartWindow {
	readonly startMs: number
	readonly endMs: number
	readonly bucketSeconds: number
}

/**
 * The span a chart actually draws: the selected range clipped to when data
 * first appeared (a 1h-old store charted at 30D is 59 empty buckets and one
 * point), ending now. Buckets come off the shared ladder, which is aligned
 * with the minutely/hourly rollups so a bucket never straddles two of them.
 */
export function chartWindow(
	bounds: TimeBounds,
	firstSeenMs: number | null,
	nowMs = DateTime.nowUnsafe().epochMilliseconds,
): ChartWindow {
	const rangeStart = toEpochMs(bounds.startTime)
	const endMs = Num.ReducerMin.combine(toEpochMs(bounds.endTime), nowMs)
	const dataStart = firstSeenMs !== null && firstSeenMs > rangeStart ? firstSeenMs : rangeStart
	// Keep at least ten minutes on screen so a first burst still reads as a line,
	// unless the range itself is shorter.
	const startMs = Num.ReducerMin.combine(
		dataStart,
		Num.subtract(
			endMs,
			Num.ReducerMin.combine(Num.multiply(10, MINUTE_MS), Num.subtract(endMs, rangeStart)),
		),
	)
	return {
		startMs,
		endMs,
		// Never below a minute: the minutely rollups can't fill a finer bucket.
		bucketSeconds: computeBucketSeconds(startMs, endMs, {
			targetPoints: 60,
			minBuckets: 6,
			minBucketSeconds: 60,
		}),
	}
}
