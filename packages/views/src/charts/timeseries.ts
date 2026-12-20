import {
	axisTickFormatter,
	axisTickValues,
	inferBucketSeconds,
	inferRangeMs,
	parseBucketMs,
} from "@maple/ui/lib/format"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { DEFAULT_TOKEN_FALLBACK } from "@maple/ui/lib/colors"
import { hasOnlyIntegerValues } from "./series/sparse-series"
import { Y_GRID } from "./plot/plot-grid"
import {
	integerTickValues,
	linearYDomain,
	logYDomain,
	logYScale,
	NICE_TICK_COUNT,
	niceLinearDomain,
} from "./plot/plot-scales"
import { scaleLinear } from "@tanstack/charts-scales/linear"
import {
	asFiniteNumber,
	rowsDomainMs,
	type TimeseriesAxisContext,
	type TimeseriesRow,
} from "./timeseries-rows"
import { rowsCache } from "./chart-spec"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { Number as Num, DateTime, Array as Arr, Record as Rec, Option } from "effect"

// Timeseries rows: row normalisation, series keys and colour tokens, and the shared x and y axes.

export const HARD_SERIES_LIMIT = 60
export const SERIES_FALLBACK_COLOR = DEFAULT_TOKEN_FALLBACK

export interface SeriesDefinition {
	readonly rawKey: string
	readonly chartKey: string
}

/** Series discovery: first-seen order across all rows, `s1..sN` keys. */
export const seriesDefinitionsOf = rowsCache((data: ReadonlyArray<Readonly<Record<string, unknown>>>) => {
	const rawKeys = [
		...new Set(
			Arr.flatMap(data, (row) =>
				Arr.filter(Rec.keys(row), (key) => key !== "bucket" && key !== "partial"),
			),
		),
	]
	return {
		definitions: Arr.map(rawKeys.slice(0, HARD_SERIES_LIMIT), (rawKey, index): SeriesDefinition => ({
			rawKey,
			chartKey: `s${Num.increment(index)}`,
		})),
		totalSeriesCount: rawKeys.length,
	}
})

/** Keep missing readings absent. The query merger already fills event counts
 * with zero, while a formula or comparison may have no value for a bucket. */
export const normaliseRows = (
	data: ReadonlyArray<Readonly<Record<string, unknown>>>,
	definitions: ReadonlyArray<SeriesDefinition>,
): Array<TimeseriesRow> =>
	Arr.flatMap(data, (row): Array<TimeseriesRow> => {
		const bucket = typeof row.bucket === "string" ? row.bucket : ""
		const epochMs = parseBucketMs(bucket)
		if (epochMs == null) return []
		const next: TimeseriesRow = { bucket, date: DateTime.toDateUtc(DateTime.makeUnsafe(epochMs)) }
		if (row.partial === true) next.partial = true
		Arr.forEach(definitions, (definition) => {
			if (Rec.has(row, definition.rawKey) && row[definition.rawKey] != null) {
				next[definition.chartKey] = asFiniteNumber(row[definition.rawKey])
			}
		})
		return [next]
	})

/**
 * What a `requests_per_sec` value is: a count per bucket (the query builder's rates, shown per second)
 * or already a per-second rate (PromQL), which must not be divided again.
 */
export type RateBasis = "per_bucket" | "per_second"

/** Rates stored per bucket are displayed per second; per-second rates pass through. */
export const scaleRates = (
	rows: Array<TimeseriesRow>,
	keys: ReadonlyArray<string>,
	unit: string | undefined,
	bucketSeconds: number | undefined,
	basis: RateBasis,
): Array<TimeseriesRow> => {
	if (
		unit !== "requests_per_sec" ||
		basis === "per_second" ||
		bucketSeconds === undefined ||
		bucketSeconds <= 0
	)
		return rows
	return Arr.map(rows, (row) => {
		const next: TimeseriesRow = { bucket: row.bucket, date: row.date }
		if (row.partial) next.partial = true
		Arr.forEach(keys, (key) => {
			if (row[key] != null) next[key] = Num.divideUnsafe(asFiniteNumber(row[key]), bucketSeconds)
		})
		return next
	})
}

/** `resolveSeriesColors` by chart key: tokens (`var(--chart-1)`) or literals. */
export const seriesColorTokens = (
	definitions: ReadonlyArray<SeriesDefinition>,
): ReadonlyMap<string, string> => {
	const byRawKey = resolveSeriesColors(Arr.map(definitions, (definition) => definition.rawKey))
	return new Map(
		Arr.map(definitions, (definition) => [
			definition.chartKey,
			byRawKey.get(definition.rawKey) ?? SERIES_FALLBACK_COLOR,
		]),
	)
}

/** What a hoisted legend hands the tile header: every series, colour resolved. */
export const hoistedSeries = (
	data: ReadonlyArray<Readonly<Record<string, unknown>>>,
	theme: ThemeColors,
): ReadonlyArray<{ readonly key: string; readonly label: string; readonly color: string }> => {
	const { definitions } = seriesDefinitionsOf(data)
	const tokens = seriesColorTokens(definitions)
	return Arr.map(definitions, (definition) => ({
		key: definition.chartKey,
		label: definition.rawKey,
		color: resolveColor(
			theme,
			tokens.get(definition.chartKey) ?? SERIES_FALLBACK_COLOR,
			SERIES_FALLBACK_COLOR,
		),
	}))
}

export const axisContextOf = (
	rows: ReadonlyArray<TimeseriesRow>,
	timeZone: string | undefined,
): TimeseriesAxisContext => ({
	rangeMs: inferRangeMs(rows),
	bucketSeconds: inferBucketSeconds(rows),
	domainMs: rowsDomainMs(rows),
	...Option.match(Option.fromUndefinedOr(timeZone), {
		onNone: () => undefined,
		onSome: (timeZone) => ({ timeZone }),
	}),
})

export const bucketSecondsOf = (rows: ReadonlyArray<TimeseriesRow>) => inferBucketSeconds(rows)

export interface YAxisOptions {
	readonly rows: ReadonlyArray<Record<string, unknown>>
	readonly visibleKeys: ReadonlyArray<string>
	readonly unit?: string | undefined
	readonly stacked?: boolean
	readonly softMin?: number
	readonly softMax?: number
	/** Tick labels; defaults to `axisTickFormatter(unit, domain)`. */
	readonly format?: (value: number) => string
	readonly logScale?: boolean
	readonly fitYAxisToData?: boolean
	readonly thresholds?: ReadonlyArray<{ readonly value: number }>
	/** A hard ceiling: the domain tops out here, not where nicing rounds it, and its tick is drawn. */
	readonly max?: number
	/** The zero tick's label in place of "0". */
	readonly zeroLabel?: string
}

/** The zero tick reads "0" (or the axis's `zeroLabel`), never "0/s" or "0.00". */
const zeroTick =
	(format: (value: number) => string, zeroLabel = "0") =>
	(value: number): string =>
		value === 0 ? zeroLabel : format(value)

/** A capped axis's ticks: the usual steps under the ceiling, minus any crowding it, then the ceiling. */
const cappedTickValues = (domain: readonly [number, number]): Array<number> => {
	const ticks = axisTickValues(domain, NICE_TICK_COUNT)
	const step =
		ticks.length > 1 ? Num.subtract(ticks[1] ?? 0, ticks[0] ?? 0) : Num.subtract(domain[1], domain[0])
	return [
		...Arr.filter(ticks, (tick) => Num.subtract(domain[1], tick) >= Num.divideUnsafe(step, 2)),
		domain[1],
	]
}

/** `timeseriesYAxis`: the shared y axis, domain included (log axes pin their own floor at 1). */
export const timeseriesYAxis = (options: YAxisOptions) => {
	const logScale = options.logScale === true
	const dataDomain = linearYDomain({
		rows: options.rows,
		keys: options.visibleKeys,
		stacked: options.stacked,
		softMin: options.softMin,
		softMax: options.softMax,
		fitYAxisToData: options.fitYAxisToData === true && options.softMin == null && !logScale,
		thresholds: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(options.thresholds), (thresholds) => [...thresholds]),
		),
	})
	const max = logScale ? undefined : options.max
	const niced: [number, number] = logScale ? logYDomain(dataDomain[1]) : niceLinearDomain(dataDomain)
	const domain: [number, number] =
		max === undefined ? niced : [Num.ReducerMin.combine(niced[0], Num.decrement(max)), max]
	const integerOnly =
		hasOnlyIntegerValues(options.rows, options.visibleKeys) &&
		options.unit == null &&
		options.format == null
	const tickValues =
		max !== undefined
			? cappedTickValues(domain)
			: integerOnly && !logScale
				? integerTickValues(domain)
				: undefined
	return {
		domain,
		y: {
			grid: Y_GRID,
			scale: logScale ? logYScale(dataDomain[1]) : scaleLinear().domain(domain),
			nice: logScale || max !== undefined ? false : NICE_TICK_COUNT,
			axis: {
				line: false,
				ticks: {
					size: 0,
					padding: 6,
					...Option.match(Option.fromUndefinedOr(tickValues), {
						onNone: () => undefined,
						onSome: (tickValues) => ({ values: tickValues }),
					}),
					format: zeroTick(
						options.format ?? axisTickFormatter(options.unit, domain, NICE_TICK_COUNT),
						options.zeroLabel,
					),
				},
			},
		},
	}
}
