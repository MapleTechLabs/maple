// Warehouse DateTime normalization
//
// ClickHouse / Tinybird return `DateTime` columns as strings like
// "2026-05-24 14:30:00" — UTC, but with NO timezone marker and a space
// separator. Passing that shape to `new Date(str)` / `Date.parse(str)` makes
// V8 parse it as LOCAL time, shifting the value by the runtime's UTC offset.
//
// These helpers are the single source of truth for turning a warehouse
// DateTime string into an unambiguous UTC value. Already-zoned strings (with a
// `Z` or numeric offset) and non-matching shapes are passed through untouched.

import {
	Number as Num,
	DateTime,
	Effect,
	Option,
	Schema,
	SchemaGetter,
	SchemaIssue,
	Array as Arr,
	String as Str,
} from "effect"

/** Construct local calendar fields with a zero-based month, including day zero
 * and month overflow. The local setters also handle daylight saving transitions. */
export const localCalendarDate = (
	year: number,
	month: number,
	day: number,
	hours = 0,
	minutes = 0,
	seconds = 0,
): Date => {
	const date = DateTime.toDateUtc(DateTime.makeUnsafe(0))
	date.setFullYear(year, month, day)
	date.setHours(hours, minutes, seconds, 0)
	return date
}

const WAREHOUSE_DATETIME_PATTERN = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/

/**
 * Normalize a warehouse (ClickHouse/Tinybird) DateTime string to an ISO-8601
 * UTC string with an explicit `Z`. Strings that don't match the tz-less
 * `YYYY-MM-DD HH:MM:SS[.fff]` shape (e.g. already carry a `Z`/offset, or aren't
 * timestamps) are returned trimmed but otherwise unchanged.
 */
export function warehouseDateTimeToIso(value: string): string {
	const trimmed = Str.trim(value)
	const match = WAREHOUSE_DATETIME_PATTERN.exec(trimmed)
	if (!match) {
		return trimmed
	}

	const [, date, time, fractional] = match
	if (!fractional) {
		return `${date}T${time}Z`
	}

	const milliseconds = Str.slice(0, 3)(`${fractional}000`)
	return `${date}T${time}.${milliseconds}Z`
}

/**
 * Parse a warehouse DateTime string into epoch milliseconds, treating tz-less
 * values as UTC. Returns `NaN` for unparseable input (matching `Date.parse`).
 */
export function parseWarehouseDateTime(value: string): number {
	return Date.parse(warehouseDateTimeToIso(value))
}

/** Keep an invalid warehouse date as Invalid Date so a single bad field cannot discard the row. */
export function warehouseDateTimeToDate(value: string): Date {
	const date = DateTime.toDateUtc(DateTime.makeUnsafe(0))
	date.setTime(parseWarehouseDateTime(value))
	return date
}

/**
 * Format epoch milliseconds as the tz-less second-precision
 * `YYYY-MM-DD HH:MM:SS` shape ClickHouse/Tinybird DateTime params expect
 * (UTC wall clock, space separator, no fractional part).
 *
 * This is the canonical formatter. It previously existed as ~50 local copies
 * named `fmt`, `fmtUTC`, `tinybirdDateTime`, `toTinybirdDateTime`,
 * `fmtWarehouseTime`, `msToWarehouseDateTime`, `warehouseDate`,
 * `formatForTinybird`, and `toWarehouseDateTime` — all identical.
 */
export function formatWarehouseDateTime(epochMs: number): string {
	return Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(epochMs))))
}

/**
 * Millisecond-precision variant: `YYYY-MM-DD HH:MM:SS.mmm`.
 *
 * A minority of callers deliberately keep the fractional part (DateTime64
 * columns, replay fixtures whose ordering is sub-second). Distinct from
 * `formatWarehouseDateTime` because truncating those to whole seconds
 * collapses events that must stay ordered.
 */
const HOUR_MS = 3_600_000

/**
 * The whole hours `serviceHealthSnapshotQuery` reads for a window, [floor(start), ceil(end)),
 * at the query's whole-second precision. Rates over that read divide by `seconds`.
 */
export function serviceHealthSnapshotHours(
	startTime: string,
	endTime: string,
): { readonly startMs: number; readonly endMs: number; readonly seconds: number } {
	const startSecondMs = Num.multiply(
		Math.floor(Num.divideUnsafe(parseWarehouseDateTime(startTime), 1000)),
		1000,
	)
	const endSecondMs = Num.multiply(
		Math.floor(Num.divideUnsafe(parseWarehouseDateTime(endTime), 1000)),
		1000,
	)
	const startMs = Num.multiply(Math.floor(Num.divideUnsafe(startSecondMs, HOUR_MS)), HOUR_MS)
	const endMs = Num.multiply(
		Math.floor(Num.divideUnsafe(Num.subtract(Num.sum(endSecondMs, HOUR_MS), 1000), HOUR_MS)),
		HOUR_MS,
	)
	return {
		startMs,
		endMs,
		seconds: Num.divideUnsafe(Num.ReducerMax.combine(0, Num.subtract(endMs, startMs)), 1000),
	}
}

export function formatWarehouseDateTimeMs(epochMs: number): string {
	return Str.replace(/Z$/, "")(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(epochMs))))
}

/** Preserve exact instants on query paths that also accept fractional bounds. */
export function formatQueryBound(epochMs: number): string {
	return Num.remainder(epochMs, 1000) === 0
		? formatWarehouseDateTime(epochMs)
		: formatWarehouseDateTimeMs(epochMs)
}

// Everything above is string plumbing any caller may skip. What follows makes
// a *validated* warehouse timestamp its own type, so the plumbing can't be
// skipped by accident: a `WarehouseDateTime` exists only because something
// decoded it, and the places that build SQL ask for that type by name.

/**
 * The accepted input grammar for an agent- or client-supplied timestamp:
 * `YYYY-MM-DD[ T]HH:MM:SS` with an optional fractional part and an optional
 * `Z`/±HH:MM offset, or a bare `YYYY-MM-DD` date.
 *
 * Deliberately narrower than `Date.parse`, which is the whole point. `Date.parse`
 * accepts `"2026"`, `"Aug 25"` and other partials, so a NaN check alone lets a
 * sheared timestamp through as a confidently-wrong window rather than an error.
 */
const TIME_INPUT_PATTERN =
	/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)?$/

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

const isLeapYear = (year: number) =>
	(Num.remainder(year, 4) === 0 && Num.remainder(year, 100) !== 0) || Num.remainder(year, 400) === 0

/**
 * Structure is not enough: `2026-13-01` and `2026-02-30` both match the grammar
 * and are both nonsense.
 *
 * The fields are checked as written rather than by parsing, because V8 does not
 * reject day overflow — `Date.parse("2026-02-30T00:00:00Z")` silently rolls over
 * to 2 March. Left to the parser, a typo becomes a confidently wrong window
 * instead of an error. Timezone offsets legitimately shift the day, so the
 * as-written fields are the only stable thing to validate.
 */
const hasRealCalendarFields = (value: string): boolean => {
	const [, y, mo, d, h, mi, s] =
		/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/.exec(value) ?? []
	if (y === undefined || mo === undefined || d === undefined) return false

	const month = Number(mo)
	if (month < 1 || month > 12) return false

	const maxDay = month === 2 && isLeapYear(Number(y)) ? 29 : (DAYS_IN_MONTH[Num.decrement(month)] ?? 0)
	const day = Number(d)
	if (day < 1 || day > maxDay) return false

	// Absent for a bare date, in which case midnight is implied.
	if (h === undefined || mi === undefined || s === undefined) return true
	return Number(h) <= 23 && Number(mi) <= 59 && Number(s) <= 59
}

/**
 * Grammar and calendar validity in one check, so one message can cover both.
 *
 * The message matters as much as the verdict: these failures are read by models
 * mid-tool-call and are their only chance to self-correct. The default rendering
 * for a pattern check is the raw regex source, which tells a caller nothing about
 * what to send instead — so the offending value and the accepted shapes are
 * spelled out here.
 */
const isWarehouseTimeInput = Schema.makeFilter(
	(value: string) => {
		if (!TIME_INPUT_PATTERN.test(value)) {
			return `\`${value}\` is not a timestamp — expected \`YYYY-MM-DD HH:mm:ss\` (UTC) or an ISO-8601 timestamp`
		}
		if (!hasRealCalendarFields(value) || Number.isNaN(parseWarehouseDateTime(value))) {
			return `\`${value}\` is not a real date and time`
		}
		return undefined
	},
	{ title: "warehouseTimeInput" },
)

/**
 * A warehouse `DateTime` literal: canonical `YYYY-MM-DD HH:mm:ss`, UTC, no
 * fractional part. Safe to interpolate into a `DateTime` comparison or wrap in
 * `toDateTime()`.
 *
 * Branded so it cannot be produced by string manipulation — only by decoding
 * through {@link WarehouseTimeInput} or by {@link warehouseDateTime}.
 */
export const WarehouseDateTime = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u), isWarehouseTimeInput),
	Schema.brand("@maple/WarehouseDateTime"),
).annotate({
	title: "WarehouseDateTime",
	description: "UTC warehouse DateTime literal, `YYYY-MM-DD HH:mm:ss` (e.g. `2026-08-25 08:47:52`).",
})
export type WarehouseDateTime = typeof WarehouseDateTime.Type

/**
 * A warehouse `DateTime64(3)` literal: `YYYY-MM-DD HH:mm:ss.SSS`, UTC, no zone.
 *
 * The millisecond sibling of {@link WarehouseDateTime}, and branded for the same
 * reason: the shapes a hand-built string reaches for — whole seconds, or ISO
 * with `T`/`Z` — are both wrong here. Seconds collapse the sub-second ordering
 * that a `DateTime64(3)` sort key exists to keep, and the Events API's JSONPath
 * parser rejects `T`/`Z` outright, so an ingest row carrying one is dropped by
 * the warehouse rather than by any check in front of it.
 */
export const WarehouseDateTime64 = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/u)),
	Schema.brand("@maple/WarehouseDateTime64"),
).annotate({
	title: "WarehouseDateTime64",
	description:
		"UTC warehouse DateTime64(3) literal, `YYYY-MM-DD HH:mm:ss.SSS` (e.g. `2026-08-25 08:47:52.041`).",
})
export type WarehouseDateTime64 = typeof WarehouseDateTime64.Type

/**
 * Format epoch milliseconds as a {@link WarehouseDateTime64} — the one
 * sanctioned way to mint the brand, mirroring {@link warehouseDateTime}.
 */
export function warehouseDateTime64(epochMs: number): WarehouseDateTime64 {
	return WarehouseDateTime64.make(formatWarehouseDateTimeMs(epochMs))
}

/**
 * Decodes any accepted timestamp input — ISO-8601 with `Z` or an offset, the
 * warehouse shape with or without fractional seconds, a bare date — into a
 * canonical {@link WarehouseDateTime}.
 *
 * Rejecting here rather than at the warehouse is the point: an unparseable bound
 * used to reach ClickHouse verbatim and fail as `Cannot parse string … as
 * DateTime`, an error the caller could neither predict nor act on.
 */
export const WarehouseTimeInput = Schema.String.pipe(
	Schema.check(isWarehouseTimeInput),
	Schema.decodeTo(WarehouseDateTime, {
		// Total by construction: the checks above already proved this parses.
		decode: SchemaGetter.transform((value: string) => warehouseDateTime(parseWarehouseDateTime(value))),
		encode: SchemaGetter.passthrough(),
	}),
).annotate({
	title: "WarehouseTimeInput",
	// `examples` is typed against the decoded (branded) type while the published
	// schema shows the encoded form, so the samples live in the description —
	// which is the part a model reads anyway.
	description:
		"`YYYY-MM-DD HH:mm:ss` (UTC) or an ISO-8601 timestamp, e.g. `2026-08-25 08:47:52` or `2026-08-25T08:47:52Z`.",
})

/**
 * Format epoch milliseconds as a {@link WarehouseDateTime}.
 *
 * The one sanctioned way to mint the brand without decoding, for values that are
 * already numbers — `Date.now()`, a window offset — and so cannot be malformed.
 */
export function warehouseDateTime(epochMs: number): WarehouseDateTime {
	return WarehouseDateTime.make(formatWarehouseDateTime(epochMs))
}

// Columns declared `T.dateTime` / `T.dateTime64` decode to `DateTime.Utc` in
// effect-orm. These codecs put that value back on Maple's HTTP wire in exactly
// the string ClickHouse would have sent, so clients see no change.

/**
 * A time input as a `DateTime.Utc`: the warehouse wire shape (tz-less, read as
 * UTC) or ISO-8601 with `Z`/offset. `None` for anything else, including
 * impossible calendar dates. The replacement for `parseWarehouseDateTime`.
 */
export const parseUtc = (value: string): Option.Option<DateTime.Utc> => {
	const trimmed = Str.trim(value)
	return TIME_INPUT_PATTERN.test(trimmed) && hasRealCalendarFields(trimmed)
		? Option.map(DateTime.make(warehouseDateTimeToIso(trimmed)), DateTime.toUtc)
		: Option.none()
}

/** Parses the warehouse wire shape (tz-less = UTC), or ISO with `Z`/offset. */
const warehouseWireToUtc = SchemaGetter.transformEffect<DateTime.Utc, string>((value, options) =>
	Effect.fromOption(parseUtc(value)).pipe(
		Effect.mapError(
			() =>
				new SchemaIssue.InvalidValue(
					{ message: `\`${value}\` is not a warehouse DateTime` },
					value,
					options,
				),
		),
	),
)

/** `DateTime.Utc` -> `YYYY-MM-DD hh:mm:ss[.SSS]`; second precision floors. */
const utcToWarehouseWire = (fractionDigits: 0 | 3) =>
	SchemaGetter.transform<string, DateTime.Utc>((value) =>
		Str.replace("T", " ")(Str.slice(0, fractionDigits === 0 ? 19 : 23)(DateTime.formatIso(value))),
	)

/**
 * A ClickHouse `DateTime` column on the wire: `YYYY-MM-DD hh:mm:ss` (UTC) <->
 * `DateTime.Utc`. Encoding floors to whole seconds, as the column does.
 */
export const DateTimeUtcFromWarehouse = Schema.String.pipe(
	Schema.decodeTo(Schema.DateTimeUtc, { decode: warehouseWireToUtc, encode: utcToWarehouseWire(0) }),
).annotate({
	title: "DateTimeUtcFromWarehouse",
	description: "UTC timestamp, `YYYY-MM-DD HH:mm:ss` (e.g. `2026-08-25 08:47:52`).",
})

/**
 * A ClickHouse `DateTime64(3)` column on the wire: `YYYY-MM-DD hh:mm:ss.SSS`.
 * There is deliberately no `DateTime64(9)` sibling: `DateTime.Utc` holds
 * milliseconds, so nanosecond columns cannot round-trip through it.
 */
export const DateTimeUtcFromWarehouse64 = Schema.String.pipe(
	Schema.decodeTo(Schema.DateTimeUtc, { decode: warehouseWireToUtc, encode: utcToWarehouseWire(3) }),
).annotate({
	title: "DateTimeUtcFromWarehouse64",
	description: "UTC timestamp, `YYYY-MM-DD HH:mm:ss.SSS` (e.g. `2026-08-25 08:47:52.041`).",
})

// The time picker persists relative ranges as shorthand ("15m", "7d", "3mo",
// "today"). This grammar used to exist three times over — in the web app (on
// date-fns), in the MCP dashboard resolver (on Effect DateTime, approximating a
// month as 30 days), and in the query engine's own limits module — which is how
// `mo` came to mean different spans depending on which one you asked.
//
// Month and day arithmetic is done on calendar components in the caller's
// `timeZone` — the viewer's selected zone in the browser — matching date-fns'
// `subMonths`/`startOfDay` in that zone. Day and week windows additionally snap
// their start to that zone's midnight and count today as day one, so "7d" is
// seven calendar days rather than a rolling 168 hours. Without a `timeZone` the
// runtime's local calendar is used: on a Worker, local is UTC, which is the only
// sensible reading server-side. One implementation serves both.

// `Date` only knows two calendars — UTC and the runtime's local zone — so every
// "midnight in Europe/Berlin" question goes through `Intl`. The trick is the
// standard one: read the wall-clock components in the zone, do the calendar
// arithmetic on those components as if they were UTC, then convert the result
// back to an instant by subtracting the zone's offset at that wall-clock time.

/** Wall-clock components of `epochMs` in `timeZone`. */
export interface ZonedDateParts {
	year: number
	month: number
	day: number
	hour: number
	minute: number
	second: number
}

const zonedPartsFormatters = new Map<string, Intl.DateTimeFormat>()

function zonedPartsFormatter(timeZone: string): Intl.DateTimeFormat {
	let formatter = zonedPartsFormatters.get(timeZone)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		})
		zonedPartsFormatters.set(timeZone, formatter)
	}
	return formatter
}

export function zonedDateParts(epochMs: number, timeZone: string): ZonedDateParts {
	const parts = zonedPartsFormatter(timeZone).formatToParts(
		DateTime.toDateUtc(DateTime.makeUnsafe(epochMs)),
	)
	const read = (type: Intl.DateTimeFormatPartTypes): number => {
		return Option.match(
			Arr.findFirst(parts, (candidate) => candidate.type === type),
			{ onNone: () => 0, onSome: (part) => Number.parseInt(part.value, 10) },
		)
	}
	return {
		year: read("year"),
		month: read("month"),
		day: read("day"),
		// `hourCycle: "h23"` is not honoured by every engine; "24" still shows up.
		hour: Num.remainder(read("hour"), 24),
		minute: read("minute"),
		second: read("second"),
	}
}

const HALF_DAY_MS = Num.multiply(Num.multiply(Num.multiply(12, 60), 60), 1000)

/**
 * The instant a wall clock in `timeZone` names. Out-of-range components roll
 * over like `Date.UTC`.
 *
 * A wall clock can name two instants (the hour repeated when clocks fall back)
 * or none (the hour skipped when they spring forward). Every offset the zone
 * uses within half a day of the reading is tried; of the candidates that read
 * back as the requested wall clock the earlier wins, and when none does — a
 * skipped hour — the later one, so the clock moves forward across the gap the
 * way a wall clock does. That is what makes "midnight" of a day whose DST
 * change is at 00:00 (Havana, Santiago) land on 01:00 of that day rather than
 * 23:00 of the previous one.
 */
export function zonedPartsToEpochMs(parts: ZonedDateParts, timeZone: string): number {
	const asUtc = Date.UTC(
		parts.year,
		Num.decrement(parts.month),
		parts.day,
		parts.hour,
		parts.minute,
		parts.second,
	)
	const offsets = new Set<number>()
	for (const probe of [Num.subtract(asUtc, HALF_DAY_MS), asUtc, Num.sum(asUtc, HALF_DAY_MS)]) {
		offsets.add(timeZoneOffsetMs(timeZone, probe))
	}
	const candidates = Arr.map([...offsets], (offset) => Num.subtract(asUtc, offset)).sort((a, b) =>
		Num.subtract(a, b),
	)
	// Compare against the components AFTER `Date.UTC` rolled them over: a caller
	// may pass `day: -6` to mean "six days before the 1st", and the wall clock
	// read back from a candidate is always normalized.
	const target = DateTime.toDateUtc(DateTime.makeUnsafe(asUtc))
	const readsBack = (instant: number): boolean => {
		const wall = zonedDateParts(instant, timeZone)
		return (
			wall.year === target.getUTCFullYear() &&
			wall.month === Num.increment(target.getUTCMonth()) &&
			wall.day === target.getUTCDate() &&
			wall.hour === target.getUTCHours() &&
			wall.minute === target.getUTCMinutes() &&
			wall.second === target.getUTCSeconds()
		)
	}
	return Option.getOrElse(Arr.findFirst(candidates, readsBack), () => candidates.at(-1) ?? asUtc)
}

/** `timeZone`'s offset from UTC at `epochMs`, in ms; positive east of Greenwich. */
export function timeZoneOffsetMs(timeZone: string, epochMs: number): number {
	const parts = zonedDateParts(epochMs, timeZone)
	const wallClockAsUtc = Date.UTC(
		parts.year,
		Num.decrement(parts.month),
		parts.day,
		parts.hour,
		parts.minute,
		parts.second,
	)
	// Drop the sub-second part: the wall clock was read at whole seconds.
	return Num.subtract(wallClockAsUtc, Num.multiply(Math.floor(Num.divideUnsafe(epochMs, 1000)), 1000))
}

/** Midnight in `timeZone` for the day containing `epochMs`. */
export function startOfDayInTimeZone(epochMs: number, timeZone: string): number {
	const parts = zonedDateParts(epochMs, timeZone)
	return zonedPartsToEpochMs({ ...parts, hour: 0, minute: 0, second: 0 }, timeZone)
}

const RELATIVE_RANGE_PATTERN = /^(\d+)(mo|m|h|d|w)$/

const MS: Record<string, number> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 604_800_000,
} satisfies Record<string, number>

/**
 * Shift `date` by whole calendar months, clamping the day-of-month to the
 * target month's length (31 Mar − 1mo → 28 Feb, never 3 Mar). Mirrors
 * date-fns' `subMonths` so the web app's behaviour is preserved exactly.
 */
function addCalendarMonths(epochMs: number, months: number, timeZone: string | undefined): number {
	if (timeZone === undefined) {
		const shifted = DateTime.toDateUtc(DateTime.makeUnsafe(epochMs))
		const day = shifted.getDate()
		// Park on the 1st before changing month, so the month set can't overflow.
		shifted.setDate(1)
		shifted.setMonth(Num.sum(shifted.getMonth(), months))
		const daysInTargetMonth = localCalendarDate(
			shifted.getFullYear(),
			Num.increment(shifted.getMonth()),
			0,
		).getDate()
		shifted.setDate(Num.ReducerMin.combine(day, daysInTargetMonth))
		return shifted.getTime()
	}
	const parts = zonedDateParts(epochMs, timeZone)
	// Zero-based month arithmetic on the 1st, then clamp the day the same way.
	const target = DateTime.toDateUtc(
		DateTime.makeUnsafe(Date.UTC(parts.year, Num.sum(Num.decrement(parts.month), months), 1)),
	)
	const daysInTargetMonth = DateTime.toDateUtc(
		DateTime.makeUnsafe(Date.UTC(target.getUTCFullYear(), Num.increment(target.getUTCMonth()), 0)),
	).getUTCDate()
	return zonedPartsToEpochMs(
		{
			...parts,
			year: target.getUTCFullYear(),
			month: Num.increment(target.getUTCMonth()),
			day: Num.ReducerMin.combine(parts.day, daysInTargetMonth),
		},
		timeZone,
	)
}

/**
 * Midnight `daysBack` calendar days before the day containing `epochMs`.
 * Counted on the calendar, not in 24-hour steps: subtracting hours across a
 * DST change lands a minute into the wrong day when `epochMs` is just past
 * midnight.
 */
function startOfDayDaysBack(epochMs: number, daysBack: number, timeZone: string | undefined): number {
	if (timeZone !== undefined) {
		const parts = zonedDateParts(epochMs, timeZone)
		return zonedPartsToEpochMs(
			{ ...parts, day: Num.subtract(parts.day, daysBack), hour: 0, minute: 0, second: 0 },
			timeZone,
		)
	}
	const now = DateTime.toDateUtc(DateTime.makeUnsafe(epochMs))
	return localCalendarDate(
		now.getFullYear(),
		now.getMonth(),
		Num.subtract(now.getDate(), daysBack),
	).getTime()
}

/**
 * Duration in seconds for a relative shorthand, or `null` when the string isn't
 * valid shorthand.
 *
 * Approximate by construction — a month is counted as 30 days and `"today"` as
 * its 24-hour worst case — because this exists to compare a shorthand against a
 * fixed ceiling, where a deterministic answer matters more than a calendar-exact
 * one. Use `resolveRelativeRange` to build actual query bounds.
 */
export function relativeRangeSeconds(shorthand: string): number | null {
	const trimmed = Str.toLowerCase(Str.trim(shorthand))
	if (trimmed === "today") return 86_400

	const [, amountText, unit] = RELATIVE_RANGE_PATTERN.exec(trimmed) ?? []
	if (amountText === undefined || unit === undefined) return null

	const amount = Number.parseInt(amountText, 10)
	if (!Number.isFinite(amount) || amount <= 0) return null

	const unitMs = unit === "mo" ? Num.multiply(30, 86_400_000) : MS[unit]
	if (unitMs === undefined) return null

	return Num.divideUnsafe(Num.multiply(amount, unitMs), 1000)
}

/**
 * Resolve a relative shorthand to an absolute epoch-ms window ending at `nowMs`.
 * Returns `null` for anything the grammar doesn't accept, so callers can fall
 * back or report an error rather than silently querying a default window.
 */
export function resolveRelativeRange(
	shorthand: string,
	nowMs: number = DateTime.nowUnsafe().epochMilliseconds,
	timeZone?: string,
): { startMs: number; endMs: number } | null {
	const trimmed = Str.toLowerCase(Str.trim(shorthand))

	// "Today" and "1d" share the one-day ceiling, including on 25-hour days.
	const [, amountText, unit] = RELATIVE_RANGE_PATTERN.exec(trimmed === "today" ? "1d" : trimmed) ?? []
	if (amountText === undefined || unit === undefined) return null

	const amount = Number.parseInt(amountText, 10)
	if (!Number.isFinite(amount) || amount <= 0) return null

	if (unit === "mo") {
		return { startMs: addCalendarMonths(nowMs, -amount, timeZone), endMs: nowMs }
	}

	// Day-or-wider windows are counted in whole calendar days, inclusive
	// of today: "7d" is the last seven days *on the calendar* — midnight six
	// days ago through now — not a rolling 168-hour window that starts mid-
	// afternoon. When clocks go back, midnight can be more than N × 24 hours
	// away. Trim only that excess so the absolute range still fits the limit
	// the shorthand passed (in particular, seven days for list queries).
	if (unit === "d" || unit === "w") {
		const days = unit === "w" ? Num.multiply(amount, 7) : amount
		const midnight = startOfDayDaysBack(nowMs, Num.decrement(days), timeZone)
		const earliest = Num.subtract(nowMs, Num.multiply(days, 86_400_000))
		return { startMs: Num.ReducerMax.combine(midnight, earliest), endMs: nowMs }
	}

	const unitMs = MS[unit]
	if (unitMs === undefined) return null
	return { startMs: Num.subtract(nowMs, Num.multiply(amount, unitMs)), endMs: nowMs }
}

// The dashboard wire format has whole-second precision. If both instants fall
// in the same second, cover that second without turning invalid bounds valid.
function warehouseWindow(startMs: number, endMs: number) {
	const startTime = formatWarehouseDateTime(startMs)
	const endTime = formatWarehouseDateTime(endMs)
	return {
		startTime,
		endTime:
			endMs > startMs && startTime === endTime
				? formatWarehouseDateTime(Num.sum(endMs, 1000))
				: endTime,
	}
}

/**
 * `resolveRelativeRange` rendered straight into warehouse DateTime strings —
 * the shape every query path actually wants.
 */
export function resolveRelativeRangeToWarehouse(
	shorthand: string,
	nowMs: number = DateTime.nowUnsafe().epochMilliseconds,
	timeZone?: string,
): { startTime: string; endTime: string } | null {
	const resolved = resolveRelativeRange(shorthand, nowMs, timeZone)
	return resolved === null ? null : warehouseWindow(resolved.startMs, resolved.endMs)
}

// A relative preset ("12h") has no absolute endpoint in the URL, so every fresh
// mount re-resolves it against `Date.now()` and produces a slightly different
// range. Cache keys are built from that range, so the key rolls over as fast as
// the clock moves — and a client-side idle TTL of 30s never gets to fire,
// because the key it was keeping alive no longer exists. Navigating away and
// back re-fetches from cold.
//
// The fix is to floor the endpoint to a grid coarse enough that the key holds
// still between navigations, and fine enough that the data is still current.
// A flat grid can't do both: 15s is right for "last 1 hour" and pointless for
// "last 7 days". So the grid scales with the window.
//
// Drift is worst just above a rung boundary, where the wider grid has kicked in
// but the window has not yet grown to match; the peak is 1h+ε on the 1m rung,
// at 1.7% of the window. In absolute terms it is never more than a minute on a
// window of 6h or less, 5 minutes on a day, 15 on a week, 30 beyond that.
// Explicit refresh and auto-refresh re-resolve against the real clock, so this
// bounds staleness while idle, not staleness overall.
//
// This is a *cache-key* concern, not a display one. Callers that materialize a
// preset into an absolute range the user will see (the time-range picker
// writing to the URL) should record the true instant and skip this.

const CACHE_SNAP_LADDER: Arr.NonEmptyReadonlyArray<readonly [maxRangeMs: number, snapSeconds: number]> = [
	[Num.multiply(Num.multiply(60, 60), 1000), 15], // <= 1h  → 15s
	[Num.multiply(Num.multiply(Num.multiply(6, 60), 60), 1000), 60], // <= 6h  → 1m
	[Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000), 300], // <= 24h → 5m
	[Num.multiply(Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60), 1000), 900], // <= 7d  → 15m
] as const

const CACHE_SNAP_FALLBACK_SECONDS = 1800 // > 7d → 30m

/**
 * Cache-key snap grid (seconds) for a window of the given width. Wider windows
 * tolerate a coarser grid because the same absolute drift is a smaller share of
 * the range. Non-finite or non-positive widths fall back to the finest rung.
 */
export function cacheSnapSecondsForRange(rangeMs: number): number {
	if (!Number.isFinite(rangeMs) || rangeMs <= 0) return Arr.headNonEmpty(CACHE_SNAP_LADDER)[1]
	for (const [maxRangeMs, snapSeconds] of CACHE_SNAP_LADDER) {
		if (rangeMs <= maxRangeMs) return snapSeconds
	}
	return CACHE_SNAP_FALLBACK_SECONDS
}

/**
 * Floor a resolved range's endpoint to the grid from `cacheSnapSecondsForRange`,
 * holding the window width exactly constant.
 *
 * Width is preserved by deriving the start from the snapped end rather than
 * flooring both independently — independent floors make the width oscillate by
 * one grid step as `now` crosses a boundary, which changes the bucket count and
 * defeats the point of snapping.
 *
 * Unparseable input is returned untouched, so a malformed timestamp degrades to
 * the previous (unsnapped) behaviour instead of throwing on the cache-key path.
 */
export function snapRangeForCache(
	range: { readonly startTime: string; readonly endTime: string },
	options?: {
		/**
		 * Keep the start where it is and floor only the end. For a calendar-aligned
		 * window ("today", "7d") the start IS the day boundary; sliding it back with
		 * the end pulled a few minutes of the previous day into the query.
		 */
		readonly anchoredStart?: boolean
	},
): {
	startTime: string
	endTime: string
} {
	const startMs = parseWarehouseDateTime(range.startTime)
	const endMs = parseWarehouseDateTime(range.endTime)
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return range

	const gridMs = Num.multiply(cacheSnapSecondsForRange(Num.subtract(endMs, startMs)), 1000)
	const snappedEndMs = Num.multiply(Math.floor(Num.divideUnsafe(endMs, gridMs)), gridMs)

	// In the first grid interval after midnight the floor can erase the whole day.
	if (options?.anchoredStart && snappedEndMs <= startMs) return range
	const snappedStartMs = options?.anchoredStart
		? startMs
		: Num.subtract(snappedEndMs, Num.subtract(endMs, startMs))
	return {
		startTime: formatQueryBound(snappedStartMs),
		endTime: formatWarehouseDateTime(snappedEndMs),
	}
}

/**
 * Whether a shorthand's window starts at a day boundary. Month presets do not
 * qualify: `addCalendarMonths` keeps the time of day, so their start moves with
 * the clock and must be snapped with the end like any rolling window.
 */
export function isCalendarAlignedShorthand(shorthand: string): boolean {
	const trimmed = Str.toLowerCase(Str.trim(shorthand))
	return trimmed === "today" || /^\d+[dw]$/.test(trimmed)
}

/**
 * Whether a shorthand's window depends on the time zone it resolves in: day,
 * week and month presets count on the zone's wall clock. Only `m`/`h` are pure durations.
 */
export function isZoneDependentShorthand(shorthand: string): boolean {
	const trimmed = Str.toLowerCase(Str.trim(shorthand))
	return trimmed === "today" || /^\d+(?:d|w|mo)$/.test(trimmed)
}

/**
 * The structural shape of `TimeRange` (`@maple/query-model`). Structural rather
 * than the branded schema type so every host — the stored dashboard document,
 * an MCP tool's decoded input, the share page's decoded document — can hand its
 * own time range in without a cast.
 */
export type TimeRangeInput =
	| { readonly type: "relative"; readonly value: string }
	| { readonly type: "absolute"; readonly startTime: string; readonly endTime: string }

export interface ResolveTimeRangeWindowOptions {
	/**
	 * Floor the endpoint to the cache-key grid (`snapRangeForCache`). Default
	 * `true`; pass `false` on an explicit reload so the window actually advances
	 * to "now".
	 */
	readonly snap?: boolean | undefined
	/** Injectable clock for tests. */
	readonly nowMs?: number
	/** The zone day-aligned presets ("today", "7d") start their day in; the runtime's local zone by default. */
	readonly timeZone?: string | undefined
}

/**
 * A stored dashboard / widget `TimeRange` rendered into the warehouse window a
 * query runs over.
 *
 * The one resolver for every host that reads a persisted time range — the
 * signed-in dashboard, the share page, the share API resolving a pinned tile,
 * and the MCP dashboard tools. Each used to carry its own copy of "relative →
 * absolute, then snap", and the copies disagreed about snapping and about how
 * to parse a tz-less absolute bound; a shared board then ran over a different
 * window than the board it was sharing.
 *
 * Absolute bounds go through `parseWarehouseDateTime`, never `Date.parse`: a
 * stored bound may be the tz-less `YYYY-MM-DD HH:MM:SS` shape, which
 * `Date.parse` reads as local time and silently shifts by the runtime's UTC
 * offset. Returns `null` for an unknown relative shorthand or an unparseable
 * absolute bound so the caller decides the fallback.
 */
export function resolveTimeRangeWindow(
	timeRange: TimeRangeInput,
	options?: ResolveTimeRangeWindowOptions,
): { startTime: string; endTime: string } | null {
	if (timeRange.type === "absolute") {
		const startMs = parseWarehouseDateTime(timeRange.startTime)
		const endMs = parseWarehouseDateTime(timeRange.endTime)
		if (Number.isNaN(startMs) || Number.isNaN(endMs)) return null
		return warehouseWindow(startMs, endMs)
	}

	const resolved = resolveRelativeRange(
		timeRange.value,
		options?.nowMs ?? DateTime.nowUnsafe().epochMilliseconds,
		options?.timeZone,
	)
	if (resolved === null) return null
	const range = warehouseWindow(resolved.startMs, resolved.endMs)
	if (options?.snap === false) return range
	// During the extra hour of a clock rollback the capped start moves with
	// now. Slide it with the snapped end so the cache key stays stable.
	const seconds = isCalendarAlignedShorthand(timeRange.value) ? relativeRangeSeconds(timeRange.value) : null
	const anchoredStart =
		seconds !== null && Num.subtract(resolved.endMs, resolved.startMs) < Num.multiply(seconds, 1000)
	return snapRangeForCache(range, { anchoredStart })
}

// Both the web app and the query engine pick an auto bucket size and build
// bucket timelines. Keeping one pure implementation here (no driver / no
// `Date.now()`) prevents the two from drifting and producing different
// granularities for the same window.

/**
 * Bucket-size ladder (seconds) for auto time-series granularity. The sub-5-minute
 * rungs (60s/120s) keep short windows (e.g. "last 1 hour") usefully dense instead
 * of collapsing to a handful of coarse points.
 */
const AUTO_BUCKET_LADDER = [60, 120, 300, 900, 1800, 3600, 14400, 86400] as const

export interface ComputeBucketSecondsOptions {
	/**
	 * Aim for roughly this many points across the window. Default 100 — dense
	 * enough for manual investigation (spikes stay visible instead of averaging
	 * into a 30-point line). Alert evaluation pins `targetPoints: 30` explicitly
	 * so observation windows keep their historical granularity.
	 */
	targetPoints?: number
	/**
	 * Never pick a bucket so coarse the window yields fewer than this many
	 * buckets — steps down the ladder if needed. Default 6. Guards against
	 * near-empty charts on short windows.
	 */
	minBuckets?: number
	/**
	 * Drop every ladder rung below this before picking. Default 60 (the whole
	 * ladder).
	 *
	 * This is what a caller with a coarser floor needs: raw-SQL `$__interval_s`
	 * wants 300, because a sub-5-minute bucket there produces a scan the
	 * granularity was chosen to avoid. Expressed as a ladder filter rather than a
	 * post-hoc `Math.max` on purpose — clamping after the fact would round 120 up
	 * to 300 while leaving the "nearest rung" choice computed against rungs the
	 * caller cannot use.
	 */
	minBucketSeconds?: number
}

/**
 * Pick an auto bucket size (seconds) for the window `[startMs, endMs]`, snapping
 * to the nearest ladder rung that targets ~`targetPoints` points, then clamping
 * so the window keeps at least `minBuckets` buckets. Pure — safe to import from
 * the web/cli bundles via the package root barrel.
 */
export function computeBucketSeconds(
	startMs: number,
	endMs: number,
	options?: ComputeBucketSecondsOptions,
): number {
	const targetPoints = options?.targetPoints ?? 100
	const minBuckets = options?.minBuckets ?? 6
	const minBucketSeconds = options?.minBucketSeconds ?? 0
	const rangeSeconds = Num.ReducerMax.combine(Num.divideUnsafe(Num.subtract(endMs, startMs), 1000), 1)
	const raw = Num.ReducerMax.combine(Math.ceil(Num.divideUnsafe(rangeSeconds, targetPoints)), 1)

	const ladder = Arr.filter(AUTO_BUCKET_LADDER, (candidate) => candidate >= minBucketSeconds)
	const rungs: Arr.NonEmptyReadonlyArray<number> = Arr.isReadonlyArrayNonEmpty(ladder)
		? ladder
		: [Arr.lastNonEmpty(AUTO_BUCKET_LADDER)]

	let bucket: number = Arr.reduce(rungs, Arr.headNonEmpty(rungs), (best, candidate) =>
		Math.abs(Num.subtract(candidate, raw)) < Math.abs(Num.subtract(best, raw)) ? candidate : best,
	)

	// Never coarser than what keeps at least `minBuckets` buckets over the range.
	const maxBucketForMin = Math.floor(Num.divideUnsafe(rangeSeconds, minBuckets))
	if (bucket > maxBucketForMin) {
		const finer = Arr.filter(rungs, (candidate) => candidate <= maxBucketForMin)
		// `rungs[0]` rather than the raw ladder's floor: `minBuckets` must not be
		// allowed to step below the caller's `minBucketSeconds`.
		bucket = Arr.isReadonlyArrayNonEmpty(finer) ? Arr.lastNonEmpty(finer) : Arr.headNonEmpty(rungs)
	}

	return bucket
}

/**
 * The bucket-sizing policies, one per surface that asks for an auto granularity.
 *
 * These numbers are NOT interchangeable and must not be collapsed into one
 * default — that is the whole reason they are named here rather than passed as
 * literals at each call site:
 *
 *   - `chart` targets 100 points because a dashboard or explore chart is read by
 *     a human looking for spikes, and 30 points averages them away.
 *   - `alert` targets 30 because bucket width changes per-bucket values, and
 *     therefore changes `minimumSampleCount` behaviour, for every auto-sized
 *     rule. Making rules denser would silently re-tune every one of them.
 *   - `rawSql` backs `$__interval_s` and carries a 300s floor: a sub-5-minute
 *     bucket there produces exactly the scan the granularity was chosen to
 *     avoid.
 *
 * `fallbackSeconds` is what a caller gets for an unparseable or inverted range —
 * see {@link computeBucketSecondsForRange}.
 */
export const BUCKET_POLICIES = {
	chart: { targetPoints: 100, fallbackSeconds: 300 },
	alert: { targetPoints: 30, fallbackSeconds: 300 },
	rawSql: { targetPoints: 30, minBucketSeconds: 300, fallbackSeconds: 300 },
} as const satisfies Record<string, ComputeBucketSecondsOptions & { fallbackSeconds: number }>

export type BucketPolicyName = keyof typeof BUCKET_POLICIES

/**
 * {@link computeBucketSeconds} for callers holding warehouse DateTime *strings*
 * rather than epoch milliseconds, which is most of them.
 *
 * Exists because the string parse plus the "unparseable range falls back to a
 * fixed width" rule were open-coded twice — once in the web app's
 * `timeseries-utils`, once as `computeAutoBucketSeconds` in the raw-SQL route —
 * with the same two behaviours and no shared home. `targetPoints` overrides the
 * policy's own target for the few callers that want a denser histogram.
 */
export function computeBucketSecondsForRange(
	startTime: string | undefined,
	endTime: string | undefined,
	policyName: BucketPolicyName = "chart",
	targetPoints?: number,
): number {
	const policy = BUCKET_POLICIES[policyName]
	if (!startTime || !endTime) return policy.fallbackSeconds

	const startMs = parseWarehouseDateTime(startTime)
	const endMs = parseWarehouseDateTime(endTime)
	if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
		return policy.fallbackSeconds
	}

	return computeBucketSeconds(startMs, endMs, {
		...policy,
		...(!(targetPoints === undefined) ? { targetPoints } : undefined),
	})
}

/**
 * Rounding thresholds for the width-based bucket model — one rung per row,
 * `[upperBoundExclusiveSeconds, bucketSeconds]`. A raw `range / maxDataPoints`
 * below the bound rounds to that rung. Grafana's `roundInterval` ladder from
 * 1m upward; the sub-minute rungs are deliberately absent because the
 * warehouse rollup tiers are minute- and hour-grain, and a 30s bucket would
 * push every widget onto raw-span scans.
 */
const WIDTH_INTERVAL_LADDER: Arr.NonEmptyReadonlyArray<
	readonly [upperBoundSeconds: number, bucketSeconds: number]
> = [
	[90, 60],
	[210, 120],
	[450, 300],
	[750, 600],
	[1050, 900],
	[1500, 1200],
	[2700, 1800],
	[5400, 3600],
	[9000, 7200],
	[16200, 10800],
	[32400, 21600],
	[86400, 43200],
	[604800, 86400],
]
const WIDTH_INTERVAL_MAX_SECONDS = 604800

/**
 * Round a raw per-point width up or down to the nearest "nice" bucket the way
 * Grafana's `roundInterval` does. Pure; exported for the tests and the
 * "Auto (2m)" placeholder in the widget editor.
 */
export function roundIntervalSeconds(rawSeconds: number): number {
	for (const [upperBound, bucketSeconds] of WIDTH_INTERVAL_LADDER) {
		if (rawSeconds < upperBound) return bucketSeconds
	}
	return WIDTH_INTERVAL_MAX_SECONDS
}

/**
 * Hard ceiling on points from the width model. Below `MAX_TIMESERIES_POINTS`
 * (1500) so the server's point-budget guard can never reject a bucket this
 * function chose, and because a series denser than one point per pixel is not
 * visible anyway.
 */
export const MAX_AUTO_DATA_POINTS = 1000
const MIN_AUTO_DATA_POINTS = 30

export interface ComputeBucketSecondsForWidthOptions {
	/**
	 * How many points the caller can display — for a chart, its rendered pixel
	 * width (a narrow tile gets coarser buckets, a wide editor preview finer
	 * ones). Clamped to `[30, MAX_AUTO_DATA_POINTS]`.
	 */
	maxDataPoints: number
	/** Same meaning as {@link ComputeBucketSecondsOptions.minBuckets}. Default 6. */
	minBuckets?: number
}

/**
 * Width-based auto bucket: `roundIntervalSeconds(range / maxDataPoints)`, then
 * stepped coarser while the window would still exceed `MAX_AUTO_DATA_POINTS`
 * points and finer while it would yield fewer than `minBuckets`.
 *
 * This is the Grafana model (`$__interval` = range / panel width) and it is used
 * ONLY by dashboard widgets, which know their tile width. Every other caller
 * keeps the fixed-target {@link computeBucketSeconds}: moving them would change
 * granularity and cache keys across the app for no visible gain.
 */
export function computeBucketSecondsForWidth(
	startMs: number,
	endMs: number,
	options: ComputeBucketSecondsForWidthOptions,
): number {
	const minBuckets = options.minBuckets ?? 6
	const maxDataPoints = Num.ReducerMin.combine(
		MAX_AUTO_DATA_POINTS,
		Num.ReducerMax.combine(MIN_AUTO_DATA_POINTS, Math.floor(options.maxDataPoints)),
	)
	const rangeSeconds = Num.ReducerMax.combine(Num.divideUnsafe(Num.subtract(endMs, startMs), 1000), 1)

	let bucket = roundIntervalSeconds(Num.divideUnsafe(rangeSeconds, maxDataPoints))

	// Never coarser than what keeps at least `minBuckets` buckets over the range.
	const maxBucketForMin = Math.floor(Num.divideUnsafe(rangeSeconds, minBuckets))
	if (bucket > maxBucketForMin) {
		const finer = Arr.filter(WIDTH_INTERVAL_LADDER, ([, seconds]) => seconds <= maxBucketForMin)
		bucket = Arr.isReadonlyArrayNonEmpty(finer)
			? Arr.lastNonEmpty(finer)[1]
			: Arr.headNonEmpty(WIDTH_INTERVAL_LADDER)[1]
	}

	// The engine includes the partial first bucket and the last endpoint.
	// Reserve both even when a previous period has a different start offset,
	// so equal-width windows always choose the same interval.
	const exceedsBudget = (seconds: number) =>
		Math.ceil(Num.divideUnsafe(rangeSeconds, seconds)) >= MAX_AUTO_DATA_POINTS
	while (exceedsBudget(bucket) && bucket < WIDTH_INTERVAL_MAX_SECONDS) {
		const next = Arr.findFirst(WIDTH_INTERVAL_LADDER, ([, seconds]) => seconds > bucket)
		bucket = Option.isNone(next) ? WIDTH_INTERVAL_MAX_SECONDS : next.value[1]
	}
	return bucket
}

/**
 * {@link computeBucketSecondsForWidth} for warehouse DateTime strings; an
 * unparseable or inverted range falls back to the chart policy's width.
 */
export function computeBucketSecondsForWidthRange(
	startTime: string | undefined,
	endTime: string | undefined,
	options: ComputeBucketSecondsForWidthOptions,
): number {
	if (!startTime || !endTime) return BUCKET_POLICIES.chart.fallbackSeconds
	const startMs = parseWarehouseDateTime(startTime)
	const endMs = parseWarehouseDateTime(endTime)
	if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
		return BUCKET_POLICIES.chart.fallbackSeconds
	}
	return computeBucketSecondsForWidth(startMs, endMs, options)
}

/**
 * Compact label for a bucket width — "30s", "2m", "1h", "1d", "1w" — the same
 * shorthand `parseBucketSeconds` accepts, so what the editor shows as the auto
 * value can be typed back verbatim to pin it.
 */
export function formatBucketSecondsShort(seconds: number): string {
	if (Num.remainder(seconds, 604800) === 0) return `${Num.divideUnsafe(seconds, 604800)}w`
	if (Num.remainder(seconds, 86400) === 0) return `${Num.divideUnsafe(seconds, 86400)}d`
	if (Num.remainder(seconds, 3600) === 0) return `${Num.divideUnsafe(seconds, 3600)}h`
	if (Num.remainder(seconds, 60) === 0) return `${Num.divideUnsafe(seconds, 60)}m`
	return `${seconds}s`
}

/**
 * Bucket width for an alert rule's evaluation window.
 *
 * A rule compares one value per window against a threshold, so the bucket IS the
 * window — not a fraction of it. Floored at 60s because sub-minute alert windows
 * are not offered and a zero-width bucket is not a bucket.
 *
 * Named rather than inlined because it was previously spelled out at two sites
 * (`compileRulePlan`, which bakes it into the stored spec, and
 * `prepareAlertEvaluation`'s raw-SQL branch), and a rule whose stored spec
 * disagreed with its evaluation-time bucket would silently evaluate a different
 * window than the one it was saved with.
 */
export const alertWindowBucketSeconds = (windowMinutes: number): number =>
	Num.ReducerMax.combine(Num.multiply(windowMinutes, 60), 60)

/** The scheduler tick period. Alert windows are snapped to it — see below. */
export const ALERT_TICK_SECONDS = 60

/**
 * Snap an alert evaluation window's end to the tick boundary.
 *
 * Two reasons, one of which is a correctness improvement rather than a cache
 * trick:
 *
 *  1. FRESHNESS — a window ending at `now` always includes the current,
 *     still-filling minute, so the final bucket reads low for reasons that have
 *     nothing to do with the signal. The error tick already excludes it
 *     (`ErrorsService`'s cutoff floors to the minute and subtracts one more).
 *  2. SHARING — every rule in a tick computed its own `now`, so rules over the
 *     identical query still produced distinct windows and distinct cache keys.
 *     Snapping makes a tick's rules agree, which is what lets the in-tick
 *     bucket memo (`withAlertEvaluationScope`) serve, say, warn-at-100 and
 *     page-at-500 on one signal from one read.
 *
 * Costs up to one tick of extra lag, which is bounded by the tick period the
 * scheduler already imposes.
 */
export const snapAlertWindowEndMs = (epochMs: number): number => floorToBucketMs(epochMs, ALERT_TICK_SECONDS)

/** Longest gap between a rule's checks, so a long-window rule still fires within minutes. */
export const ALERT_MAX_EVALUATION_INTERVAL_MINUTES = 5

/**
 * Minutes between a rule's checks: a fifth of its window, 1 to 5. Every check
 * reads the whole window, so consecutive windows overlap and no data goes unchecked.
 */
export const alertEvaluationIntervalMinutes = (windowMinutes: number): number =>
	Num.ReducerMin.combine(
		ALERT_MAX_EVALUATION_INTERVAL_MINUTES,
		Num.ReducerMax.combine(1, Math.floor(Num.divideUnsafe(windowMinutes, 5))),
	)

/**
 * A rule's check interval: the one its author picked, else a fifth of its window,
 * stretched to the scheduler's slowdown when its queries kept hitting their limit.
 */
export const alertRuleIntervalMinutes = (rule: {
	readonly windowMinutes: number
	readonly evaluationIntervalMinutes: number | null
	readonly slowedIntervalMinutes?: number | null
}): number =>
	Num.ReducerMax.combine(
		rule.evaluationIntervalMinutes ?? alertEvaluationIntervalMinutes(rule.windowMinutes),
		rule.slowedIntervalMinutes ?? 0,
	)

/** What one check of a raw SQL rule may spend in the warehouse. */
export interface AlertQueryLimits {
	readonly timeSeconds: number
	readonly memoryBytes: number
}

/**
 * Rules checked less often may run longer queries: a check's cost is spread over its interval.
 * The top limit stays under the query engine's 30s ceiling, so the warehouse's own typed
 * timeout fires first and the scheduler can tell a slow query from a stuck one.
 */
export const alertQueryLimits = (intervalMinutes: number): AlertQueryLimits =>
	intervalMinutes >= 15
		? { timeSeconds: 25, memoryBytes: 1_000_000_000 }
		: intervalMinutes >= 10
			? { timeSeconds: 25, memoryBytes: 512_000_000 }
			: intervalMinutes >= 5
				? { timeSeconds: 15, memoryBytes: 512_000_000 }
				: { timeSeconds: 5, memoryBytes: 256_000_000 }

// The intervals a rule can pick (`ALERT_EVALUATION_INTERVALS` in `@maple/domain/http`, kept out of this module).
const ALERT_PICKABLE_INTERVALS = [1, 5, 10, 15, 30, 60] as const

/** Check intervals a query taking `elapsedMs` fits, keeping a fifth of each limit spare. */
export const alertIntervalsFitting = (
	elapsedMs: number,
): ReadonlyArray<(typeof ALERT_PICKABLE_INTERVALS)[number]> =>
	Arr.filter(
		ALERT_PICKABLE_INTERVALS,
		(interval) =>
			elapsedMs <= Num.multiply(Num.multiply(alertQueryLimits(interval).timeSeconds, 1000), 0.8),
	)

/**
 * The next interval up that raises the limit the query ran out of, at most `windowMinutes`
 * so slowing down never leaves data between checks unread. Null when none is left.
 */
export const nextSlowerAlertInterval = (
	intervalMinutes: number,
	windowMinutes: number,
	exceeded: "time" | "memory",
): number | null => {
	const current = alertQueryLimits(intervalMinutes)
	return Option.getOrNull(
		Arr.findFirst(ALERT_PICKABLE_INTERVALS, (candidate) => {
			const limits = alertQueryLimits(candidate)
			return (
				candidate > intervalMinutes &&
				candidate <= windowMinutes &&
				(exceeded === "time"
					? limits.timeSeconds > current.timeSeconds
					: limits.memoryBytes > current.memoryBytes)
			)
		}),
	)
}

// FNV-1a spreads independent checks across the minutes of their interval.
const alertRulePhase = (key: string, intervalMinutes: number): number => {
	let hash = 0x811c9dc5
	for (let i = 0; i < key.length; i = Num.increment(i)) {
		hash = Math.imul(hash ^ Option.getOrElse(Str.charCodeAt(key, i), () => 0), 0x01000193)
	}
	return Num.remainder(hash >>> 0, intervalMinutes)
}

export interface AlertRuleDueInput {
	readonly ruleId: string
	/** Rules reading the same signal can share a phase. Claims still belong to each rule. */
	readonly phaseKey?: string | undefined
	/** `alertRuleIntervalMinutes` for the rule. */
	readonly intervalMinutes: number
	/** The rule's last edit, epoch ms. */
	readonly updatedAt: number
	/** When a tick last claimed the rule, epoch ms; 0 or undefined when never or released. */
	readonly lastClaimedAt: number | undefined
	/** The tick's snapped window end (`snapAlertWindowEndMs`). */
	readonly windowEndMs: number
}

/**
 * Whether a tick evaluates the rule: on its phase minute, or straight away when it
 * was never claimed, was edited since, or missed its last slot.
 */
export const isAlertRuleDue = (input: AlertRuleDueInput): boolean => {
	const tickMs = Num.multiply(ALERT_TICK_SECONDS, 1000)
	const { intervalMinutes } = input
	const lastClaimedAt = input.lastClaimedAt ?? 0
	if (lastClaimedAt <= 0 || input.updatedAt > lastClaimedAt) return true
	// A claim is dated inside its window's minute, so compare on the minute.
	const elapsed = Num.subtract(input.windowEndMs, floorToBucketMs(lastClaimedAt, ALERT_TICK_SECONDS))
	// Already claimed for this window: a repeated or delayed tick must not count it twice.
	if (elapsed <= 0) return false
	// When moving from a rule's own phase to a shared phase, the next slot may
	// be too late to cover the full window. Check at the old deadline as well.
	if (
		elapsed > Num.multiply(intervalMinutes, tickMs) ||
		(input.phaseKey !== undefined && elapsed === Num.multiply(intervalMinutes, tickMs))
	)
		return true
	const tick = Math.floor(Num.divideUnsafe(input.windowEndMs, tickMs))
	return (
		Num.remainder(tick, intervalMinutes) ===
		alertRulePhase(input.phaseKey ?? input.ruleId, intervalMinutes)
	)
}

export const floorToBucketMs = (epochMs: number, bucketSeconds: number): number => {
	const bucketMs = Num.multiply(bucketSeconds, 1000)
	return Num.multiply(Math.floor(Num.divideUnsafe(epochMs, bucketMs)), bucketMs)
}

const ceilToBucketMs = (epochMs: number, bucketSeconds: number): number => {
	const bucketMs = Num.multiply(bucketSeconds, 1000)
	return Num.multiply(Math.ceil(Num.divideUnsafe(epochMs, bucketMs)), bucketMs)
}

/**
 * Build the list of ISO bucket timestamps spanning `[startMs, endMs]` for the
 * given bucket size. The leading bucket is the first one fully on-or-after
 * `startMs` (ceil — drops the partial leading bucket the query returns for
 * `Timestamp >= startTime`); the trailing bucket is the last one starting
 * on-or-before `endMs` (floor — keeps the in-progress trailing bucket).
 *
 * Guarantees at least one bucket for any valid range: when the window is
 * narrower than a single bucket (so `ceil(start) > floor(end)`), anchors a
 * single bucket at the window start instead of returning `[]`.
 */
export function bucketTimeline(startMs: number, endMs: number, bucketSeconds: number): string[] {
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs || bucketSeconds <= 0) {
		return []
	}

	const bucketMs = Num.multiply(bucketSeconds, 1000)
	const firstBucketMs = ceilToBucketMs(startMs, bucketSeconds)
	const lastBucketMs = floorToBucketMs(endMs, bucketSeconds)

	if (firstBucketMs > lastBucketMs) {
		return [DateTime.formatIso(DateTime.makeUnsafe(floorToBucketMs(startMs, bucketSeconds)))]
	}

	const buckets: string[] = []
	for (let cursor = firstBucketMs; cursor <= lastBucketMs; cursor = Num.sum(cursor, bucketMs)) {
		buckets.push(DateTime.formatIso(DateTime.makeUnsafe(cursor)))
	}
	return buckets
}
