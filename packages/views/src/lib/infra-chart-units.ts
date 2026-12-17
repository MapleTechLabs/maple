// Shared helpers for the infra detail charts (host + k8s). The two charts keep their own
// units, container chrome and heights but share the row→series transform, grid/empty
// conventions, and the unit-aware value formatting used by tooltips, legend chips, and axes.
// Series colors come from `resolveSeriesColors`, so a host/pod/zone keeps its color across windows.

// Framework-free: no `@/` imports.
import { bucketDate } from "../charts/plot/bucket-axis"
import {
	EMPTY_VALUE,
	formatBytes,
	formatBytesPerSecond,
	formatLatency,
	formatLoad,
	formatPercent,
	formatRate,
	formatThroughput,
} from "@maple/ui/lib/format"
import { DateTime, Option, Number as Num, Array as Arr, String as Str } from "effect"

/**
 * Bucket width for the timeseries charts: aim for ~100 points, floored at the
 * poller's 5-minute granularity and rounded to whole 5-minute steps.
 */
export function chartBucketSeconds(startTime: string, endTime: string): number {
	return chartBucketSecondsBetween(
		Option.getOrUndefined(DateTime.make(Str.replace(" ", "T")(startTime) + "Z"))?.epochMilliseconds ??
			Number.NaN,
		Option.getOrUndefined(DateTime.make(Str.replace(" ", "T")(endTime) + "Z"))?.epochMilliseconds ??
			Number.NaN,
	)
}

/** {@link chartBucketSeconds} over epoch ms bounds. */
export const chartBucketSecondsBetween = (startMs: number, endMs: number): number => {
	const windowSeconds = Num.ReducerMax.combine(Num.divideUnsafe(Num.subtract(endMs, startMs), 1000), 300)
	return Num.ReducerMax.combine(
		300,
		Num.multiply(Math.ceil(Num.divideUnsafe(Num.divideUnsafe(windowSeconds, 100), 300)), 300),
	)
}

/** Every value unit an infra chart can carry. Drives unit-aware formatting. */
export type ChartUnit =
	| "percent"
	| "cores"
	| "seconds"
	| "load"
	| "bytes_per_second"
	| "bytes"
	// Service-side units, so a span metric can share a strip stack with a
	// kubeletstats gauge. `seconds` cannot stand in for latency: it rounds to
	// whole seconds and renders anything at or below zero as an em dash.
	| "milliseconds"
	| "rate"
	// A quantity: per-bucket event counts (requests, invocations) or levels (instances,
	// connections), compact like "1.2K" and fractional below one.
	| "count"

/** Compact, human duration ("45s", "12m", "3h 20m", "2d 4h"). */
export function formatSeconds(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return EMPTY_VALUE
	if (seconds < 60) return `${Num.round(seconds, 0)}s`
	const m = Math.floor(Num.divideUnsafe(seconds, 60))
	if (m < 60) return `${m}m`
	const h = Math.floor(Num.divideUnsafe(m, 60))
	if (h < 24) return `${h}h ${Num.remainder(m, 60)}m`
	const d = Math.floor(Num.divideUnsafe(h, 24))
	return `${d}d ${Num.remainder(h, 24)}h`
}

/**
 * Format a value WITH its unit so a tooltip/legend reads "9.5%", "0.067 cores",
 * "12 MB/s" — never a bare, ambiguous number. This is the single place that
 * decides how each unit renders.
 */
export function formatValueWithUnit(value: number, unit: ChartUnit): string {
	if (!Number.isFinite(value)) return EMPTY_VALUE
	switch (unit) {
		case "percent":
			return formatPercent(value)
		case "cores":
			// A sidecar idles at a fraction of a millicore; above one core two decimals stay clean.
			return `${value.toLocaleString(
				undefined,
				Math.abs(value) < 0.01
					? { maximumSignificantDigits: 2 }
					: Math.abs(value) < 1
						? { maximumFractionDigits: 3 }
						: { maximumFractionDigits: 2 },
			)} cores`
		case "seconds":
			return formatSeconds(value)
		case "load":
			return formatLoad(value)
		case "bytes_per_second":
			return formatBytesPerSecond(value)
		case "bytes":
			return formatBytes(value)
		case "milliseconds":
			return formatLatency(value)
		case "rate":
			return formatThroughput(value, "/s")
		case "count":
			return formatRate(value)
	}
}

/**
 * What a percent chart's shares are of, so a value reads "45% · 7.2 GB" and not the share alone.
 * `totals` is keyed by series name; `ANY_SERIES` covers every series (a host's cores, a pod's limit).
 */
export type ChartAbsolute = Readonly<{
	unit: "cores" | "bytes"
	totals: Readonly<Record<string, number>>
}>

export const ANY_SERIES = "*"

/** `formatValueWithUnit`, with the absolute figure beside a share when the series' total is known. */
export function formatSeriesValue(
	value: number,
	unit: ChartUnit,
	series: string,
	absolute?: ChartAbsolute | null,
): string {
	const text = formatValueWithUnit(value, unit)
	const total = absolute?.totals[series] ?? absolute?.totals[ANY_SERIES] ?? 0
	return unit === "percent" && absolute != null && total > 0 && Number.isFinite(value)
		? `${text} · ${formatValueWithUnit(Num.multiply(value, total), absolute.unit)}`
		: text
}

/**
 * Series key for a gauge with no group-by attribute (a single line). Charts
 * swap this placeholder for the metric's human `seriesLabel` in legends and
 * tooltips so it never surfaces as a bare "value".
 */
export const UNNAMED_SERIES_KEY = "value"

export interface TransformedPoint extends Record<string, string | number | Date> {
	bucket: string
	/** The bucket's axis label. Charts on a categorical axis plot this. */
	time: string
	/**
	 * The bucket as an instant, for charts on a time axis. Precomputed once here
	 * because a scale accessor runs per datum per layout pass, and because the
	 * warehouse spells buckets without a timezone — `toEpochMs` reads them as
	 * UTC, where a bare `new Date(bucket)` would read them as local time.
	 */
	date: Date
}

/** Pivot long-form `{bucket, attributeValue, value}` rows into per-bucket points keyed by series. */
export function transformRows(
	rows: ReadonlyArray<{ bucket: string; attributeValue: string; value: number }>,
	labeler: (iso: string) => string,
): { data: TransformedPoint[]; series: string[] } {
	const seriesSet = new Set<string>()
	const byBucket = new Map<string, TransformedPoint>()
	for (const row of rows) {
		const series = row.attributeValue || UNNAMED_SERIES_KEY
		seriesSet.add(series)
		const existing: TransformedPoint = byBucket.get(row.bucket) ?? {
			bucket: row.bucket,
			time: labeler(row.bucket),
			date: bucketDate(row.bucket),
		}
		existing[series] = row.value
		byBucket.set(row.bucket, existing)
	}
	const data = Arr.sort(byBucket.values(), (a: TransformedPoint, b: TransformedPoint) =>
		Str.localeCompare(b.bucket)(a.bucket),
	)
	return { data, series: [...seriesSet] }
}
