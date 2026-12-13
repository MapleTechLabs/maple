import * as Num from "effect/Number"
import { type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import {
	levelMeterPipBadStyles,
	levelMeterPipGoodStyles,
	levelMeterPipMidStyles,
	meterCornerStyles,
} from "./meter.styles"

// Framework-free state, ids and helpers the Effect UI kit reads.

// Horizontal bars for a share of a whole: a single `meter`, a `segmentedBar` of parts, a
// `backdropBar` behind a row, and a stepped `levelMeter`.

/** Width for a fraction: clamped to 0..1, and a non-zero value is never thinner than `minVisible`%. */
export const widthPercent = (fraction: number, minVisible: number): number =>
	!Number.isFinite(fraction) || fraction <= 0
		? 0
		: Num.ReducerMax.combine(Num.multiply(Num.ReducerMin.combine(fraction, 1), 100), minVisible)

export interface MeterOptions {
	readonly value: number
	readonly max?: number | undefined
	readonly minVisible?: number | undefined
	readonly tone?: Tone | undefined
	/** The track: the `surface-strong` wash, the solid `muted` grey, or the tone's own wash. */
	readonly track?: "default" | "muted" | "tone" | undefined
	readonly corners?: keyof typeof meterCornerStyles | undefined
	readonly fillClassName?: string | undefined
	readonly className?: string | undefined
	/** Accessible name; the bar is decorative without one. */
	readonly label?: string | undefined
	/**
	 * What the bar's length means, read in place of `value` of `max`: a bar scaled against its
	 * longest neighbour would otherwise announce its share of that neighbour, not its own figure.
	 */
	readonly valueText?: string | undefined
}

export interface BarSegment {
	readonly key: string
	readonly value: number
	readonly className?: string | undefined
	readonly color?: string | undefined
	readonly title?: string | undefined
}

export const segmentStyle = (
	segment: BarSegment,
	sum: number,
	minVisible: number,
): Record<string, string> => {
	const width = `${Num.ReducerMax.combine(Num.multiply(Num.divideUnsafe(segment.value, sum), 100), minVisible)}%`
	if (segment.color === undefined) return { width }
	return { width, "background-color": segment.color }
}

/** The classes of a bar's fill pinned to the left of its `relative` track, sized by an inline width. */
export const barFillClass = (className?: string): string =>
	cn("absolute inset-y-0 left-0 rounded-xs", className)

/** Which end of a level scale is the good one, for `ramp`. */
export type LevelRamp = "low-is-good" | "high-is-good"

/** Lit pips by where the level sits: the bottom two fifths, the middle fifth or the top two. */
export const rampFill = (value: number, max: number, ramp: LevelRamp): string => {
	const fraction = max > 0 ? Num.divideUnsafe(value, max) : 0
	if (fraction > 0.4 && fraction <= 0.6) return levelMeterPipMidStyles
	const isLow = fraction <= 0.4
	return isLow === (ramp === "low-is-good") ? levelMeterPipGoodStyles : levelMeterPipBadStyles
}
