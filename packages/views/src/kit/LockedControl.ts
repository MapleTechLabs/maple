import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { String as Str } from "effect"
import { tooltipTrigger } from "./TooltipTrigger"
// `LockedControl` (Effect UI): a control the viewer may not use, drawn disabled with the reason as
// its tooltip, as `../ui/locked-control`. The wrapper is the hover and focus target.

/** The wrapper's classes: greyed, no pointer on the control, a focus ring on the wrapper. */
const lockedControlClass = (className?: string): string =>
	`inline-flex max-w-full cursor-not-allowed rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background *:pointer-events-none *:grayscale ${className ?? ""}`

export type LockedControlOptions = Readonly<{
	className?: string | undefined
	/** What the hover shows when it says more than `reason` (a title line above it). */
	tooltip?: string | undefined
}>

export const LockedControl = <M>(
	h: Html.H<M>,
	reason: string,
	control: View.Content<M>,
	options: LockedControlOptions = {},
) =>
	h.span
		// Foldkit trims the class, so the trailing space after an absent `className` never reaches the DOM.
		.class(Str.trim(lockedControlClass(options.className)))
		.attrs({
			tabindex: "0",
			role: "group",
			"aria-label": reason,
			"data-slot": "locked-control",
			...tooltipTrigger(options.tooltip ?? reason),
		})
		.children(control)
