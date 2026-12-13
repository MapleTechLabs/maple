import {
	Number as Num,
	DateTime,
	Array as Arr,
	Clock,
	Effect,
	Function,
	Order as EffectOrder,
	Schema,
} from "effect"

/**
 * A day on the calendar with no time or zone (`month` 1-12), and the arithmetic the date pickers
 * use. Same values and results as the Foldkit `calendar` module it replaced. Import as
 * `import * as CalendarDate from "@maple/views/data/calendar-date"`.
 */
export const isLeapYear = (year: number): boolean =>
	Num.remainder(year, 4) === 0 && (Num.remainder(year, 100) !== 0 || Num.remainder(year, 400) === 0)

export const daysInMonth = (year: number, month: number): number => {
	if (month === 2) return isLeapYear(year) ? 29 : 28
	if (month === 4 || month === 6 || month === 9 || month === 11) return 30
	return 31
}

export const CalendarDate = Schema.Struct({
	year: Schema.Int,
	month: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
	day: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31 })),
}).check(
	Schema.makeFilter(
		({ year, month, day }) => (day <= daysInMonth(year, month) ? undefined : "invalid calendar date"),
		{
			identifier: "CalendarDate",
			description: "a valid calendar date (year, month 1-12, day within month length)",
		},
	),
)
export type CalendarDate = typeof CalendarDate.Type

/** A checked date; throws on an impossible one (2026-02-30). */
export const make = (year: number, month: number, day: number): CalendarDate =>
	Schema.decodeSync(CalendarDate)({ year, month, day })

/** Built from parts that are valid by construction. */
const unchecked = (year: number, month: number, day: number): CalendarDate => ({ year, month, day })

export const fromDateLocal = (date: Date): CalendarDate =>
	unchecked(date.getFullYear(), Num.increment(date.getMonth()), date.getDate())

export const fromDateInZone = (date: Date, timeZone: string): CalendarDate => {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(date)
	const part = (type: Intl.DateTimeFormatPartTypes): number => {
		const found = Arr.findFirst(parts, (candidate) => candidate.type === type)
		return found._tag === "Some" ? Number(found.value.value) : 0
	}
	return unchecked(part("year"), part("month"), part("day"))
}

export const today = {
	local: Effect.map(Clock.currentTimeMillis, (millis) =>
		fromDateLocal(DateTime.toDateUtc(DateTime.makeUnsafe(millis))),
	),
	inZone: (timeZone: string) =>
		Effect.map(Clock.currentTimeMillis, (millis) =>
			fromDateInZone(DateTime.toDateUtc(DateTime.makeUnsafe(millis)), timeZone),
		),
}

// Comparison

export const Order: EffectOrder.Order<CalendarDate> = EffectOrder.Struct({
	year: EffectOrder.Number,
	month: EffectOrder.Number,
	day: EffectOrder.Number,
})

type Compare = {
	(that: CalendarDate): (self: CalendarDate) => boolean
	(self: CalendarDate, that: CalendarDate): boolean
}

export const isEqual: Compare = Function.dual(
	2,
	(self: CalendarDate, that: CalendarDate): boolean =>
		self.year === that.year && self.month === that.month && self.day === that.day,
)
export const isBefore: Compare = Function.dual(
	2,
	(self: CalendarDate, that: CalendarDate) => Order(self, that) < 0,
)
export const isAfter: Compare = Function.dual(
	2,
	(self: CalendarDate, that: CalendarDate) => Order(self, that) > 0,
)
export const isBeforeOrEqual: Compare = Function.dual(
	2,
	(self: CalendarDate, that: CalendarDate) => Order(self, that) <= 0,
)
export const isAfterOrEqual: Compare = Function.dual(
	2,
	(self: CalendarDate, that: CalendarDate) => Order(self, that) >= 0,
)

// Arithmetic. Day counts go through Rata Die (days since 1970-01-01), Howard Hinnant's
// algorithm: http://howardhinnant.github.io/date_algorithms.html

const YEARS_PER_ERA = 400
const DAYS_PER_ERA = 146097
const DAYS_PER_YEAR = 365
const EPOCH_DAY_OFFSET = 719468

const toRataDie = ({ year, month, day }: CalendarDate): number => {
	const adjustedYear = month <= 2 ? Num.decrement(year) : year
	const era = Math.floor(Num.divideUnsafe(adjustedYear, YEARS_PER_ERA))
	const yearOfEra = Num.subtract(adjustedYear, Num.multiply(era, YEARS_PER_ERA))
	const dayOfYear = Num.decrement(
		Num.sum(
			Math.floor(
				Num.divideUnsafe(
					Num.sum(Num.multiply(153, month > 2 ? Num.subtract(month, 3) : Num.sum(month, 9)), 2),
					5,
				),
			),
			day,
		),
	)
	const dayOfEra = Num.sum(
		Num.subtract(
			Num.sum(Num.multiply(yearOfEra, DAYS_PER_YEAR), Math.floor(Num.divideUnsafe(yearOfEra, 4))),
			Math.floor(Num.divideUnsafe(yearOfEra, 100)),
		),
		dayOfYear,
	)
	return Num.subtract(Num.sum(Num.multiply(era, DAYS_PER_ERA), dayOfEra), EPOCH_DAY_OFFSET)
}

const fromRataDie = (rataDie: number): CalendarDate => {
	const shifted = Num.sum(rataDie, EPOCH_DAY_OFFSET)
	const era = Math.floor(Num.divideUnsafe(shifted, DAYS_PER_ERA))
	const dayOfEra = Num.subtract(shifted, Num.multiply(era, DAYS_PER_ERA))
	const yearOfEra = Math.floor(
		Num.divideUnsafe(
			Num.subtract(
				Num.sum(
					Num.subtract(dayOfEra, Math.floor(Num.divideUnsafe(dayOfEra, 1460))),
					Math.floor(Num.divideUnsafe(dayOfEra, 36524)),
				),
				Math.floor(Num.divideUnsafe(dayOfEra, 146096)),
			),
			DAYS_PER_YEAR,
		),
	)
	const year = Num.sum(yearOfEra, Num.multiply(era, YEARS_PER_ERA))
	const dayOfYear = Num.subtract(
		dayOfEra,
		Num.subtract(
			Num.sum(Num.multiply(DAYS_PER_YEAR, yearOfEra), Math.floor(Num.divideUnsafe(yearOfEra, 4))),
			Math.floor(Num.divideUnsafe(yearOfEra, 100)),
		),
	)
	const monthAdjusted = Math.floor(Num.divideUnsafe(Num.sum(Num.multiply(5, dayOfYear), 2), 153))
	const month = monthAdjusted < 10 ? Num.sum(monthAdjusted, 3) : Num.subtract(monthAdjusted, 9)
	const day = Num.increment(
		Num.subtract(
			dayOfYear,
			Math.floor(Num.divideUnsafe(Num.sum(Num.multiply(153, monthAdjusted), 2), 5)),
		),
	)
	return unchecked(month <= 2 ? Num.increment(year) : year, month, day)
}

type Shift = {
	(n: number): (self: CalendarDate) => CalendarDate
	(self: CalendarDate, n: number): CalendarDate
}

export const addDays: Shift = Function.dual(2, (self: CalendarDate, n: number) =>
	n === 0 ? self : fromRataDie(Num.sum(toRataDie(self), n)),
)
export const subtractDays: Shift = Function.dual(2, (self: CalendarDate, n: number) => addDays(self, -n))

/** Clamps the day to the target month's length (Jan 31 + 1 month is Feb 28 or 29). */
export const addMonths: Shift = Function.dual(2, (self: CalendarDate, n: number) => {
	const totalMonths = Num.sum(Num.sum(Num.multiply(self.year, 12), Num.decrement(self.month)), n)
	const year = Math.floor(Num.divideUnsafe(totalMonths, 12))
	const month = Num.increment(Num.remainder(Num.sum(Num.remainder(totalMonths, 12), 12), 12))
	return unchecked(year, month, Num.ReducerMin.combine(self.day, daysInMonth(year, month)))
})
export const addYears: Shift = Function.dual(2, (self: CalendarDate, n: number) =>
	addMonths(self, Num.multiply(n, 12)),
)

/** Days from `self` to `end` (negative when `end` is earlier). */
export const daysUntil: {
	(end: CalendarDate): (self: CalendarDate) => number
	(self: CalendarDate, end: CalendarDate): number
} = Function.dual(2, (self: CalendarDate, end: CalendarDate) => Num.subtract(toRataDie(end), toRataDie(self)))

// Weeks and months

export const DayOfWeek = Schema.Literals([
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
])
export type DayOfWeek = typeof DayOfWeek.Type

const daysOfWeek: ReadonlyArray<DayOfWeek> = DayOfWeek.literals

// Sakamoto's method: https://en.wikipedia.org/wiki/Determination_of_the_day_of_the_week#Sakamoto's_methods
const sakamotoOffsets: ReadonlyArray<number> = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4]

const dayOfWeekIndex = (self: CalendarDate): number => {
	const year = self.month < 3 ? Num.decrement(self.year) : self.year
	const offset = sakamotoOffsets[Num.decrement(self.month)] ?? 0
	const sum = Num.sum(
		Num.sum(
			Num.sum(
				Num.subtract(
					Num.sum(year, Math.floor(Num.divideUnsafe(year, 4))),
					Math.floor(Num.divideUnsafe(year, 100)),
				),
				Math.floor(Num.divideUnsafe(year, 400)),
			),
			offset,
		),
		self.day,
	)
	return Num.remainder(Num.sum(Num.remainder(sum, 7), 7), 7)
}

export const dayOfWeek = (self: CalendarDate): DayOfWeek => daysOfWeek[dayOfWeekIndex(self)] ?? "Saturday"

export const firstOfMonth = (self: CalendarDate): CalendarDate => unchecked(self.year, self.month, 1)
export const lastOfMonth = (self: CalendarDate): CalendarDate =>
	unchecked(self.year, self.month, daysInMonth(self.year, self.month))

type WeekBound = {
	(firstDayOfWeek: DayOfWeek): (self: CalendarDate) => CalendarDate
	(self: CalendarDate, firstDayOfWeek: DayOfWeek): CalendarDate
}

export const startOfWeek: WeekBound = Function.dual(2, (self: CalendarDate, firstDayOfWeek: DayOfWeek) =>
	subtractDays(
		self,
		Num.remainder(Num.sum(Num.subtract(dayOfWeekIndex(self), daysOfWeek.indexOf(firstDayOfWeek)), 7), 7),
	),
)
export const endOfWeek: WeekBound = Function.dual(2, (self: CalendarDate, firstDayOfWeek: DayOfWeek) =>
	addDays(startOfWeek(self, firstDayOfWeek), 6),
)
