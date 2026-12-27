import {
	parseWarehouseDateTime,
	formatWarehouseDateTime,
	zonedDateParts,
	zonedPartsToEpochMs,
} from "@maple/query-client/datetime"
import { Effect, Option, Record as Rec, Schema, String as Str } from "effect"
import * as Calendar from "@maple/views/data/calendar-date"

// The custom range picker: a two-month range calendar and two time inputs in the selected zone's
// wall clock.

export const CalendarDate = Calendar.CalendarDate

export type CalendarDate = Calendar.CalendarDate

export const Model = Schema.Struct({
	timeZone: Schema.String,
	/** The first of the two months shown (starts on the window's first month, else today's). */
	viewYear: Schema.Number,
	viewMonth: Schema.Number,
	/** The browser's day, which carries the today dot. */
	today: CalendarDate,
	/** Days after this are disabled, today judged in the selected zone. */
	lastDay: CalendarDate,
	maybeFrom: Schema.Option(CalendarDate),
	maybeTo: Schema.Option(CalendarDate),
	/** The day the arrow keys last moved to. */
	maybeFocused: Schema.Option(CalendarDate),
	startInput: Schema.String,
	endInput: Schema.String,
})

export type Model = typeof Model.Type

const pad = (value: number) => Str.padStart(2, "0")(String(value))

/** The window's ends as the zone's calendar day and `HH:mm` (stored times are UTC warehouse strings). */
const wallClock = (value: string, timeZone: string) => {
	const parts = zonedDateParts(parseWarehouseDateTime(value), timeZone)
	return {
		day: Calendar.make(parts.year, parts.month, parts.day),
		clock: `${pad(parts.hour)}:${pad(parts.minute)}`,
	}
}

const validEnd = (value: string | null) =>
	Option.filter(Option.fromNullishOr(value), (raw) => Number.isFinite(parseWarehouseDateTime(raw)))

export interface Seed {
	readonly startTime: string | null
	readonly endTime: string | null
	readonly timeZone: string
	readonly today: CalendarDate
	readonly lastDay: CalendarDate
}

export const init = (seed: Seed): Model => {
	const start = Option.map(validEnd(seed.startTime), (value) => wallClock(value, seed.timeZone))
	const end = Option.map(validEnd(seed.endTime), (value) => wallClock(value, seed.timeZone))
	const shown = Option.match(start, { onNone: () => seed.today, onSome: (part) => part.day })
	return {
		timeZone: seed.timeZone,
		viewYear: shown.year,
		viewMonth: shown.month,
		today: seed.today,
		lastDay: seed.lastDay,
		maybeFrom: Option.map(start, (part) => part.day),
		maybeTo: Option.map(end, (part) => part.day),
		maybeFocused: Option.none(),
		startInput: Option.match(start, { onNone: () => "00:00", onSome: (part) => part.clock }),
		endInput: Option.match(end, { onNone: () => "23:59", onSome: (part) => part.clock }),
	}
}

/** The days the custom tab needs from the clock: the browser's today and the zone's. */
export const readToday = (timeZone: string) =>
	Effect.all({ today: Calendar.today.local, lastDay: Calendar.today.inZone(timeZone) }).pipe(
		Effect.map(({ today, lastDay }) => ({
			today: Calendar.make(today.year, today.month, today.day),
			lastDay: Calendar.make(lastDay.year, lastDay.month, lastDay.day),
		})),
	)

const TIME_INPUT = /^(\d{2}):(\d{2})$/

/** `parseTimeInput`: the `HH:mm` a time input holds, or none. */
const parseTimeInput = (input: string): Option.Option<{ hours: number; minutes: number }> => {
	const match = TIME_INPUT.exec(input)
	if (match === null) return Option.none()
	const hours = Number(match[1])
	const minutes = Number(match[2])
	return hours < 24 && minutes < 60 ? Option.some({ hours, minutes }) : Option.none()
}

export type Range = { maybeFrom: Option.Option<CalendarDate>; maybeTo: Option.Option<CalendarDate> }

/** Adds a day to the range (`addToRange` with `min = 0`, not required). */
export const addToRange = (range: Range, date: CalendarDate): Range => {
	const span = (start: CalendarDate, end: CalendarDate): Range => ({
		maybeFrom: Option.some(start),
		maybeTo: Option.some(end),
	})
	const cleared: Range = { maybeFrom: Option.none(), maybeTo: Option.none() }
	if (Option.isNone(range.maybeFrom)) return Option.isNone(range.maybeTo) ? span(date, date) : cleared
	const start = range.maybeFrom.value
	if (Option.isNone(range.maybeTo))
		return Calendar.isBefore(date, start) ? span(date, start) : span(start, date)
	const end = range.maybeTo.value
	if (Calendar.isEqual(start, date) && Calendar.isEqual(end, date)) return cleared
	if (Calendar.isEqual(start, date)) return span(start, date)
	if (Calendar.isEqual(end, date)) return span(date, date)
	return Calendar.isBefore(date, start) ? span(date, end) : span(start, date)
}

/** Each picked day plus its typed time as an instant (epoch ms), read in the zone. */
const pickedInstants = (model: Model): Option.Option<{ start: number; end: number }> =>
	Option.map(
		Option.all({
			from: model.maybeFrom,
			to: model.maybeTo,
			start: parseTimeInput(model.startInput),
			end: parseTimeInput(model.endInput),
		}),
		({ from, to, start, end }) => {
			const instant = (day: CalendarDate, time: { hours: number; minutes: number }) =>
				zonedPartsToEpochMs(
					{
						year: day.year,
						month: day.month,
						day: day.day,
						hour: time.hours,
						minute: time.minutes,
						second: 0,
					},
					model.timeZone,
				)
			return { start: instant(from, start), end: instant(to, end) }
		},
	)

/** The end is not after the start, so no window can be applied. */
export const isEndBeforeStart = (model: Model): boolean =>
	Option.exists(pickedInstants(model), ({ start, end }) => end <= start)

/** The applied window, once it holds any time. */
export const appliedRange = (model: Model): Option.Option<{ startTime: string; endTime: string }> =>
	pickedInstants(model).pipe(
		Option.filter(({ start, end }) => end > start),
		Option.map(({ start, end }) => ({
			startTime: formatWarehouseDateTime(start),
			endTime: formatWarehouseDateTime(end),
		})),
	)

/** The calendar moved `delta` months. */
export const shownMonth = (model: Model, delta: number): Model => {
	const month = Calendar.addMonths(Calendar.make(model.viewYear, model.viewMonth, 1), delta)
	return { ...model, viewYear: month.year, viewMonth: month.month }
}

const DAY_MOVES: Rec.ReadonlyRecord<string, (day: CalendarDate) => CalendarDate> = {
	ArrowLeft: Calendar.addDays(-1),
	ArrowRight: Calendar.addDays(1),
	ArrowUp: Calendar.addDays(-7),
	ArrowDown: Calendar.addDays(7),
	PageUp: Calendar.addMonths(-1),
	PageDown: Calendar.addMonths(1),
	Home: (day) => Calendar.startOfWeek(day, "Sunday"),
	End: (day) => Calendar.endOfWeek(day, "Sunday"),
}

/** The day a calendar key moves to from `day`, never past the last enabled one. */
export const dayAfterKey = (model: Model, day: CalendarDate, key: string): Option.Option<CalendarDate> =>
	Option.map(Rec.get(DAY_MOVES, key), (move) => {
		const next = move(day)
		return Calendar.isAfter(next, model.lastDay) ? model.lastDay : next
	})

/** Focus on `day`, the months moved only as far as it takes to show it. */
export const focusedDay = (model: Model, day: CalendarDate): Model => {
	const first = Calendar.make(model.viewYear, model.viewMonth, 1)
	const focused = { ...model, maybeFocused: Option.some(day) }
	if (Calendar.isBefore(day, first)) return { ...focused, viewYear: day.year, viewMonth: day.month }
	if (Calendar.isBefore(day, Calendar.addMonths(first, 2))) return focused
	return shownMonth({ ...focused, viewYear: day.year, viewMonth: day.month }, -1)
}
