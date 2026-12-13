import { Number as Num, Array as Arr, Option } from "effect"
import type { PlotGeometry } from "./chart"
import { cn } from "@maple/ui/lib/utils"

// Exemplars over a time chart: one dot per sampled trace, at its time and value. A dot opens its
// trace; the app tooltip names the value, service and time. Only dots that stand clear of the line
// show at rest; the rest appear when the chart's cursor reaches their bucket.

/** One exemplar as the overlay draws it. `key` comes back in `onSelect`. */
export interface ExemplarDot {
	readonly key: string
	readonly atMs: number
	readonly value: number
	/** The tooltip title: the value in the chart's unit. */
	readonly title: string
	readonly rows: ReadonlyArray<{ readonly label: string; readonly value: string }>
	/** The line's value at this time; a dot that sits on it waits for the cursor. */
	readonly baseline?: number | undefined
}

/** The visible dot, and the larger box that takes the pointer around it. */
export const EXEMPLAR_DOT = 6
export const EXEMPLAR_HIT = 16
/** How far above the line, in px, a dot must sit to show at rest. */
const STANDOUT_PX = 12

/** Whether a dot stands clear of the line, so it shows without the cursor. */
export const standsOut = (plot: PlotGeometry, dot: ExemplarDot, top: number): boolean =>
	dot.baseline === undefined ||
	Option.match(dotPosition(plot, dot.atMs, dot.baseline), {
		onNone: () => true,
		onSome: (line) => Num.subtract(line.top, top) >= STANDOUT_PX,
	})

/**
 * The dot's centre on the plot, or none when the plot has no numeric y or the time is off the plot.
 * A value above the axis pins to the plot's top edge, where it still opens its trace.
 */
export const dotPosition = (
	plot: PlotGeometry,
	atMs: number,
	value: number,
): Option.Option<{ readonly left: number; readonly top: number }> => {
	const span = Num.subtract(plot.domainEndMs, plot.domainStartMs)
	const { valueStart, valueEnd, valueRangeStart, valueRangeEnd } = plot
	if (
		span <= 0 ||
		valueStart === undefined ||
		valueEnd === undefined ||
		valueRangeStart === undefined ||
		valueRangeEnd === undefined ||
		valueEnd === valueStart
	)
		return Option.none()
	const left = Num.sum(
		plot.rangeStart,
		Num.multiply(
			Num.divideUnsafe(Num.subtract(atMs, plot.domainStartMs), span),
			Num.subtract(plot.rangeEnd, plot.rangeStart),
		),
	)
	const raw = Num.sum(
		valueRangeStart,
		Num.multiply(
			Num.divideUnsafe(Num.subtract(value, valueStart), Num.subtract(valueEnd, valueStart)),
			Num.subtract(valueRangeEnd, valueRangeStart),
		),
	)
	const top = Num.ReducerMin.combine(Num.ReducerMax.combine(raw, plot.y), Num.sum(plot.y, plot.height))
	const inside = left >= Num.subtract(plot.x, 0.5) && left <= Num.sum(Num.sum(plot.x, plot.width), 0.5)
	return inside ? Option.some({ left, top }) : Option.none()
}

/** The pointer box around a dot. Touch has no hover: a dot that is not shown takes no tap. */
export const exemplarHitClass = (shown: boolean): string =>
	cn(
		"group pointer-events-auto absolute grid place-items-center",
		!shown && "pointer-coarse:pointer-events-none",
	)

/** The visible dot: lit on the cursor's bucket, hidden at rest when it sits on the line. */
export const exemplarDotClass = (active: boolean, shown: boolean): string =>
	cn(
		"block rounded-full ring-2 ring-background transition-[transform,opacity] duration-100 group-hover:scale-150 group-hover:bg-foreground group-hover:opacity-100 group-active:scale-150 group-active:bg-foreground group-active:opacity-100 group-focus-visible:opacity-100",
		active ? "scale-125 bg-foreground" : "bg-muted-foreground",
		shown ? "opacity-100" : "opacity-0",
	)

/** Each dot on the plot with its place and state; dots off the plot are dropped. */
export const placedExemplars = (
	plot: PlotGeometry,
	dots: ReadonlyArray<ExemplarDot>,
	activeMs: number | undefined,
): ReadonlyArray<
	Readonly<{ dot: ExemplarDot; left: number; top: number; active: boolean; shown: boolean }>
> =>
	Arr.flatMap(dots, (dot) =>
		Option.match(dotPosition(plot, dot.atMs, dot.value), {
			onNone: () => [],
			onSome: ({ left, top }) => {
				const active = dot.atMs === activeMs
				return [{ dot, left, top, active, shown: active || standsOut(plot, dot, top) }]
			},
		}),
	)
