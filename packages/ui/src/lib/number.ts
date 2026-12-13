import { Number as Num, Array as Arr, Order } from "effect"

/**
 * `value`, or `fallback` when it is 0 or NaN: a divisor, scale or parsed CSS
 * length that must not be zero. Spelled out so a real 0 is never replaced by accident.
 */
export const nonZeroOr = (value: number, fallback: number): number =>
	value === 0 || Number.isNaN(value) ? fallback : value

/** Signed fractional part for animation phases and seeded noise. Keep the binary
 * fraction without converting each frame's coordinates to decimal integers. */
export const fractionalPart = (value: number): number => Num.subtract(value, Math.trunc(value))

/** The middle value, the mean of the middle two, or `null` with none. */
export const medianOf = (values: ReadonlyArray<number>): number | null => {
	if (values.length === 0) return null
	const sorted = Arr.sort(values, Order.Number)
	const mid = Math.floor(Num.divideUnsafe(sorted.length, 2))
	return Num.remainder(sorted.length, 2) === 1
		? (sorted[mid] ?? null)
		: Num.divideUnsafe(Num.sum(sorted[Num.decrement(mid)] ?? 0, sorted[mid] ?? 0), 2)
}
