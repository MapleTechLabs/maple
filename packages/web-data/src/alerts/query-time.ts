/** A query time for people: "5 s", "7.8 s", "15 s", and "under 0.1 s" rather than "0.0 s". */
import * as Num from "effect/Number"
export const formatQuerySeconds = (ms: number): string => {
	if (ms < 50) return "under 0.1 s"
	const seconds = Num.divideUnsafe(ms, 1000)
	return `${Number.isInteger(seconds) || seconds >= 10 ? Num.round(seconds, 0) : seconds.toFixed(1)} s`
}
