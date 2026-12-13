import { ceil } from "@maple/math"
import { zonedDateParts, zonedPartsToEpochMs } from "@maple/query-client/datetime"
import { Number as Num, Array as Arr, Option, Result } from "effect"
import { toneBoxClass } from "./tone-box"

// Framework-free state, ids and helpers the Effect UI kit reads.

// `ShiftTimeline`: rows of time bars over a day-ruled axis in one time zone, with a now line (an
// on-call schedule's layers and its final row). Days follow the zone's wall clock, so a DST day is
// 23 or 25 hours wide.

/** A bar's look: a layer's shift, the effective shift, an override over it, or a gap nobody covers. */
export type TimelineBarTone = "neutral" | "primary" | "info" | "gap"

export type TimelineBar<M> = Readonly<{
	key: string
	startMs: number
	endMs: number
	label: string
	/** Drawn when the label cannot fit but two characters can (a person's initials). */
	shortLabel?: string
	/** The tooltip and accessible name: who, and from when to when. */
	title: string
	tone: TimelineBarTone
	onClick?: M
	/** The bar's element id, so a summary elsewhere can scroll to and focus it. */
	id?: string
}>

export type TimelineRow<M> = Readonly<{
	key: string
	label: string
	detail?: string
	bars: ReadonlyArray<TimelineBar<M>>
	/** False keeps the row's read-only bars out of the tab order (a layer under the final row). */
	isTabStop?: boolean
	/** What an empty row says, for a row with no bars in the range. */
	emptyText?: string
}>

/** One wall-clock day of the axis, as a share of the range. */
export type TimelineDay = Readonly<{
	startMs: number
	endMs: number
	weekday: string
	dayOfMonth: number
	/** The day in full ("Tue 10 Nov"): its name wherever the drawn label is shortened or hidden. */
	label: string
	leftPct: number
	widthPct: number
	isWeekend: boolean
}>

const weekdayFormatters = new Map<string, Intl.DateTimeFormat>()
const weekdayOf = (ms: number, timeZone: string): string => {
	const cached = weekdayFormatters.get(timeZone)
	const formatter = cached ?? new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" })
	if (cached === undefined) weekdayFormatters.set(timeZone, formatter)
	return formatter.format(ms)
}

const monthFormatters = new Map<string, Intl.DateTimeFormat>()
const monthOf = (ms: number, timeZone: string): string => {
	const cached = monthFormatters.get(timeZone)
	const formatter = cached ?? new Intl.DateTimeFormat("en-US", { timeZone, month: "short" })
	if (cached === undefined) monthFormatters.set(timeZone, formatter)
	return formatter.format(ms)
}

const WEEKEND = new Set(["Sat", "Sun"])

/** The instant the wall-clock day containing `ms` starts in `timeZone`, `offsetDays` later. */
export const zonedDayStart = (ms: number, timeZone: string, offsetDays = 0): number => {
	const parts = zonedDateParts(ms, timeZone)
	return zonedPartsToEpochMs(
		{ ...parts, day: Num.sum(parts.day, offsetDays), hour: 0, minute: 0, second: 0 },
		timeZone,
	)
}

/** Where `[startMs, endMs)` sits in the range, clipped to it; none when it falls outside. */
export const placeBar = (
	fromMs: number,
	toMs: number,
	startMs: number,
	endMs: number,
): Option.Option<Readonly<{ leftPct: number; widthPct: number }>> => {
	const span = Num.subtract(toMs, fromMs)
	const start = Num.ReducerMax.combine(startMs, fromMs)
	const end = Num.ReducerMin.combine(endMs, toMs)
	return span <= 0 || end <= start
		? Option.none()
		: Option.some({
				leftPct: Num.multiply(Num.divideUnsafe(Num.subtract(start, fromMs), span), 100),
				widthPct: Num.multiply(Num.divideUnsafe(Num.subtract(end, start), span), 100),
			})
}

/** The wall-clock days the range covers in `timeZone`, each clipped to the range. */
export const timelineDays = (fromMs: number, toMs: number, timeZone: string): ReadonlyArray<TimelineDay> => {
	const count = Num.increment(ceil(Num.divideUnsafe(Num.subtract(toMs, fromMs), 82_800_000)))
	return Arr.flatMap(Arr.range(0, count), (offset): ReadonlyArray<TimelineDay> => {
		const startMs = zonedDayStart(fromMs, timeZone, offset)
		const endMs = zonedDayStart(fromMs, timeZone, Num.increment(offset))
		// The day's first instant inside the range names it.
		const atMs = Num.ReducerMax.combine(startMs, fromMs)
		const weekday = weekdayOf(atMs, timeZone)
		const dayOfMonth = zonedDateParts(atMs, timeZone).day
		return Option.match(placeBar(fromMs, toMs, startMs, endMs), {
			onNone: () => [],
			onSome: (place) => [
				{
					startMs,
					endMs,
					weekday,
					isWeekend: WEEKEND.has(weekday),
					dayOfMonth,
					label: `${weekday} ${dayOfMonth} ${monthOf(atMs, timeZone)}`,
					...place,
				},
			],
		})
	})
}

export const BAR_TONE = {
	neutral: "bg-surface-strong border-border text-foreground",
	primary: toneBoxClass("primary"),
	// An override is the one bar that must stand out, even 8px wide on a dark surface: a stronger
	// wash and the tone's own edge.
	info: "bg-severity-info-a3 border-severity-info text-severity-info",
	// A gap reads as missing cover: no fill, a dashed error edge and the error tone's hatch.
	gap: "hatch-error border-dashed border-severity-error text-severity-error",
} as const satisfies Record<TimelineBarTone, string>

/** The narrowest a bar draws, so a short shift stays visible and clickable. */
export const MIN_BAR_PX = 8

export const FOCUS_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

// A container, so the label can leave when the bar is too narrow to hold it.
export const BAR_CLASS = "@container absolute inset-y-1 overflow-hidden rounded-sm border text-left"

/** How far a bar may grow to reach its floor: up to the next bar's start in the lane, or the range's end. */
export const barRoomPct = <M>(
	fromMs: number,
	toMs: number,
	bars: ReadonlyArray<TimelineBar<M>>,
	bar: TimelineBar<M>,
) => {
	const starts = Arr.filterMap(bars, (other) =>
		other.startMs > bar.startMs
			? Option.match(placeBar(fromMs, toMs, other.startMs, other.endMs), {
					onNone: () => Result.failVoid,
					onSome: ({ leftPct }) => Result.succeed(leftPct),
				})
			: Result.failVoid,
	)
	return Arr.reduce(starts, 100, (room, start) => Num.ReducerMin.combine(room, start))
}

// Sized by the timeline's own width, so it stays narrow in a side panel on a wide screen.
export const LABEL_COLUMN = "sticky left-0 z-10 w-32 shrink-0 border-r bg-background px-3 @2xl:w-40"
