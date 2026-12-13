import { floor } from "@maple/math"
import { Number as Num, DateTime } from "effect"

// How alert pages write times: ISO stamps, spans in their two largest units, check cadences.

export const msIso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

/** `6m`, `3h 12m`, `2d 4h`: the two largest units of a span. */
export const formatSpan = (ms: number): string => {
	const seconds = Num.ReducerMax.combine(0, floor(Num.divideUnsafe(ms, 1000)))
	if (seconds < 60) return `${seconds}s`
	const minutes = floor(Num.divideUnsafe(seconds, 60))
	if (minutes < 60) return `${minutes}m`
	const hours = floor(Num.divideUnsafe(minutes, 60))
	if (hours < 24)
		return Num.remainder(minutes, 60) === 0 ? `${hours}h` : `${hours}h ${Num.remainder(minutes, 60)}m`
	const days = floor(Num.divideUnsafe(hours, 24))
	return Num.remainder(hours, 24) === 0 ? `${days}d` : `${days}d ${Num.remainder(hours, 24)}h`
}

/** A check cadence after "every": `minute`, or `5 min`. */
export const everyMinutes = (minutes: number): string => (minutes === 1 ? "minute" : `${minutes} min`)
