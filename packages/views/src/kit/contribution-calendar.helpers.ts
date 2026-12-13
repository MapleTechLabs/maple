import { ceil, floor } from "@maple/math"
import { cn } from "@maple/ui/lib/utils"
import { type TriggerOptions } from "./tooltip-host.helpers"
import { DateTime, Number as Num, Array as Arr, String as Str } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

// A year of daily activity as a heatmap grid, one cell per day, a column per week. Levels use the
// amber heatmap ramp.

export type ContributionLevel = 0 | 1 | 2 | 3 | 4

export type BaseContributionDay = Readonly<{
	/** `YYYY-MM-DD`. */
	day: string
	level: ContributionLevel
	/** The cell's accessible name and native tooltip. */
	label: string
	/** Makes the day a link (e.g. to that day's data). */
	href?: string
	/** Outlined: the day is in the range the page shows. */
	isSelected?: boolean
	/** The app's tooltip on hover: `content` under an optional bold `title`. Without it, `label` is the native tooltip. */
	tooltip?: Readonly<{ content: string } & TriggerOptions>
}>

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
/** The weekday labels beside the rows, Sunday first: every other day is named. */
export const WEEKDAYS = ["", "Mon", "", "Wed", "", "Fri", ""]

/** The amber heatmap ramp; an empty day is a faint wash of the foreground. */
export const LEVEL_COLOR = {
	0: "color-mix(in oklch, var(--foreground) 8%, transparent)",
	1: "var(--heatmap-amber-1)",
	2: "var(--heatmap-amber-2)",
	3: "var(--heatmap-amber-3)",
	4: "var(--heatmap-amber-4)",
} as const satisfies Readonly<Record<ContributionLevel, string>>

export const GAP_PX = 4

const partsOf = (day: string) => {
	const [year, month = 1, date = 1] = Arr.map(Str.split("-")(day), Number)
	return {
		year,
		month,
		date,
		weekday: DateTime.toDateUtc(
			DateTime.makeUnsafe(Date.UTC(year, Num.decrement(month), date)),
		).getUTCDay(),
	}
}

/** The level of a count against the busiest day: four even steps, any activity at least the first. */
export const contributionLevel = (count: number, max: number): ContributionLevel =>
	count <= 0 || max <= 0
		? 0
		: (Num.ReducerMin.combine(
				4,
				Num.ReducerMax.combine(1, ceil(Num.multiply(Num.divideUnsafe(count, max), 4))),
			) as ContributionLevel)

/** Where the days fall: the blank days before the first, the week columns and the month labels. */
export const contributionLayout = <D extends BaseContributionDay>(days: ReadonlyArray<D>) => {
	const first = days[0]
	const lead = first === undefined ? 0 : partsOf(first.day).weekday
	const weeks = ceil(Num.divideUnsafe(Num.sum(lead, days.length), 7))
	// A month's label sits over the first week that starts in it.
	const monthLabels = Arr.flatMap(days, (entry, index) => {
		const parts = partsOf(entry.day)
		const column = floor(Num.divideUnsafe(Num.sum(lead, index), 7))
		return parts.date === 1 || index === 0
			? [{ column, label: MONTHS[Num.decrement(parts.month)] ?? "", key: entry.day }]
			: []
	})
	// A label too close to the next one is dropped, as GitHub does for a partial first month.
	const months = Arr.filter(monthLabels, (label, index) => {
		const next = monthLabels[Num.increment(index)]
		// The last label needs two weeks of room, or it is cut off at the edge.
		return next === undefined
			? Num.subtract(weeks, label.column) >= 2
			: Num.subtract(next.column, label.column) >= 3
	})
	return { lead, weeks, months }
}

/** A day cell's classes: a fixed `size` in px, or a square stretched to its column. */
export const contributionCellClass = (size: number | undefined): string =>
	cn(
		"rounded-cell outline-offset-1 hover:outline hover:outline-2 hover:outline-foreground/50 active:outline active:outline-2 active:outline-foreground/50 data-[popup-open]:outline data-[popup-open]:outline-2 data-[popup-open]:outline-foreground/70 data-[selected]:outline data-[selected]:outline-1 data-[selected]:outline-foreground/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
		size === undefined && "aspect-square w-full",
	)
