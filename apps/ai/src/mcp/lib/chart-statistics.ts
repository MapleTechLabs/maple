import type { BreakdownItem, TimeseriesPoint } from "@maple/domain"
import type { QueryBuilderDataSource, QueryResultContract } from "@maple/query-model"
import { Number as Num, Array as Arr, Record as Rec, String as Str, Option } from "effect"

export type ChartFlag =
	| "EMPTY"
	| "ALL_NULLS"
	| "ALL_ZEROS"
	| "SINGLE_POINT"
	| "FLAT_LINE"
	| "SUSPICIOUS_GAP"
	| "NEGATIVE_VALUES"
	| "UNREALISTIC_MAGNITUDE"
	| "SINGLE_SERIES_DOMINATES"
	| "CARDINALITY_EXPLOSION"
	| "UNIT_MISMATCH"
	| "PERCENT_SCALE_MISMATCH"
	| "BROKEN_BREAKDOWN"
	| "EMPTY_GROUPING"
	| "METRIC_NOT_FOUND"
	| "BUILDER_WARNINGS"

export type ChartVerdict = "looks_healthy" | "suspicious" | "broken"

const BROKEN_FLAGS: ReadonlySet<ChartFlag> = new Set<ChartFlag>([
	"EMPTY",
	"ALL_NULLS",
	"BROKEN_BREAKDOWN",
	"EMPTY_GROUPING",
	"METRIC_NOT_FOUND",
	"UNIT_MISMATCH",
	// PERCENT_SCALE_MISMATCH is deliberately NOT here. The high side (a 0–1 unit
	// on 0–100 data) is unambiguous, but the low side is not: an error rate that
	// genuinely never exceeds 1% is indistinguishable from a fraction mislabelled
	// as `percent_100`. Downgrading to `suspicious` reports both without calling
	// a healthy chart broken.
])

// Flags that describe data quirks (sparse/expected) rather than a broken chart.
// They are reported as notes but never downgrade the verdict on their own —
// otherwise low-traffic/bursty instances flag every widget as "suspicious".
// All-zero and flat series are usually correct (no errors, a steady gauge), so they are notes too.
const INFORMATIONAL_FLAGS: ReadonlySet<ChartFlag> = new Set<ChartFlag>([
	"SUSPICIOUS_GAP",
	"ALL_ZEROS",
	"FLAT_LINE",
])

const SAMPLE_HEAD = 3
const SAMPLE_TAIL = 3

interface SeriesSample {
	bucket?: string
	value: number | null
}

interface SeriesStat {
	name: string
	min: number | null
	max: number | null
	avg: number | null
	validCount: number
	nullCount: number
	zeroCount: number
	negativeCount: number
	samples: SeriesSample[]
}

export interface QueryStats {
	rowCount: number
	seriesCount: number
	firstBucket?: string
	lastBucket?: string
	seriesStats: SeriesStat[]
}

/** One budget per widget across base and formula queries. Include a whole query
 * or keep the usual head/tail samples, so a chart never implies false continuity. */
export function widgetSeriesStats(includePoints: boolean) {
	let remaining = includePoints ? 2000 : 0
	return (points: ReadonlyArray<TimeseriesPoint>) =>
		computeTimeseriesStats(points, (size) => {
			if (size > remaining) return false
			remaining = Num.subtract(remaining, size)
			return true
		})
}

export function computeTimeseriesStats(
	points: ReadonlyArray<TimeseriesPoint>,
	takeAll?: (size: number) => boolean,
): QueryStats {
	if (points.length === 0) {
		return { rowCount: 0, seriesCount: 0, seriesStats: [] }
	}

	const seriesNames = new Set<string>()
	for (const point of points) {
		for (const name of Rec.keys(point.series)) {
			seriesNames.add(name)
		}
	}

	const full = takeAll?.(Num.multiply(points.length, seriesNames.size)) ?? false
	const seriesStats: SeriesStat[] = []
	for (const name of seriesNames) {
		let min: number | null = null
		let max: number | null = null
		let sum = 0
		let validCount = 0
		let nullCount = 0
		let zeroCount = 0
		let negativeCount = 0
		const samples: SeriesSample[] = []

		Arr.forEach(points, (point, idx) => {
			const includeAsSample =
				full || idx < SAMPLE_HEAD || idx >= Num.subtract(points.length, SAMPLE_TAIL)
			const value = point.series[name]
			if (value === undefined || value === null || Number.isNaN(value)) {
				nullCount = Num.increment(nullCount)
				if (includeAsSample) samples.push({ bucket: point.bucket, value: null })
				return
			}
			validCount = Num.increment(validCount)
			sum = Num.sum(sum, value)
			if (value === 0) zeroCount = Num.increment(zeroCount)
			if (value < 0) negativeCount = Num.increment(negativeCount)
			if (min === null || value < min) min = value
			if (max === null || value > max) max = value
			if (includeAsSample) samples.push({ bucket: point.bucket, value })
		})

		seriesStats.push({
			name,
			min,
			max,
			avg: validCount > 0 ? Num.divideUnsafe(sum, validCount) : null,
			validCount,
			nullCount,
			zeroCount,
			negativeCount,
			samples,
		})
	}

	const first = points[0]
	const last = points.at(-1)
	return {
		rowCount: points.length,
		seriesCount: seriesStats.length,
		...Option.match(Option.fromUndefinedOr(first), {
			onNone: () => undefined,
			onSome: (first) => ({ firstBucket: first.bucket }),
		}),
		...Option.match(Option.fromUndefinedOr(last), {
			onNone: () => undefined,
			onSome: (last) => ({ lastBucket: last.bucket }),
		}),
		seriesStats,
	}
}

export function computeBreakdownStats(rows: ReadonlyArray<BreakdownItem>): QueryStats {
	if (rows.length === 0) {
		return { rowCount: 0, seriesCount: 0, seriesStats: [] }
	}

	let min: number | null = null
	let max: number | null = null
	let sum = 0
	let validCount = 0
	let nullCount = 0
	let zeroCount = 0
	let negativeCount = 0

	for (const row of rows) {
		const value = row.value
		if (value === undefined || value === null || Number.isNaN(value)) {
			nullCount = Num.increment(nullCount)
			continue
		}
		validCount = Num.increment(validCount)
		sum = Num.sum(sum, value)
		if (value === 0) zeroCount = Num.increment(zeroCount)
		if (value < 0) negativeCount = Num.increment(negativeCount)
		if (min === null || value < min) min = value
		if (max === null || value > max) max = value
	}

	const sortedDesc = [...rows].sort((a, b) => Num.subtract(b.value ?? 0, a.value ?? 0))
	const samples: SeriesSample[] = []
	for (const row of sortedDesc.slice(0, SAMPLE_HEAD)) {
		samples.push({ bucket: row.name, value: row.value })
	}
	if (sortedDesc.length > Num.sum(SAMPLE_HEAD, SAMPLE_TAIL)) {
		for (const row of sortedDesc.slice(Num.subtract(sortedDesc.length, SAMPLE_TAIL))) {
			samples.push({ bucket: row.name, value: row.value })
		}
	}

	return {
		rowCount: rows.length,
		seriesCount: 1,
		seriesStats: [
			{
				name: "values",
				min,
				max,
				avg: validCount > 0 ? Num.divideUnsafe(sum, validCount) : null,
				validCount,
				nullCount,
				zeroCount,
				negativeCount,
				samples,
			},
		],
	}
}

export interface FlagContext {
	metric?: string
	source?: QueryBuilderDataSource
	kind?: Extract<QueryResultContract, "timeseries" | "breakdown">
	displayUnit?: string
	/**
	 * True when the series is a numeric span-attribute aggregation (p95 of
	 * `result.rowCount`, etc.). Its values are an arbitrary numeric attribute, not a
	 * duration/percent/count, so metric-class heuristics (negative-value,
	 * unrealistic-magnitude, unit-mismatch) are skipped to avoid false flags.
	 */
	numericAggregation?: boolean
	/** Pre-existing flags (e.g. BROKEN_BREAKDOWN detected before stats). */
	preFlags?: readonly ChartFlag[]
}

type MetricClass = "duration" | "percent" | "count" | "unknown"
type UnitClass = "duration" | "percent" | "count" | "unknown"

const DURATION_METRICS = new Set(["avg_duration", "p50_duration", "p95_duration", "p99_duration"])
const PERCENT_METRICS = new Set(["error_rate"])
const COUNT_METRICS = new Set(["count"])

const DURATION_UNIT_PATTERN =
	/^(ms|millisecond|milliseconds|sec|secs|second|seconds|us|microsecond|microseconds|ns|nanosecond|nanoseconds|duration|duration_ms|duration_seconds|latency|time)$/i
// `percent_100` belongs here: without it the token classified as `unknown`, so
// an `error_rate` widget carrying it produced NO flag at all and reported
// `looks_healthy` while rendering 100x low. Both percent tokens are the same
// *class* (a percentage); which scale each expects is checked separately by
// `percentScaleAdvice`.
const PERCENT_UNIT_PATTERN = /^(%|pct|percent|percent_100|percentage|ratio|fraction)$/i
const COUNT_UNIT_PATTERN = /^(count|requests|events|operations|ops|number|n|total|errors|spans|logs|hits)$/i

function classifyMetric(metric?: string): MetricClass {
	if (!metric) return "unknown"
	if (DURATION_METRICS.has(metric)) return "duration"
	if (PERCENT_METRICS.has(metric)) return "percent"
	if (COUNT_METRICS.has(metric)) return "count"
	return "unknown"
}

function classifyUnit(unit?: string): UnitClass {
	if (!unit) return "unknown"
	const trimmed = Str.trim(unit)
	if (!trimmed) return "unknown"
	if (DURATION_UNIT_PATTERN.test(trimmed)) return "duration"
	if (PERCENT_UNIT_PATTERN.test(trimmed)) return "percent"
	if (COUNT_UNIT_PATTERN.test(trimmed)) return "count"
	return "unknown"
}

/**
 * Whether the stored numbers match the scale the chosen percent token expects.
 *
 * Maple has two percent tokens and they are inverted relative to Grafana's, so
 * this is the mistake agents actually make:
 *
 *   `percent`     expects a FRACTION 0–1 and multiplies by 100  (Grafana: percentunit)
 *   `percent_100` expects 0–100 and renders as-is               (Grafana: percent)
 *
 * Nothing else in the stack notices a mismatch — `display.unit` is an open
 * string and both tokens render without error — so a widget is simply 100x off.
 * Driven by the unit token rather than the metric class on purpose: it has to
 * work for raw metrics and numeric-attribute aggregations too, not just the
 * `error_rate` builtin.
 *
 * Returns the advice string to surface, or `null` when the scale looks right.
 */
export function percentScaleAdvice(stats: QueryStats, ctx: FlagContext = {}): string | null {
	const unit = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(ctx.displayUnit), Str.trim))
	if (unit !== "percent" && unit !== "percent_100") return null

	let observedMax: number | null = null
	for (const series of stats.seriesStats) {
		if (series.max === null) continue
		if (observedMax === null || series.max > observedMax) observedMax = series.max
	}
	if (observedMax === null || observedMax <= 0) return null

	const peak = observedMax.toPrecision(3)

	if (unit === "percent" && observedMax > 1.5) {
		return `unit "percent" expects a fraction 0–1 and multiplies by 100, but values peak at ${peak} — this renders ~100x too high. Use "percent_100" for data already on a 0–100 scale.`
	}

	// The low side is a genuine ambiguity — a real sub-1% error rate looks
	// identical to a fraction wearing the wrong token — so it is phrased as a
	// question and skipped for numeric-attribute aggregations, where small
	// absolute values are ordinary.
	if (unit === "percent_100" && !ctx.numericAggregation && observedMax <= 1) {
		return `unit "percent_100" renders values as-is, and values never exceed ${peak} — if these are fractions (0–1), use "percent"; if this really is a sub-1% rate, ignore this.`
	}

	return null
}

export function computeFlags(stats: QueryStats, ctx: FlagContext = {}): ChartFlag[] {
	const flags: ChartFlag[] = [...(ctx.preFlags ?? [])]

	if (stats.rowCount === 0) {
		if (!flags.includes("EMPTY")) flags.push("EMPTY")
		return flags
	}

	let totalValid = 0
	let totalNull = 0
	let totalZero = 0
	let totalNegative = 0
	const seriesTotals: Array<{ name: string; total: number }> = []

	for (const series of stats.seriesStats) {
		totalValid = Num.sum(totalValid, series.validCount)
		totalNull = Num.sum(totalNull, series.nullCount)
		totalZero = Num.sum(totalZero, series.zeroCount)
		totalNegative = Num.sum(totalNegative, series.negativeCount)
		const total = series.avg !== null ? Num.multiply(series.avg, series.validCount) : 0
		seriesTotals.push({ name: series.name, total })
	}

	if (totalValid === 0) {
		if (!flags.includes("ALL_NULLS")) flags.push("ALL_NULLS")
		return flags
	}

	if (stats.rowCount === 1 && !flags.includes("SINGLE_POINT")) {
		flags.push("SINGLE_POINT")
	}

	const allZeros = totalValid > 0 && totalZero === totalValid
	if (allZeros && !flags.includes("ALL_ZEROS")) {
		flags.push("ALL_ZEROS")
	}

	if (!allZeros && stats.rowCount > 1 && stats.seriesStats.length > 0) {
		const allFlat = Arr.every(
			stats.seriesStats,
			(s) => s.min !== null && s.max !== null && s.min === s.max && s.validCount > 1,
		)
		if (allFlat && !flags.includes("FLAT_LINE")) flags.push("FLAT_LINE")
	}

	const expected = Num.multiply(stats.rowCount, Num.ReducerMax.combine(stats.seriesCount, 1))
	if (expected > 0 && Num.divideUnsafe(totalNull, expected) > 0.3 && !flags.includes("SUSPICIOUS_GAP")) {
		flags.push("SUSPICIOUS_GAP")
	}

	const metricClass = ctx.numericAggregation ? "unknown" : classifyMetric(ctx.metric)
	if (
		totalNegative > 0 &&
		(metricClass === "count" || metricClass === "percent" || metricClass === "duration") &&
		!flags.includes("NEGATIVE_VALUES")
	) {
		flags.push("NEGATIVE_VALUES")
	}

	let unrealistic = false
	if (metricClass === "percent") {
		for (const series of stats.seriesStats) {
			if (series.max !== null && series.max > 1.0) {
				unrealistic = true
				break
			}
		}
	}
	if (!unrealistic && metricClass === "duration") {
		for (const series of stats.seriesStats) {
			if (series.min !== null && series.min < 0) {
				unrealistic = true
				break
			}
		}
	}
	if (unrealistic && !flags.includes("UNREALISTIC_MAGNITUDE")) {
		flags.push("UNREALISTIC_MAGNITUDE")
	}

	if (Arr.isArrayNonEmpty(seriesTotals) && seriesTotals.length >= 2) {
		const grandTotal = Arr.reduce(seriesTotals, 0, (acc, s) => Num.sum(acc, Math.abs(s.total)))
		if (grandTotal > 0) {
			const top = Arr.reduce(Arr.tailNonEmpty(seriesTotals), Arr.headNonEmpty(seriesTotals), (max, s) =>
				Math.abs(s.total) > Math.abs(max.total) ? s : max,
			)
			if (
				Num.divideUnsafe(Math.abs(top.total), grandTotal) > 0.99 &&
				!flags.includes("SINGLE_SERIES_DOMINATES")
			) {
				flags.push("SINGLE_SERIES_DOMINATES")
			}
		}
	}

	if (stats.seriesCount > 50 && !flags.includes("CARDINALITY_EXPLOSION")) {
		flags.push("CARDINALITY_EXPLOSION")
	}

	const unitClass = classifyUnit(ctx.displayUnit)
	if (
		unitClass !== "unknown" &&
		metricClass !== "unknown" &&
		unitClass !== metricClass &&
		!flags.includes("UNIT_MISMATCH")
	) {
		flags.push("UNIT_MISMATCH")
	}

	if (percentScaleAdvice(stats, ctx) !== null && !flags.includes("PERCENT_SCALE_MISMATCH")) {
		flags.push("PERCENT_SCALE_MISMATCH")
	}

	return flags
}

export function verdictFromFlags(flags: readonly ChartFlag[]): ChartVerdict {
	for (const flag of flags) {
		if (BROKEN_FLAGS.has(flag)) return "broken"
	}
	// Only non-informational flags downgrade to "suspicious". A result whose
	// sole flag is informational (e.g. SUSPICIOUS_GAP on a bursty/idle instance,
	// where the UI auto-extends the window anyway) stays healthy and is surfaced
	// as a note instead — so "suspicious" keeps meaning something.
	return Arr.some(flags, (f) => !INFORMATIONAL_FLAGS.has(f)) ? "suspicious" : "looks_healthy"
}
