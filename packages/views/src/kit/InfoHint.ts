import type { Html } from "effect/ui/html"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "./Icon"
import { tooltipTrigger } from "./TooltipTrigger"
// `InfoHint` (Effect UI): a small question mark beside a label that explains it in the app's
// tooltip, on hover or keyboard focus, as `../ui/info-hint` draws it.

// `InfoHint`: a small question mark beside a label that explains it in the app's tooltip, on hover
// or keyboard focus. The label itself stays plain text; the cursor stays the default.

export type InfoHintOptions = Readonly<{
	/** `warning` draws a warning triangle in the warn tone, for something the reader should check. */
	variant?: "info" | "warning"
}>

export const InfoHint = <M>(h: Html.H<M>, text: string, options: InfoHintOptions = {}) => {
	const warning = options.variant === "warning"
	return h.span
		.attrs({
			class: cn(
				"inline-flex shrink-0 items-center rounded-full outline-none focus-visible:ring-1 focus-visible:ring-ring",
				warning
					? TONE_TEXT.warn
					: "text-foreground-subtle hover:text-foreground active:text-foreground focus-visible:text-foreground",
			),
			tabindex: "0",
			role: "img",
			"aria-label": text,
			"data-slot": "info-hint",
			...tooltipTrigger(text),
		})
		.children(Icon(h, warning ? "AlertWarningIcon" : "CircleQuestionIcon", { size: 12 }))
}
