import { cn } from "@maple/ui/lib/utils"

// The framework-free part of `./rule`: what Effect UI code takes from it.

export type StripKind =
	| "head"
	| "header"
	| "bar"
	| "foot"
	| "block"
	| "row"
	| "insetRow"
	| "hoverRow"
	| "skeletonRow"
	| "dashed"
	| "box"

const STRIP = {
	/** A list's head band: its column labels, or a note above its rows. */
	head: "border-b px-4 py-2",
	/** A panel's or sheet's title band, taller than `head`. */
	header: "border-b px-4 py-2.5",
	/** A sunken band above an editor or a list: its toolbar or label row. */
	bar: "border-b bg-surface-sunken px-3 py-2",
	/** A panel's foot band: a toggle or a "load more" under its rows. */
	foot: "border-t px-4 py-2.5",
	/** A padded block ruled off above on the subtle hairline (a card's second section, a footer). */
	block: "border-t border-border-subtle p-4",
	/** A list row on the subtle hairline, the last one unruled. */
	row: "border-b border-border-subtle px-4 py-2.5 last:border-0",
	/** A `row` in a list that pads its own sides. */
	insetRow: "border-b border-border-subtle py-2.5 last:border-0",
	/** A taller `row` that tints on hover and press. */
	hoverRow:
		"border-b border-border-subtle px-4 py-3 last:border-0 hover:bg-surface-sunken active:bg-surface-sunken",
	/** A 44px loading row of a list, the last one unruled. */
	skeletonRow: "h-11 border-b border-border-subtle px-4 last:border-b-0",
	/** A row ruled off above with a dashed hairline (a query's add-on row). */
	dashed: "border-t border-dashed pt-1",
	/** A small bordered box inside a section (a finding's evidence, one restriction). */
	box: "rounded-md border p-3",
} as const satisfies Record<StripKind, string>

/** The classes of a strip, for an element the kit doesn't render (an `hstack`, a table head). */
export const stripClass = (kind: StripKind, className?: string): string => cn(STRIP[kind], className)
