// Framework-free state, ids and helpers the Effect UI kit reads.

import * as Num from "effect/Number"
export interface MiniBarsOptions {
	/** Bucket values, oldest first. Negative and non-finite values draw as zero. */
	readonly values: ReadonlyArray<number>
	readonly color?: string
	readonly floor?: number
	/** The value a full-height bar stands for; default the largest value. `1` draws ratios as 0-100%. */
	readonly max?: number
	readonly floorColor?: string
	readonly minHeight?: number
	readonly gap?: number
	readonly opacityRamp?: boolean
	readonly tail?: number
	readonly className?: string
	/** Accessible name; the bars are decorative without one. */
	readonly label?: string
}

/**
 * Bar width and gap in the 100-unit view box. The gap shrinks to at most half a slot, so any number
 * of bars fits inside the box and the newest are never drawn past its edge.
 */
export const miniBarsLayout = (
	count: number,
	gap: number,
): { readonly barWidth: number; readonly gap: number } => {
	const slots = Num.ReducerMax.combine(count, 1)
	const fitted = Num.ReducerMin.combine(gap, Num.divideUnsafe(50, slots))
	return {
		barWidth: Num.divideUnsafe(Num.subtract(100, Num.multiply(fitted, Num.decrement(slots))), slots),
		gap: fitted,
	}
}

/** A bar's share of full height (0-1): its value over `max`, never past the top. */
export const miniBarsRatio = (value: number, max: number): number =>
	max > 0 ? Num.ReducerMin.combine(Num.divideUnsafe(value, max), 1) : 0
