import { cn } from "@maple/ui/lib/utils"

// The framework-free part of `./bordered-box`: what Effect UI code takes from it.

// `BorderedBox`: a rounded bordered box around a list, table or band, without a panel's header or
// padding.

export interface BorderedBoxOptions {
	/** `hidden` clips the children to the rounded corners; `x-auto` scrolls a wide table sideways. */
	readonly overflow: "hidden" | "x-auto"
	/** The card fill under the children. */
	readonly card?: boolean
	readonly className?: string
}

/** The classes of a bordered box, for an element the kit doesn't render. */
export const borderedBoxClass = (options: BorderedBoxOptions): string =>
	cn(
		"rounded-md border",
		options.overflow === "hidden" ? "overflow-hidden" : "overflow-x-auto",
		options.card === true && "bg-card",
		options.className,
	)
