import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

// `Grid`: a CSS grid of equal columns with its gap on the spacing scale, two columns side by side
// at every width or from a breakpoint up, instead of a hand-written `grid gap-4 lg:grid-cols-2`.

export type GridGap = "2" | "3" | "4" | "6"

const GAP = { "2": "gap-2", "3": "gap-3", "4": "gap-4", "6": "gap-6" } as const satisfies Record<
	GridGap,
	string
>
const GAP_X = { "4": "gap-x-4", "6": "gap-x-6" } as const
const GAP_Y = { "4": "gap-y-4", "6": "gap-y-6" } as const

export type GridBaseOptions = Readonly<{
	/** Columns at every width (`grid-cols-1` keeps one column explicit below a breakpoint). */
	cols?: 1 | 2
	/** Two columns from `sm` up. */
	sm?: 2
	/** Two columns from `lg` up. */
	lg?: 2
	gap?: GridGap
	/** Column and row gaps apart, when they differ. */
	gapX?: keyof typeof GAP_X
	gapY?: keyof typeof GAP_Y
	className?: string
}>

/** `grid`'s classes, for an element the kit already renders (a radio group). */
export const gridClass = (options: GridBaseOptions): string =>
	cn(
		"grid",
		options.cols === 1 && "grid-cols-1",
		options.cols === 2 && "grid-cols-2",
		options.sm === 2 && "sm:grid-cols-2",
		options.lg === 2 && "lg:grid-cols-2",
		Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.gap), (gap) => GAP[gap])),
		Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.gapX), (gapX) => GAP_X[gapX])),
		Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.gapY), (gapY) => GAP_Y[gapY])),
		options.className,
	)
