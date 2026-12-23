import { formatDurationFromMs, formatNumber, formatPercent } from "./format"
import type { QueryDataUnit } from "@maple/mcp-outputs/structured-types"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"

/** The `HH:mm:ss` of a bucket timestamp, which is all a single-day table row needs. */
export function formatBucket(bucket: string): string {
	return Option.match(Str.match(/T(\d{2}:\d{2}:\d{2})/)(bucket), {
		onNone: () => Str.slice(11, 19)(bucket),
		onSome: (match) => match[1] ?? Str.slice(11, 19)(bucket),
	})
}

/** Row times for log entries: the stored time of day, with the date once they span more than one UTC day. */
export const logTimes = (timestamps: ReadonlyArray<string>): ReadonlyArray<string> => {
	const dates = new Set(Arr.map(timestamps, Str.slice(0, 10)))
	return dates.size > 1 ? timestamps : Arr.map(timestamps, (at) => Str.split(" ")(at)[1] ?? at)
}

/** Epoch ms of a bucket timestamp; a zone-less value is UTC, as the warehouse returns it. */
const bucketMs = (bucket: string): number => {
	const iso = Str.replace(" ", "T")(Str.trim(bucket))
	return parseWarehouseDateTime(iso)
}

export interface BucketLabels {
	readonly labels: ReadonlyArray<string>
	/** True when the last bucket ends after the window's end, so it holds only part of its span. */
	readonly lastIsPartial: boolean
}

/**
 * Row labels for a series: `HH:mm:ss`, with the date once the buckets span more than one UTC
 * day, and `(partial)` on a trailing bucket that runs past `windowEnd`. Spans land when they
 * complete, so that bucket under-reports and must not read as a drop.
 */
export function bucketLabels(
	buckets: ReadonlyArray<string>,
	windowEnd: string,
	bucketSeconds?: number,
): BucketLabels {
	const starts = Arr.map(buckets, bucketMs)
	const dates = new Set(Arr.map(buckets, (bucket) => Str.slice(0, 10)(Str.trim(bucket))))
	const label = (bucket: string) =>
		dates.size > 1
			? `${Str.slice(0, 10)(Str.trim(bucket))} ${formatBucket(bucket)}`
			: formatBucket(bucket)
	const gaps = Arr.flatMap(starts.slice(1), (start, i) => {
		const gap = Num.subtract(start, starts[i] ?? start)
		return gap > 0 ? [gap] : []
	})
	const widthMs =
		bucketSeconds !== undefined
			? Num.multiply(bucketSeconds, 1000)
			: gaps.length > 0
				? Num.ReducerMin.combineAll(gaps)
				: undefined
	const last = starts[Num.decrement(starts.length)]
	const lastIsPartial =
		widthMs !== undefined && last !== undefined && Num.sum(last, widthMs) > bucketMs(windowEnd)
	const labels = Arr.map(buckets, (bucket, i) =>
		lastIsPartial && i === Num.decrement(buckets.length) ? `${label(bucket)} (partial)` : label(bucket),
	)
	return { labels, lastIsPartial }
}

/** Shown under a series with a partial trailing bucket. */
export const PARTIAL_BUCKET_NOTE =
	"(partial): the last bucket runs past end_time and is still filling; spans land when they complete, so it under-reports. Do not read it as a drop."

export function formatMetricValue(
	metric: string,
	value: number,
	options?: { readonly fractionalCounts?: boolean },
): string {
	if (Str.includes("duration")(metric)) return formatDurationFromMs(value)
	if (metric === "error_rate") return formatPercent(value)
	// Trace counts are sample-weighted sums; fractional spans read as noise. A count of metric
	// samples averaged across series is a real fraction, and is printed as one.
	if (metric === "count" && options?.fractionalCounts !== true) return formatNumber(Num.round(value, 0))
	return formatNumber(value)
}

// OTel metric units are UCUM codes. A unit outside this table (`KiBy`, `{request}`, `Cel`)
// reads as a plain number: guessing a scale for it would be off by that scale.
const DECLARED_UNITS: Rec.ReadonlyRecord<string, QueryDataUnit> = {
	s: "duration_s",
	ms: "duration_ms",
	us: "duration_us",
	ns: "duration_ns",
	By: "bytes",
	"%": "percent_100",
	"1": "number",
}

/** The unit a metric's name suggests, for a metric that declares none. */
const unitFromMetricName = (metricName: string): QueryDataUnit => {
	const lower = Str.toLowerCase(metricName)
	if (/\berror[._-]?rate\b/.test(lower)) return "percent"
	// A name that says percent is almost always 0 to 100 (`disk.used_percent`).
	if (/(^|[^a-z0-9])(percentage|percent)([^a-z0-9]|$)/.test(lower)) return "percent_100"
	if (/[._](seconds|s)$/.test(lower) || /\b(duration[._]seconds)\b/.test(lower)) return "duration_s"
	if (/\b(duration|latency|response[._]time)\b/.test(lower)) return "duration_ms"
	if (/\b(bytes|memory|size)\b/.test(lower)) return "bytes"
	return "number"
}

/**
 * The unit a metric's own values are in: the one it declares (the stored `MetricUnit`), or the
 * guess its name gives when it declares none.
 */
export const metricValueUnit = (metricName?: string, declaredUnit?: string): QueryDataUnit => {
	const declared = Str.trim(declaredUnit ?? "")
	return declared === ""
		? unitFromMetricName(metricName ?? "")
		: Option.getOrElse(Rec.get(DECLARED_UNITS, declared), (): QueryDataUnit => "number")
}

/** The unit of a query_data value: the metric's own unit, as the aggregation leaves it. */
export function inferQueryDataUnit(
	source: string,
	metric: string,
	metricName?: string,
	declaredUnit?: string,
	spaceAggregation?: string,
): QueryDataUnit {
	if (source === "traces") {
		if (metric === "error_rate") return "percent"
		if (Str.includes("duration")(metric)) return "duration_ms"
		return "number"
	}
	if (source !== "metrics") return "number"
	// A count of datapoints, observations or series is a number, whatever they measure.
	if (metric === "count" || spaceAggregation === "count") return "number"
	const unit = metricValueUnit(metricName, declaredUnit)
	if (metric !== "rate") return unit
	// A rate of a dimensionless counter is per second; `KiBy` per second is not a request rate.
	const declared = Str.trim(declaredUnit ?? "")
	const dimensionless = declared === "" || declared === "1" || /^\{.*\}$/.test(declared)
	if (unit === "number") return dimensionless ? "requests_per_sec" : "number"
	// Seconds per second is a ratio (CPU time becomes cores), not a duration.
	return Str.startsWith("duration_")(unit) ? "number" : unit
}
