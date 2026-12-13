import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"
import * as Calendar from "@maple/views/data/calendar-date"

// Framework-free state, ids and helpers the Effect UI kit reads.

// A single-date month calendar as a Submodel: the focused day, the selected day and keyboard moves.
// The view is `calendar-view.ts`; the date math is foldkit/calendar.

export const CalendarDate = Calendar.CalendarDate
export type CalendarDate = Calendar.CalendarDate

export const Model = Schema.Struct({
	viewYear: Schema.Number,
	viewMonth: Schema.Number,
	today: CalendarDate,
	maybeSelected: Schema.Option(CalendarDate),
	/** The day keyboard navigation or a click last moved to; it holds the roving tabindex. */
	maybeFocused: Schema.Option(CalendarDate),
})
export type Model = typeof Model.Type

export const DayKey = Schema.Literals([
	"ArrowLeft",
	"ArrowRight",
	"ArrowUp",
	"ArrowDown",
	"PageUp",
	"PageDown",
	"Home",
	"End",
])
export type DayKey = typeof DayKey.Type

/** The `data-day` value react-day-picker writes on a day cell (`yyyy-MM-dd`). */
export const isoDay = (date: CalendarDate): string =>
	`${date.year}-${Str.padStart(2, "0")(String(date.month))}-${Str.padStart(2, "0")(String(date.day))}`

/** react-day-picker's `getNextFocus` for one key (no disabled days, no min/max). */
export const moveFocus = (date: CalendarDate, key: DayKey, isShift: boolean): CalendarDate => {
	switch (key) {
		case "ArrowLeft":
			return Calendar.addDays(date, -1)
		case "ArrowRight":
			return Calendar.addDays(date, 1)
		case "ArrowUp":
			return Calendar.addDays(date, -7)
		case "ArrowDown":
			return Calendar.addDays(date, 7)
		case "PageUp":
			return isShift ? Calendar.addYears(date, -1) : Calendar.addMonths(date, -1)
		case "PageDown":
			return isShift ? Calendar.addYears(date, 1) : Calendar.addMonths(date, 1)
		case "Home":
			return Calendar.startOfWeek(date, "Sunday")
		case "End":
			return Calendar.endOfWeek(date, "Sunday")
	}
}

export const firstOfView = (model: Model): CalendarDate => Calendar.make(model.viewYear, model.viewMonth, 1)

/** The shown weeks, Sunday first, outside days included (`showOutsideDays`, no `fixedWeeks`). */
export const gridWeeks = (model: Model): ReadonlyArray<ReadonlyArray<CalendarDate>> => {
	const first = firstOfView(model)
	const start = Calendar.startOfWeek(first, "Sunday")
	const end = Calendar.endOfWeek(Calendar.lastOfMonth(first), "Sunday")
	const weekCount = Num.divideUnsafe(Num.increment(Calendar.daysUntil(start, end)), 7)
	return Array.from({ length: weekCount }, (_, week) =>
		Array.from({ length: 7 }, (_, day) => Calendar.addDays(start, Num.sum(Num.multiply(week, 7), day))),
	)
}

export const isInGrid = (model: Model, date: CalendarDate): boolean =>
	Arr.some(gridWeeks(model), (week) => Arr.some(week, (day) => Calendar.isEqual(day, date)))

/** react-day-picker's focus target: the focused day, else the selected one, else today, else the 1st. */
export const tabbableDay = (model: Model): CalendarDate => {
	const inView = (date: CalendarDate) => date.year === model.viewYear && date.month === model.viewMonth
	const inGrid = (date: CalendarDate) => isInGrid(model, date)
	return Option.getOrElse(
		Option.orElse(Option.filter(model.maybeFocused, inGrid), () =>
			Option.filter(model.maybeSelected, inView),
		),
		() => (inView(model.today) ? model.today : firstOfView(model)),
	)
}
