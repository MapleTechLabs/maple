// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { String as Str } from "effect"
import { lockedControlClass } from "../ui/locked-control.helpers"
import { tooltipTrigger } from "./TooltipTrigger"

// `LockedControl` (Effect UI): a control the viewer may not use, drawn disabled with the reason as
// its tooltip, as `../ui/locked-control`. The wrapper is the hover and focus target.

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
