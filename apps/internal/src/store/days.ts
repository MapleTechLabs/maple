/** UTC day and hour arithmetic on unix seconds and days since the epoch. */
import { Array as Arr, Number as Num } from "effect"
import { WEEKS_SHOWN } from "../model.ts"

export const HOUR_SECONDS = 3600
export const DAY_SECONDS = 86_400
export const DAY_MS = 86_400_000

const floorTo = (value: number, unit: number): number =>
	Num.multiply(Math.floor(Num.divideUnsafe(value, unit)), unit)

/** Start of the hour containing `seconds`. */
export const floorHour = (seconds: number): number => floorTo(seconds, HOUR_SECONDS)

/** Start of the UTC day containing `seconds`. */
export const floorDay = (seconds: number): number => floorTo(seconds, DAY_SECONDS)

/** Days since the epoch of the UTC day containing `seconds`. */
export const dayOf = (seconds: number): number => Math.floor(Num.divideUnsafe(seconds, DAY_SECONDS))

/** Unix ms of the start of a day number. */
export const dayToMs = (day: number): number => Num.multiply(day, DAY_MS)

/**
 * Weeks start on Monday. Day 4 since the epoch (1970-01-05) was a Monday, so a day's week starts
 * `(day - 4) mod 7` days earlier.
 */
export const weekStartOf = (day: number): number => {
	const offset = Num.remainder(Num.sum(Num.remainder(Num.subtract(day, 4), 7), 7), 7)
	return Num.subtract(day, offset)
}

/**
 * The {@link WEEKS_SHOWN} full weeks that end on or before `endDay` (exclusive), oldest first.
 * A week counts as full once all seven of its days are before `endDay`.
 */
export const fullWeekStarts = (endDay: number): ReadonlyArray<number> => {
	const lastStart = Num.subtract(weekStartOf(endDay), 7)
	return Arr.map(
		Arr.makeBy(WEEKS_SHOWN, (i) => Num.subtract(WEEKS_SHOWN, Num.sum(i, 1))),
		(back) => Num.subtract(lastStart, Num.multiply(back, 7)),
	)
}
