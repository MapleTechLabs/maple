import type { Html, HtmlBuilder } from "foldkit/html"
import { tooltipTrigger } from "./tooltip-host"
import { lockedControlClass } from "./locked-control.helpers"
export { lockedControlClass } from "./locked-control.helpers"

/**
 * `LockedControl`: a control the viewer may not use, drawn disabled with the reason as its tooltip.
 * Greyed, not only dimmed, so a brand-filled control reads as unavailable; a disabled button takes
 * no pointer events, so the wrapper is the hover and focus target.
 */
export const lockedControl = <Message>(
	h: HtmlBuilder<Message>,
	reason: string,
	control: Html,
	/** `tooltip`: what the hover shows when it says more than `reason` (a title line above it). */
	options: Readonly<{ className?: string; tooltip?: string }> = {},
): Html =>
	h.span(
		[
			h.Class(lockedControlClass(options.className)),
			h.Tabindex(0),
			h.Role("group"),
			h.AriaLabel(reason),
			h.DataAttribute("slot", "locked-control"),
			...tooltipTrigger(h, options.tooltip ?? reason),
		],
		[control],
	)
