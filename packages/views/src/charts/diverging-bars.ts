import { ceil, floor, log10 } from "@maple/math"
import { Number as Num, Array as Arr, Option } from "effect"

// A diverging stacked bar chart's layout: one column per bucket, a stack rising from the zero line
// (what was gained) and one hanging under it (what was lost), on one shared scale.

export type DivergingSeries = Readonly<{
	key: string
	name: string
	/** A CSS colour: a token (`var(--chart-1)`) or a mix of tokens. */
	color: string
}>

export type DivergingColumn = Readonly<{
	key: string
	/** The tooltip's heading: `Mon, Nov 3`, `Week of Nov 3`. */
	label: string
	/** The short label under the column, shown on as many columns as fit. */
	axisLabel: string
	/** One value per `up` series, from the zero line outward. */
	up: ReadonlyArray<number>
	/** One value per `down` series, from the zero line outward. */
	down: ReadonlyArray<number>
	/** The bucket has not ended: drawn faded. */
	isPartial?: boolean | undefined
}>

const sum = (values: ReadonlyArray<number>): number =>
	Arr.reduce(values, 0, (total, value) => Num.sum(total, Num.ReducerMax.combine(0, value)))

export const columnUp = (column: DivergingColumn): number => sum(column.up)
export const columnDown = (column: DivergingColumn): number => sum(column.down)

const STEPS = [1, 2, 2.5, 5, 10] as const

/** The smallest 1, 2, 2.5 or 5 times a power of ten that covers `range` in at most `maxTicks` steps. */
export const niceStep = (range: number, maxTicks: number): number => {
	if (range <= 0 || maxTicks <= 0) return 1
	const rough = Num.divideUnsafe(range, maxTicks)
	const magnitude = 10 ** floor(log10(rough))
	const factor = Option.getOrElse(
		Arr.findFirst(STEPS, (step) => Num.multiply(step, magnitude) >= rough),
		() => 10,
	)
	// Counts stay whole: a chart of people never ticks at 2.5.
	return Num.ReducerMax.combine(1, ceil(Num.multiply(factor, magnitude)))
}

export type DivergingScale = Readonly<{
	/** How far the scale reaches above and below zero, each a whole number of steps. */
	up: number
	down: number
	/** The gridlines, top to bottom: `up`, ..., 0, ..., `-down`. */
	ticks: ReadonlyArray<number>
}>

/** The scale every column shares; a side nobody is on still gets one step, so zero is never an edge. */
export const divergingScale = (columns: ReadonlyArray<DivergingColumn>, maxTicks = 6): DivergingScale => {
	const maxUp = Arr.reduce(columns, 0, (max, column) => Num.ReducerMax.combine(max, columnUp(column)))
	const maxDown = Arr.reduce(columns, 0, (max, column) => Num.ReducerMax.combine(max, columnDown(column)))
	const step = niceStep(Num.sum(maxUp, maxDown), maxTicks)
	const upSteps = Num.ReducerMax.combine(1, ceil(Num.divideUnsafe(maxUp, step)))
	const downSteps = maxDown <= 0 ? 0 : ceil(Num.divideUnsafe(maxDown, step))
	return {
		up: Num.multiply(upSteps, step),
		down: Num.multiply(downSteps, step),
		ticks: Arr.makeBy(Num.increment(Num.sum(upSteps, downSteps)), (index) =>
			Num.multiply(Num.subtract(upSteps, index), step),
		),
	}
}

/** Where a value sits from the top of the plot, 0..100. */
export const valueTop = (scale: DivergingScale, value: number): number =>
	Num.multiply(Num.divideUnsafe(Num.subtract(scale.up, value), Num.sum(scale.up, scale.down)), 100)

/** A stack's height as a share of the plot, 0..100. */
export const valueHeight = (scale: DivergingScale, value: number): number =>
	Num.multiply(Num.divideUnsafe(Num.ReducerMax.combine(0, value), Num.sum(scale.up, scale.down)), 100)

/** Room one axis label needs, in px. */
const AXIS_LABEL_WIDTH = 64

/** Every how many columns carry an axis label, so the labels never touch; all before the width is known. */
export const axisLabelEvery = (count: number, plotWidth: number): number => {
	if (count <= 0) return 1
	const fits =
		plotWidth <= 0 ? 12 : Num.ReducerMax.combine(2, floor(Num.divideUnsafe(plotWidth, AXIS_LABEL_WIDTH)))
	return Num.ReducerMax.combine(1, ceil(Num.divideUnsafe(count, fits)))
}

/**
 * The column a key moves the reading to: the arrows step one column and stop at the ends, Home
 * and End jump to them. With no column read yet, either arrow starts at the newest. `null` for a
 * key that moves nothing.
 */
export const columnAfterKey = (key: string, current: number | null, count: number): number | null => {
	if (count <= 0) return null
	const last = Num.decrement(count)
	switch (key) {
		case "ArrowLeft":
			return current === null ? last : Num.ReducerMax.combine(0, Num.decrement(current))
		case "ArrowRight":
			return current === null ? last : Num.ReducerMin.combine(last, Num.increment(current))
		case "Home":
			return 0
		case "End":
			return last
		default:
			return null
	}
}

/** A column's centre across the plot, 0..100. */
export const columnCenter = (index: number, count: number): number =>
	count <= 0 ? 0 : Num.multiply(Num.divideUnsafe(Num.sum(index, 0.5), count), 100)

/** Thick rounded bars on weekly/monthly views (up to 60 columns), slender pills on dense daily views. */
export const columnBarWidth = (count: number): string =>
	count <= 60 ? "clamp(4px, 76%, 56px)" : "clamp(2px, 62%, 12px)"

/** How an x-axis tick label anchors at `center` (0..100) so edge labels never bleed past the plot. */
export const axisLabelAnchor = (center: number, count: number): "start" | "center" | "end" => {
	if (count <= 1) return "center"
	if (center < 3) return "start"
	if (center > 97) return "end"
	return "center"
}
