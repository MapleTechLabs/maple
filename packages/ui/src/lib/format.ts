import { abs as mathAbs, ceil, floor as mathFloor, log10 as mathLog10 } from "@maple/math"
import { Number as Num, DateTime, Option, Array as Arr, Record as Rec, String as Str } from "effect"

import { toEpochMs } from "./time-format"

// Imported, not re-exported straight through: the formatters below CALL these,
// and a bare `export … from` binds nothing in this module's scope.
import { formatCurrency, formatDuration, formatNumber } from "@maple/domain/format"
import type { WIDGET_UNITS } from "@maple/domain/http/dashboards"

export { formatDuration, formatNumber }

// A leaf module so time-format can use it without an import cycle through this file.
import { EMPTY_VALUE } from "./empty-value"

export { EMPTY_VALUE }

/**
 * Format a duration for an axis tick, at a precision derived from the tick spacing.
 *
 * `formatDuration` has fixed precision, so a deeply zoomed ruler stepping by 0.05 ms renders
 * "1.5ms" for three ticks in a row. Deriving the decimal count from the step guarantees
 * adjacent ticks are always distinguishable, whatever the zoom.
 *
 * The unit follows the *value* (µs below 1 ms, s at or above 1000 ms) while the precision
 * follows the *step*, so a 0.001 ms step still reads "1234μs" rather than "1.234000ms".
 */
export function formatDurationAtStep(ms: number, stepMs: number): string {
	if (!Number.isFinite(ms)) return EMPTY_VALUE
	const step = Number.isFinite(stepMs) && stepMs > 0 ? stepMs : 1
	// Decimals needed to separate two ticks one step apart. The epsilon absorbs the float noise
	// in log10(0.001) = -3.0000000000000004, which would otherwise ask for one extra digit.
	const decimalsFor = (unitStep: number) =>
		Num.ReducerMax.combine(0, -mathFloor(Num.sum(mathLog10(unitStep), 1e-9)))

	if (mathAbs(ms) < 1 && step < 1) {
		return `${Num.multiply(ms, 1000).toFixed(decimalsFor(Num.multiply(step, 1000)))}μs`
	}
	if (mathAbs(ms) < 1000) {
		return `${ms.toFixed(Num.ReducerMin.combine(3, decimalsFor(step)))}ms`
	}
	if (mathAbs(ms) < 60_000) {
		return `${Num.divideUnsafe(ms, 1000).toFixed(Num.ReducerMin.combine(3, decimalsFor(Num.divideUnsafe(step, 1000))))}s`
	}
	return `${Num.divideUnsafe(ms, 60_000).toFixed(Num.ReducerMin.combine(2, decimalsFor(Num.divideUnsafe(step, 60_000))))}m`
}

// Two byte formatters, not one with a `base` option: the choice between them is
// semantic, not cosmetic. Memory, disk and network sizes are binary; storage a
// customer is billed for is quoted in decimal units, and quietly showing
// "976.6 KB" where an invoice says "1.0 MB" is a support ticket.

const BINARY_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const
const DECIMAL_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const

/** One decimal under 100, whole numbers from 100 up: the rule every byte-like unit shares. */
const byteDigits = (value: number): string => (value >= 100 ? value.toFixed(0) : value.toFixed(1))

/** Binary (1024-based) byte size: memory, disk, page weight. A negative size is bad data and reads as the placeholder. */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return EMPTY_VALUE
	if (bytes === 0) return "0 B"
	let value = bytes
	let unit = 0
	while (value >= 1024 && unit < Num.decrement(BINARY_UNITS.length)) {
		value = Num.divideUnsafe(value, 1024)
		unit = Num.increment(unit)
	}
	return `${byteDigits(value)} ${BINARY_UNITS[unit]}`
}

/** Decimal (1000-based) byte size — warehouse storage and anything billed. */
export function formatStorageBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
	let value = bytes
	let unit = 0
	while (value >= 1000 && unit < Num.decrement(DECIMAL_UNITS.length)) {
		value = Num.divideUnsafe(value, 1000)
		unit = Num.increment(unit)
	}
	return `${byteDigits(value)} ${DECIMAL_UNITS[unit]}`
}

/** Binary (1024-based) throughput. */
export function formatBytesPerSecond(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B/s"
	const units = ["B/s", "KB/s", "MB/s", "GB/s"]
	let value = bytes
	let unit = 0
	while (value >= 1024 && unit < Num.decrement(units.length)) {
		value = Num.divideUnsafe(value, 1024)
		unit = Num.increment(unit)
	}
	return `${byteDigits(value)} ${units[unit]}`
}

/**
 * A percentage on the table rule: exact zero is "0%", a non-zero share under 0.01% is
 * "<0.01%", two decimals under 1% (a low error rate's second digit matters), one decimal under
 * 100, whole numbers from 100 up, so a column stays scannable ("88.0%" above "1.0%").
 */
const tablePercentText = (pct: number): string => {
	if (pct === 0) return "0%"
	if (pct < 0.01) return "<0.01%"
	if (Number(pct.toFixed(2)) < 1) return `${pct.toFixed(2)}%`
	if (Number(pct.toFixed(1)) < 100) return `${pct.toFixed(1)}%`
	return `${pct.toFixed(0)}%`
}

/**
 * Format a 0–1 fraction as a utilization percentage for gauges and prose: two decimals under
 * 0.1%, one under 10%, whole numbers past that. A table column uses `formatPercentColumn`.
 */
export function formatPercent(fraction: number, options?: { readonly floor?: number }): string {
	if (!Number.isFinite(fraction)) return EMPTY_VALUE
	// `floor` (a fraction) renders a non-zero value under it as "<0.1%" instead of "0%".
	const floor = options?.floor
	if (floor !== undefined && fraction > 0 && fraction < floor)
		return `<${+Num.multiply(floor, 100).toFixed(4)}%`
	if (fraction < 0) return `-${formatPercent(-fraction, options)}`
	const pct = Num.multiply(fraction, 100)
	if (pct >= 0.01 && Number(pct.toFixed(1)) >= 10) return `${pct.toFixed(0)}%`
	return tablePercentText(pct)
}

/**
 * A 0–1 fraction in a table column, on the same rule as `formatErrorRate` so a column reads
 * "88.0%" above "1.0%" and "0%", never "88%" above "1.0%".
 */
export function formatPercentColumn(fraction: number): string {
	if (!Number.isFinite(fraction)) return EMPTY_VALUE
	if (fraction < 0) return `-${formatPercentColumn(-fraction)}`
	return tablePercentText(Num.multiply(fraction, 100))
}

/** Two-decimal load average. */
export function formatLoad(load: number): string {
	if (!Number.isFinite(load)) return EMPTY_VALUE
	return load.toFixed(2)
}

/** Coarse uptime: `"<1m"`, minutes, hours, `"3d 4h"`, then `"2y 14d"`; a zero trailing part is dropped (`"3y"`). */
export function formatUptime(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return EMPTY_VALUE
	const m = mathFloor(Num.divideUnsafe(seconds, 60))
	if (m < 1) return "<1m"
	if (m < 60) return `${m}m`
	const h = mathFloor(Num.divideUnsafe(m, 60))
	if (h < 24) return `${h}h`
	const d = mathFloor(Num.divideUnsafe(h, 24))
	const pair = (big: string, small: number, unit: string) => (small === 0 ? big : `${big} ${small}${unit}`)
	if (d < 365) return pair(`${d}d`, Num.remainder(h, 24), "h")
	return pair(`${mathFloor(Num.divideUnsafe(d, 365))}y`, Num.remainder(d, 365), "d")
}

/** A latency in milliseconds; the duration ladder with a placeholder for missing values. */
export function formatLatency(ms: number): string {
	if (ms == null || Number.isNaN(ms)) return EMPTY_VALUE
	return formatDuration(ms)
}

/**
 * Format an error rate (0–1 ratio) as a percentage string. A rare failure reads "<0.01%",
 * never a flat zero.
 */
export function formatErrorRate(rate: number): string {
	if (!Number.isFinite(rate)) return EMPTY_VALUE
	if (rate < 0) return `-${formatErrorRate(-rate)}`
	return tablePercentText(Num.multiply(rate, 100))
}

/**
 * Infer the bucket interval in seconds from consecutive data points.
 * Expects data with a `bucket` string timestamp field.
 */
export function inferBucketSeconds(data: ReadonlyArray<{ bucket: string }>): number | undefined {
	const [first, second] = data
	if (first === undefined || second === undefined) return undefined
	const t0 = toEpochMs(first.bucket)
	const t1 = toEpochMs(second.bucket)
	const diffMs = Num.subtract(t1, t0)
	if (diffMs <= 0 || Number.isNaN(diffMs)) return undefined
	return Num.divideUnsafe(diffMs, 1000)
}

/**
 * Parse a bucket value to a millisecond timestamp.
 *
 * Goes through `toEpochMs` so tz-less warehouse buckets are read as UTC. Without
 * it, `incomplete-buckets` compared a locally-parsed bucket against `Date.now()`
 * and mis-placed the trailing dashed segment by the browser's UTC offset.
 */
export function parseBucketMs(value: unknown): number | null {
	if (typeof value !== "string") return null
	const parsed = toEpochMs(value)
	return Number.isNaN(parsed) ? null : parsed
}

/**
 * Infer the total time range in milliseconds from an array of data points with a `bucket` key.
 */
export function inferRangeMs(data: ReadonlyArray<Record<string, unknown>>): number {
	const bucketTimes = Arr.filter(
		Arr.map(data, (row) => parseBucketMs(row.bucket)),
		(value): value is number => value != null,
	)

	if (bucketTimes.length < 2) return 0
	return Num.subtract(Num.ReducerMax.combineAll(bucketTimes), Num.ReducerMin.combineAll(bucketTimes))
}

/** Whether `date` reads 00:00 on the clock of `timeZone` (the browser's when undefined). */
const isZonedMidnight = (date: Date, timeZone: string | undefined): boolean =>
	date.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) ===
	"00:00"

const tickFormatters = new Map<string, Intl.DateTimeFormat>()

const tickFormatter = (
	locale: string | undefined,
	timeZone: string | undefined,
	options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
	const key = `${locale ?? ""}|${timeZone ?? ""}|${options.month ?? ""}|${options.hour ?? ""}|${options.minute ?? ""}|${options.second ?? ""}`
	const cached = tickFormatters.get(key)
	if (cached !== undefined) return cached
	const formatter = new Intl.DateTimeFormat(locale, { timeZone, ...options })
	tickFormatters.set(key, formatter)
	return formatter
}

/** A 12-hour clock reads "6:00 AM"; a 24-hour one keeps its leading zero ("06:00"). */
const isTwelveHourClock = (locale: string | undefined): boolean =>
	tickFormatter(locale, undefined, { hour: "numeric" }).resolvedOptions().hour12 === true

/**
 * A tick's clock, as short as the locale allows: a 12-hour clock drops the leading zero and, on
 * the hour, the minutes ("6 AM", "6:30 AM"); a 24-hour clock keeps "06:00".
 */
const formatTickClock = (
	date: Date,
	options: {
		readonly locale: string | undefined
		readonly timeZone: string | undefined
		readonly withDate: boolean
		readonly withSeconds: boolean
	},
): string => {
	const day: Intl.DateTimeFormatOptions = options.withDate ? { month: "short", day: "numeric" } : {}
	const twelveHour = isTwelveHourClock(options.locale)
	const full = tickFormatter(options.locale, options.timeZone, {
		...day,
		hour: twelveHour ? "numeric" : "2-digit",
		minute: "2-digit",
		second: options.withSeconds ? "2-digit" : undefined,
	})
	// Read off a Latin-digit formatter: the label's own parts print in the locale's digits.
	const onTheHour =
		twelveHour &&
		!options.withSeconds &&
		tickFormatter("en-US", options.timeZone, { minute: "numeric" }).format(date) === "0"
	const formatter = onTheHour
		? tickFormatter(options.locale, options.timeZone, { ...day, hour: "numeric" })
		: full
	// An h24 clock prints midnight as "24:00".
	return Str.replace(/(^|\s)24:/, "$100:")(formatter.format(date))
}

/**
 * Format a bucket timestamp label that adapts based on the overall time range:
 * - >= 24h with daily buckets, or a tick on midnight: "Feb 14"
 * - >= 24h with sub-day buckets: "Feb 14, 2 PM"
 * - 30min - 24h: "2 PM", "2:30 PM" ("14:00" on a 24-hour clock)
 * - <= 30min: "2:00:30 PM"
 */
export function formatBucketLabel(
	value: unknown,
	context: { rangeMs: number; bucketSeconds: number | undefined; timeZone?: string; locale?: string },
	mode: "tick" | "tooltip",
): string {
	if (typeof value !== "string") return ""

	// Normalize first: warehouse buckets carry no timezone marker, so parsing them
	// raw shifted every chart's axis labels by the browser's UTC offset.
	const timestamp = DateTime.make(toEpochMs(value))
	if (Option.isNone(timestamp)) return value
	const date = DateTime.toDateUtc(timestamp.value)

	const includeDate =
		context.rangeMs >= Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000) ||
		(context.bucketSeconds ?? 0) >= Num.multiply(Num.multiply(24, 60), 60)
	const includeSeconds = context.rangeMs <= Num.multiply(Num.multiply(30, 60), 1000) && !includeDate
	// The viewer's selected zone when the caller passes one; the browser's otherwise.
	const timeZone = context.timeZone
	// The browser's locale unless the caller read one (Foldkit views stay pure).
	const locale = context.locale

	if (mode === "tooltip") {
		// The tooltip header always carries the full date — ticks stay terse, but a
		// hovered point should never make the reader work out which day it was.
		return date.toLocaleString(locale, {
			timeZone,
			year: "numeric",
			month: "short",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			second: includeSeconds ? "2-digit" : undefined,
		})
	}

	if (includeDate) {
		// A tick on midnight names the day alone, so a week axis reads "Oct 20", not "Oct 20, 12:00 AM".
		if (
			(context.bucketSeconds ?? 0) >= Num.multiply(Num.multiply(24, 60), 60) ||
			isZonedMidnight(date, timeZone)
		) {
			return date.toLocaleDateString(locale, { timeZone, month: "short", day: "numeric" })
		}
		return formatTickClock(date, { locale, timeZone, withDate: true, withSeconds: false })
	}

	return formatTickClock(date, { locale, timeZone, withDate: false, withSeconds: includeSeconds })
}

const bucketLabelMap: Record<number, string> = {
	60: "/min",
	300: "/5min",
	900: "/15min",
	3600: "/h",
	14400: "/4h",
	86400: "/d",
} satisfies Record<number, string>

/**
 * Map bucket interval seconds to a human-readable rate suffix.
 */
export function bucketIntervalLabel(seconds: number | undefined): string {
	if (seconds == null) return ""
	return bucketLabelMap[seconds] ?? ""
}

/**
 * Format a throughput value with a rate suffix for chart axes.
 */
export function formatThroughput(value: number, suffix: string): string {
	return `${formatRate(value)}${suffix}`
}

// `toLocaleString` with options builds a formatter per call; a list of rates formats hundreds a render.
const rateFormats = {
	whole: new Intl.NumberFormat(),
	oneDecimal: new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }),
	twoSignificant: new Intl.NumberFormat(undefined, { maximumSignificantDigits: 2 }),
}

/**
 * A per-second (or per-anything) rate at reading precision: compacted past 1K, whole above 100,
 * one decimal above 1, two significant digits below. `formatNumber` keeps three decimals, which
 * turns a request rate into "12.346".
 */
export function formatRate(value: number): string {
	if (!Number.isFinite(value)) return EMPTY_VALUE
	const abs = mathAbs(value)
	if (abs >= 1_000) return formatNumber(value)
	if (abs >= 100) return rateFormats.whole.format(Num.round(value, 0))
	if (abs >= 1) return rateFormats.oneDecimal.format(value)
	return rateFormats.twoSignificant.format(value)
}

/** Decimals a percentage may grow to before the number stops being readable. */
const PERCENT_MAX_DIGITS = 6
const PERCENT_SMALLEST = 10 ** -PERCENT_MAX_DIGITS

/**
 * A percentage at one decimal — but never rounded down to a flat `0.0%`.
 *
 * `toFixed(1)` turns everything under 0.05 into zero, so a chart of a
 * sub-0.05% rate came out as a column of `0.0%` ticks with a `0.0%` readout
 * over it: the axis said the series was flat zero when it was not. Below that
 * floor the decimals grow until the first significant digit shows, and past
 * the cap the value is reported as smaller than the smallest thing this can
 * write. At or above the floor — and at exactly zero — the output is what it
 * always was.
 *
 * The third percentage rule in this file, and deliberately so: `formatPercent`
 * floors to `0%` because a utilization gauge reading `0.003%` is noise, and
 * `formatErrorRate` is fixed to two decimals because an error rate is read
 * against other error rates. This one formats a **chart axis**, where the
 * whole job is the magnitude and rounding it away is the failure. It borrows
 * `formatErrorRate`'s `<` idiom for the bottom of its range.
 */
const percentText = (pct: number): string => {
	const abs = mathAbs(pct)
	if (abs === 0 || abs >= 0.05) return `${pct.toFixed(1)}%`
	const rounded = Number(
		pct.toFixed(Num.ReducerMin.combine(PERCENT_MAX_DIGITS, Num.increment(ceil(-mathLog10(abs))))),
	)
	if (rounded !== 0) return `${rounded}%`
	return pct < 0 ? `>-${PERCENT_SMALLEST}%` : `<${PERCENT_SMALLEST}%`
}

/** One formatter per catalogued widget unit (`WIDGET_UNITS`); a new token fails to compile here. */
const UNIT_FORMATS = {
	none: formatNumber,
	number: formatNumber,
	short: formatNumber,
	percent: (num: number) => percentText(Num.multiply(num, 100)),
	// For sources that already report 0–100 (PlanetScale's `*_util_percentages`, NATS varz
	// `cpu`, most Prometheus exporters). Without this they had to borrow `percent` and render
	// 100× high, or drop the `%` entirely by falling back to `number`.
	percent_100: (num: number) => percentText(num),
	duration_ms: (num: number) => formatDuration(num),
	duration_us: (num: number) => formatDuration(Num.divideUnsafe(num, 1000)),
	duration_s: (num: number) => formatDuration(Num.multiply(num, 1000)),
	duration_ns: (num: number) => formatDuration(Num.divideUnsafe(num, 1_000_000)),
	requests_per_sec: (num: number) => `${formatNumber(num)}/s`,
	// Decimal, deliberately: widgets with a `bytes` unit live in saved user
	// dashboards, and switching them to a 1024 base would silently rewrite
	// every one of those readouts (1_000_000 → "976.6 KB" instead of "1.0 MB").
	// Signed: a gauge can read below zero (a delta, a free-space change), and `formatStorageBytes`
	// alone prints every negative size as "0 B".
	bytes: (num: number) => (num < 0 ? `-${formatStorageBytes(-num)}` : formatStorageBytes(num)),
} satisfies Record<(typeof WIDGET_UNITS)[number]["token"], (num: number) => string>

// Spend per bucket is often a fraction of a cent, which two decimals print as "$0.00".
const formatCurrencyAmount = (num: number, currency: string): string =>
	num !== 0 && mathAbs(num) < 0.01
		? num.toLocaleString("en-US", { style: "currency", currency, maximumSignificantDigits: 2 })
		: formatCurrency(num, currency)

/** The ISO code of a money unit: `"usd"` or `"currency:EUR"`; undefined for any other unit. */
const currencyOfUnit = (unit: string | undefined): string | undefined => {
	if (unit === "usd") return "USD"
	const match = unit === undefined ? null : /^currency:([A-Z]{3})$/u.exec(unit)
	return match?.[1]
}

/** A money unit for `formatValueByUnit` and chart ticks: `currencyUnit("EUR")` is `"currency:EUR"`. */
export const currencyUnit = (currency: string): string | undefined =>
	/^[A-Za-z]{3}$/u.test(currency) ? `currency:${Str.toUpperCase(currency)}` : undefined

/**
 * A unit read as another one: the value times `scale` is in `base`, and `suffix` follows it.
 * `scaledUnit("bytes", 1024, "/s")` is `"scaled:bytes:1024:/s"`, so 2 reads "2.0 KB/s"; a base
 * of `number` is a plain number. An OTel `MiBy`, `By/s` or `Cel` has no catalogued unit of its own.
 */
export const scaledUnit = (base: string, scale = 1, suffix = ""): string =>
	`scaled:${base}:${scale}:${suffix}`

interface ScaledUnit {
	readonly base: string
	readonly scale: number
	readonly suffix: string
}

const scaledOfUnit = (unit: string | undefined): ScaledUnit | undefined => {
	const match = unit === undefined ? null : /^scaled:([a-z_0-9]+):([^:]+):(.*)$/su.exec(unit)
	const scale = Number(match?.[2])
	return match === null || !Number.isFinite(scale) || scale <= 0
		? undefined
		: { base: match[1] ?? "number", scale, suffix: match[3] ?? "" }
}

const isUnitToken = (unit: string): unit is keyof typeof UNIT_FORMATS =>
	Rec.has<string, (num: number) => string>(UNIT_FORMATS, unit)

/**
 * Format a numeric value according to a unit type. Used by chart Y-axis ticks, tooltips,
 * and stat widgets; an uncatalogued unit (a stored `"GB"`) renders as a plain number.
 */
export const formatValueByUnit = (num: number, unit?: string): string => {
	const scaled = scaledOfUnit(unit)
	// No suffix after the placeholder: a missing value reads as missing, not as "°C".
	if (scaled !== undefined)
		return Number.isFinite(num)
			? `${formatValueByUnit(Num.multiply(num, scaled.scale), scaled.base)}${scaled.suffix}`
			: EMPTY_VALUE
	const currency = currencyOfUnit(unit)
	return currency !== undefined
		? formatCurrencyAmount(num, currency)
		: unit !== undefined && isUnitToken(unit)
			? UNIT_FORMATS[unit](num)
			: formatNumber(num)
}

const DURATION_TO_MS = new Map([
	["duration_ms", 1],
	["duration_us", 0.001],
	["duration_s", 1000],
	["duration_ns", 0.000_001],
])

/** d3's tick step for about `count` ticks across `span`: 1, 2 or 5 times a power of ten. */
const tickStep = (span: number, count: number): number => {
	const raw = Num.divideUnsafe(span, Num.ReducerMax.combine(1, count))
	const power = 10 ** mathFloor(mathLog10(raw))
	const error = Num.divideUnsafe(raw, power)
	return Num.multiply(error >= 7.07 ? 10 : error >= 3.16 ? 5 : error >= 1.41 ? 2 : 1, power)
}

/** Decimals that keep two ticks one `step` apart distinct; the epsilon absorbs log10 float noise. */
const stepDecimals = (step: number, cap: number): number =>
	Num.ReducerMin.combine(cap, Num.ReducerMax.combine(0, -mathFloor(Num.sum(mathLog10(step), 1e-9))))

const DURATION_AXIS_UNITS = [
	{ suffix: "μs", ms: 0.001, below: 1 },
	{ suffix: "ms", ms: 1, below: 1000 },
	{ suffix: "s", ms: 1000, below: 60_000 },
	{ suffix: "m", ms: 60_000, below: 3_600_000 },
	{ suffix: "h", ms: 3_600_000, below: Number.POSITIVE_INFINITY },
] as const

/** The next nice step up: 1 to 2, 2 to 5, 5 to 10, at any power of ten. */
const nextNiceStep = (step: number): number => {
	const power = 10 ** mathFloor(Num.sum(mathLog10(step), 1e-9))
	const multiple = Num.divideUnsafe(step, power)
	return Num.multiply(multiple < 1.5 ? 2 : multiple < 3.5 ? 5 : 10, power)
}

const ticksBetween = (lo: number, hi: number, step: number): number =>
	Num.increment(
		Num.subtract(
			mathFloor(Num.sum(Num.divideUnsafe(hi, step), 1e-9)),
			ceil(Num.subtract(Num.divideUnsafe(lo, step), 1e-9)),
		),
	)

/**
 * The tick step for `domain`. With `max`, the step grows to the next nice one until at most
 * `max` ticks fit, so a short chart reads "0, 1s, 2s" instead of five crammed labels.
 */
const axisStep = (domain: readonly [number, number], count: number, max: number | undefined): number => {
	const lo = Num.ReducerMin.combine(domain[0], domain[1])
	const hi = Num.ReducerMax.combine(domain[0], domain[1])
	const base = tickStep(Num.subtract(hi, lo), count)
	if (max === undefined) return base
	const widest = nextNiceStep(nextNiceStep(base))
	const steps = [base, nextNiceStep(base), widest]
	return Option.getOrElse(
		Arr.findFirst(steps, (step) => ticksBetween(lo, hi, step) <= max),
		() => nextNiceStep(widest),
	)
}

export interface AxisTickOptions {
	/** The most ticks the axis may draw; the step coarsens to stay under it. */
	readonly max?: number
}

/** Tick values one step apart inside `domain`, so labels from `axisTickFormatter` match the ticks drawn. */
export function axisTickValues(
	domain: readonly [number, number],
	count = 5,
	options?: AxisTickOptions,
): ReadonlyArray<number> {
	const lo = Num.ReducerMin.combine(domain[0], domain[1])
	const hi = Num.ReducerMax.combine(domain[0], domain[1])
	if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi === lo) return [lo]
	const step = axisStep(domain, count, options?.max)
	const first = ceil(Num.subtract(Num.divideUnsafe(lo, step), 1e-9))
	const last = mathFloor(Num.sum(Num.divideUnsafe(hi, step), 1e-9))
	// Multiply rather than accumulate, so 0.1 steps never drift to 0.30000000000000004.
	return Array.from({ length: Num.increment(Num.subtract(last, first)) }, (_, i) =>
		Number(Num.multiply(Num.sum(first, i), step).toPrecision(12)),
	)
}

/**
 * Tick labels for a y axis: every tick in the largest tick's unit, at one shared precision
 * derived from the tick step, so an axis reads "0, 250ms, 500ms" or "0, 1s, 2s" instead of mixing "0μs",
 * "500.0ms" and "1.00s". Units without an axis rule fall back to `formatValueByUnit`.
 */
export function axisTickFormatter(
	unit: string | undefined,
	domain: readonly [number, number],
	count = 5,
	options?: AxisTickOptions,
): (value: number) => string {
	const scaled = scaledOfUnit(unit)
	if (scaled !== undefined) {
		// The base unit picks its ticks' precision from the domain in its own scale.
		const inBase = axisTickFormatter(
			scaled.base,
			[Num.multiply(domain[0], scaled.scale), Num.multiply(domain[1], scaled.scale)],
			count,
			options,
		)
		return (value) =>
			!Number.isFinite(value)
				? EMPTY_VALUE
				: value === 0
					? "0"
					: `${inBase(Num.multiply(value, scaled.scale))}${scaled.suffix}`
	}
	// The zero tick reads "0" on every axis, never "0/s", "0.00" or "0μs".
	const byUnit = (value: number) => (value === 0 ? "0" : formatValueByUnit(value, unit))
	const span = mathAbs(Num.subtract(domain[1], domain[0]))
	if (!Number.isFinite(span) || span === 0) return byUnit
	const step = axisStep(domain, count, options?.max)
	const toMs = unit === undefined ? undefined : DURATION_TO_MS.get(unit)
	if (toMs !== undefined) {
		// The unit follows the largest tick drawn, not the domain top, so an axis that stops
		// under 1s reads in ms ("0, 250ms, 500ms").
		const ticks = axisTickValues(domain, count, options)
		const largest = Num.multiply(Num.ReducerMax.combineAll(Arr.map(ticks, (t) => mathAbs(t))), toMs)
		const axisUnit = Option.getOrElse(
			Arr.findFirst(DURATION_AXIS_UNITS, (u) => largest < u.below),
			() => DURATION_AXIS_UNITS[4],
		)
		const decimals = stepDecimals(Num.divideUnsafe(Num.multiply(step, toMs), axisUnit.ms), 3)
		return (value) =>
			!Number.isFinite(value)
				? EMPTY_VALUE
				: value === 0
					? "0"
					: `${Num.divideUnsafe(Num.multiply(value, toMs), axisUnit.ms).toFixed(decimals)}${axisUnit.suffix}`
	}
	const currency = currencyOfUnit(unit)
	if (currency !== undefined) {
		// Ticks a whole unit apart read "$10", not "$10.00"; finer steps show both cent digits.
		const decimals = stepDecimals(step, 2) > 0 ? 2 : 0
		const format = new Intl.NumberFormat("en-US", {
			style: "currency",
			currency,
			minimumFractionDigits: decimals,
			maximumFractionDigits: decimals,
		})
		return (value) => (!Number.isFinite(value) ? EMPTY_VALUE : value === 0 ? "0" : format.format(value))
	}
	if (unit === "percent" || unit === "percent_100") {
		const scale = unit === "percent" ? 100 : 1
		const decimals = stepDecimals(Num.multiply(step, scale), PERCENT_MAX_DIGITS)
		return (value) =>
			!Number.isFinite(value)
				? EMPTY_VALUE
				: value === 0
					? "0"
					: `${Num.multiply(value, scale).toFixed(decimals)}%`
	}
	return byUnit
}

/**
 * The noun for a count: `pluralize(1, "host")` is "host", `pluralize(3, "host")` is "hosts".
 * Pass `plural` for irregular nouns (`pluralize(n, "query", "queries")`).
 */
export function pluralize(count: number, singular: string, plural: string = `${singular}s`): string {
	return count === 1 ? singular : plural
}

/** A count with its noun: `countLabel(3, "host")` is "3 hosts". The number is not compacted. */
export function countLabel(count: number, singular: string, plural?: string, locale?: string): string {
	return `${count.toLocaleString(locale)} ${pluralize(count, singular, plural)}`
}

/**
 * A per-hour rate in whatever unit reads naturally. "0.02 times per hour" is
 * technically right and useless; "3 times a week" is the same number said in a
 * way a reader can picture.
 */
export function formatRatePerHour(perHour: number): string {
	const round = (n: number) =>
		n >= 10 ? Num.round(n, 0) : Num.divideUnsafe(Num.round(Num.multiply(n, 10), 0), 10)
	if (perHour >= 1) return `${round(perHour)}× an hour`
	const perDay = Num.multiply(perHour, 24)
	if (perDay >= 1) return `${round(perDay)}× a day`
	return `${round(Num.multiply(perDay, 7))}× a week`
}
