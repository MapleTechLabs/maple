import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

// `HStack` and `VStack`: a flex row (items centred by default) or column with its gap on the
// spacing scale, instead of a hand-written `flex items-center gap-2` string. `className` adds
// what the options don't cover (padding, borders, widths).

export type StackGap = "0" | "0.5" | "1" | "1.5" | "2" | "2.5" | "3" | "4" | "5" | "6" | "8"
export type StackAlign = "start" | "center" | "end" | "baseline" | "stretch"
export type StackJustify = "start" | "center" | "end" | "between"
export type StackElement = "div" | "span" | "section" | "header" | "footer" | "ul" | "li" | "nav"

const GAP = {
	"0": "gap-0",
	"0.5": "gap-0.5",
	"1": "gap-1",
	"1.5": "gap-1.5",
	"2": "gap-2",
	"2.5": "gap-2.5",
	"3": "gap-3",
	"4": "gap-4",
	"5": "gap-5",
	"6": "gap-6",
	"8": "gap-8",
} as const satisfies Record<StackGap, string>

const ALIGN = {
	start: "items-start",
	center: "items-center",
	end: "items-end",
	baseline: "items-baseline",
	stretch: "items-stretch",
} as const satisfies Record<StackAlign, string>

const JUSTIFY = {
	start: "justify-start",
	center: "justify-center",
	end: "justify-end",
	between: "justify-between",
} as const satisfies Record<StackJustify, string>

export type StackBaseOptions = Readonly<{
	gap?: StackGap | undefined
	align?: StackAlign | undefined
	justify?: StackJustify | undefined
	/** `flex-wrap` (rows only). */
	wrap?: boolean | undefined
	/** `min-w-0`, so a truncating child can shrink. */
	shrink?: boolean | undefined
	/** `flex-1`, to fill the parent's free space. */
	grow?: boolean | undefined
	/** `inline-flex` instead of `flex`. */
	inline?: boolean | undefined
	as?: StackElement | undefined
	className?: string | undefined
}>

export const stackClass = (direction: "row" | "col", options: Omit<StackBaseOptions, "as">) =>
	cn(
		(options.inline ?? false) ? "inline-flex" : "flex",
		direction === "col" && "flex-col",
		direction === "row" && ALIGN[options.align ?? "center"],
		direction === "col" && options.align !== undefined && ALIGN[options.align],
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(options.justify), (justify) => JUSTIFY[justify]),
		),
		Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.gap), (gap) => GAP[gap])),
		(options.wrap ?? false) && "flex-wrap",
		(options.shrink ?? false) && "min-w-0",
		(options.grow ?? false) && "flex-1",
		options.className,
	)

/** `hstack`'s classes, for an element the kit already renders (a link, a table cell, a `pressable`). */
export const hstackClass = (options: Omit<StackBaseOptions, "as">): string => stackClass("row", options)

/** `vstack`'s classes, for an element the kit already renders. */
export const vstackClass = (options: Omit<StackBaseOptions, "as">): string => stackClass("col", options)
