import { ceil } from "@maple/math"
import { Number as Num, Array as Arr } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

// A retention grid: one row per cohort, one column per period after it, each cell the share of the
// cohort that came back. Cells shade on the amber heatmap ramp, scaled to the grid's best cell.

export type RetentionLevel = 0 | 1 | 2 | 3 | 4

export type RetentionCell = Readonly<{
	/** The share of the cohort back in this period, 0..1. */
	rate: number
	/** How many of the cohort that is. */
	count: number
	/**
	 * The users the rate is a share of, when that is not the row's whole size: a roll-up counts only
	 * the cohorts that finished the period.
	 */
	of?: number | undefined
	/** The period has not ended yet, so the number can still rise. */
	isPartial?: boolean | undefined
	/** Makes the cell a link (the users behind the number). */
	href?: string | undefined
}>

export type RetentionRow = Readonly<{
	key: string
	/** The cohort's name: `Oct 6`, `Week of Oct 6`, `All cohorts`. */
	label: string
	/** The cohort's size. */
	size: number
	/** One per period heading; `null` for a period that has not started. */
	cells: ReadonlyArray<RetentionCell | null>
	/** A roll-up of the rows under it: ruled off and set in medium weight. */
	isSummary?: boolean | undefined
}>

/** The ramp's stops; a cell nobody came back in is a faint wash of the foreground. */
export const RETENTION_LEVEL_COLOR = {
	0: "var(--heatmap-amber-0)",
	1: "var(--heatmap-amber-1)",
	2: "var(--heatmap-amber-2)",
	3: "var(--heatmap-amber-3)",
	4: "var(--heatmap-amber-4)",
} as const satisfies Readonly<Record<RetentionLevel, string>>

export const RETENTION_EMPTY_COLOR = "color-mix(in oklch, var(--foreground) 6%, transparent)"

/**
 * The ramp runs away from the canvas in both themes (dark on light, light on dark), so the two
 * far stops take the canvas colour as ink and the near ones the foreground.
 */
export const retentionInk = (level: RetentionLevel): string =>
	level >= 3 ? "var(--background)" : "var(--foreground)"

const LEVELS = [0, 1, 2, 3, 4] as const

/** A rate's stop against the grid's best: five even steps, the best cell the last. */
export const retentionLevel = (rate: number, max: number): RetentionLevel =>
	rate <= 0 || max <= 0
		? 0
		: (LEVELS[
				Num.ReducerMax.combine(0, Num.decrement(ceil(Num.multiply(Num.divideUnsafe(rate, max), 5))))
			] ?? 4)

/** The best rate any cohort row holds; the summary row is their average, so it never exceeds it. */
export const retentionMaxRate = (rows: ReadonlyArray<RetentionRow>): number =>
	Arr.reduce(
		Arr.flatMap(rows, (row) => row.cells),
		0,
		(max, cell) => (cell === null ? max : Num.ReducerMax.combine(max, cell.rate)),
	)

/** A whole percent for a cell: `41%`, and `<1%` for a share that would round to nothing. */
export const retentionPercent = (rate: number): string =>
	rate <= 0 ? "0%" : rate < 0.005 ? "<1%" : `${Num.round(Num.multiply(rate, 100), 0)}%`
