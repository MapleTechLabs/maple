/** A query time for people: "5s", "7.8s", "15s", and "under 0.1s" rather than "0.0s". */
import * as Num from "effect/Number"
export const formatQuerySeconds = (ms: number): string => {
	if (ms < 50) return "under 0.1s"
	const seconds = Num.divideUnsafe(ms, 1000)
	return `${Number.isInteger(seconds) || seconds >= 10 ? Num.round(seconds, 0) : seconds.toFixed(1)}s`
}
