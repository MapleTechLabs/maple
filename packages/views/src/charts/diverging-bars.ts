import { Array as Arr, Option } from "effect"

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
	Arr.reduce(values, 0, (total, value) => total + Math.max(0, value))

export const columnUp = (column: DivergingColumn): number => sum(column.up)
export const columnDown = (column: DivergingColumn): number => sum(column.down)

const STEPS = [1, 2, 2.5, 5, 10] as const

/** The smallest 1, 2, 2.5 or 5 times a power of ten that covers `range` in at most `maxTicks` steps. */
export const niceStep = (range: number, maxTicks: number): number => {
	if (range <= 0 || maxTicks <= 0) return 1
	const rough = range / maxTicks
	const magnitude = 10 ** Math.floor(Math.log10(rough))
	const factor = Option.getOrElse(
		Arr.findFirst(STEPS, (step) => step * magnitude >= rough),
		() => 10,
	)
	// Counts stay whole: a chart of people never ticks at 2.5.
	return Math.max(1, Math.ceil(factor * magnitude))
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
	const maxUp = Arr.reduce(columns, 0, (max, column) => Math.max(max, columnUp(column)))
	const maxDown = Arr.reduce(columns, 0, (max, column) => Math.max(max, columnDown(column)))
	const step = niceStep(maxUp + maxDown, maxTicks)
	const upSteps = Math.max(1, Math.ceil(maxUp / step))
	const downSteps = maxDown <= 0 ? 0 : Math.ceil(maxDown / step)
	return {
		up: upSteps * step,
		down: downSteps * step,
		ticks: Arr.makeBy(upSteps + downSteps + 1, (index) => (upSteps - index) * step),
	}
}

/** Where a value sits from the top of the plot, 0..100. */
export const valueTop = (scale: DivergingScale, value: number): number =>
	((scale.up - value) / (scale.up + scale.down)) * 100

/** A stack's height as a share of the plot, 0..100. */
export const valueHeight = (scale: DivergingScale, value: number): number =>
	(Math.max(0, value) / (scale.up + scale.down)) * 100

/** Room one axis label needs, in px. */
const AXIS_LABEL_WIDTH = 64

/** Every how many columns carry an axis label, so the labels never touch; all before the width is known. */
export const axisLabelEvery = (count: number, plotWidth: number): number => {
	if (count <= 0) return 1
	const fits = plotWidth <= 0 ? 12 : Math.max(2, Math.floor(plotWidth / AXIS_LABEL_WIDTH))
	return Math.max(1, Math.ceil(count / fits))
}

/**
 * The column a key moves the reading to: the arrows step one column and stop at the ends, Home
 * and End jump to them. With no column read yet, either arrow starts at the newest. `null` for a
 * key that moves nothing.
 */
export const columnAfterKey = (key: string, current: number | null, count: number): number | null => {
	if (count <= 0) return null
	const last = count - 1
	switch (key) {
		case "ArrowLeft":
			return current === null ? last : Math.max(0, current - 1)
		case "ArrowRight":
			return current === null ? last : Math.min(last, current + 1)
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
	count <= 0 ? 0 : ((index + 0.5) / count) * 100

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
