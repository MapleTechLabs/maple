/** Share of the limit as a percentage, or null when Railway reported no limit. */
import * as Num from "effect/Number"
export const shareOfLimit = (value: number, limit: number) =>
	limit > 0 ? Num.multiply(Num.divideUnsafe(value, limit), 100) : null
