import { calendarClassNames } from "./calendar.styles"
import { Number as Num, Array as Arr } from "effect"
import * as Calendar from "@maple/views/data/calendar-date"
import { type CalendarDate } from "./calendar.helpers"

// Framework-free state, ids and helpers the Effect UI kit reads.

// The single-date calendar's month grid. It keeps react-day-picker's rdp-* classes and ARIA
// labels; day cells set one `class` attribute (S4).

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
export const MONTH_NAMES = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
]

const ordinal = (day: number): string => {
	if (Num.remainder(day, 100) >= 11 && Num.remainder(day, 100) <= 13) return `${day}th`
	return `${day}${["th", "st", "nd", "rd"][Num.remainder(day, 10)] ?? "th"}`
}

const monthName = (date: CalendarDate): string => MONTH_NAMES[Num.decrement(date.month)] ?? ""

/** date-fns `PPPP` ("Wednesday, October 14th, 2026"), the `labelDayButton` base. */
const longDate = (date: CalendarDate): string => {
	return `${Calendar.dayOfWeek(date)}, ${monthName(date)} ${ordinal(date.day)}, ${date.year}`
}

export const dayLabel = (date: CalendarDate, isToday: boolean, isSelected: boolean): string =>
	`${isToday ? "Today, " : ""}${longDate(date)}${isSelected ? ", selected" : ""}`

export interface DayFlags {
	readonly isOutside: boolean
	readonly isToday: boolean
	readonly isSelected: boolean
	readonly isTabbable: boolean
}

/** react-day-picker joins the day class with each active modifier's class, in modifier order. */
export const dayCellClass = (flags: DayFlags): string =>
	Arr.join(
		[
			calendarClassNames.day,
			...(flags.isOutside ? [calendarClassNames.outside] : []),
			...(flags.isToday ? [calendarClassNames.today] : []),
			...(flags.isSelected ? ["rdp-selected"] : []),
		],
		" ",
	)
