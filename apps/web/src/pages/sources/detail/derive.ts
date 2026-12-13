import { floor } from "@maple/math"
import type { V2SourceUsage } from "@maple/domain/http/v2"
import { Number as Num, DateTime, Option, Array as Arr } from "effect"

const HOUR_MS = 3_600_000

/** The API's ISO timestamps always parse; `NaN` mirrors `new Date(bad).getTime()` otherwise. */
const epochOf = (iso: string): number =>
	Option.getOrElse(Option.map(DateTime.make(iso), DateTime.toEpochMillis), () => Number.NaN)

export type UsageRow = Readonly<{ bucket: string; Spans: number; Logs: number; Metrics: number }>

/** 24 hourly rows ending at the window's end; hours the API omitted count as zero. */
export const usageRows = (usage: V2SourceUsage): ReadonlyArray<UsageRow> => {
	// `window_end` is exclusive: the last row is the hour holding the instant before it.
	const end = Num.multiply(
		floor(Num.divideUnsafe(Num.decrement(epochOf(usage.window_end)), HOUR_MS)),
		HOUR_MS,
	)
	const byHour = new Map(Arr.map(usage.buckets, (bucket) => [epochOf(bucket.hour), bucket]))
	return Array.from({ length: 24 }, (_, index) => {
		const hour = Num.subtract(end, Num.multiply(Num.subtract(23, index), HOUR_MS))
		const bucket = byHour.get(hour)
		return {
			bucket: DateTime.formatIso(DateTime.makeUnsafe(hour)),
			Spans: bucket?.spans ?? 0,
			Logs: bucket?.logs ?? 0,
			Metrics: bucket?.metrics ?? 0,
		}
	})
}

export type UsageTotals = Readonly<{ spans: number; logs: number; metrics: number; bytes: number }>

export const ZERO_USAGE: UsageTotals = { spans: 0, logs: 0, metrics: 0, bytes: 0 }

export const usageTotals = (usage: V2SourceUsage): UsageTotals =>
	Arr.reduce(usage.buckets, ZERO_USAGE, (sum, bucket) => ({
		spans: Num.sum(sum.spans, bucket.spans),
		logs: Num.sum(sum.logs, bucket.logs),
		metrics: Num.sum(sum.metrics, bucket.metrics),
		bytes: Num.sum(sum.bytes, bucket.bytes),
	}))
