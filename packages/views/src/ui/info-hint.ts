import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { icon } from "./icon"
import { tooltipTrigger } from "./tooltip-host"
import { type InfoHintOptions } from "./info-hint.helpers"
export { type InfoHintOptions } from "./info-hint.helpers"

export const infoHint = <M>(h: HtmlBuilder<M>, text: string, options: InfoHintOptions = {}): Html => {
	const warning = options.variant === "warning"
	return h.span(
		[
			h.Class(
				cn(
					"inline-flex shrink-0 items-center rounded-full outline-none focus-visible:ring-1 focus-visible:ring-ring",
					warning
						? TONE_TEXT.warn
						: "text-foreground-subtle hover:text-foreground active:text-foreground focus-visible:text-foreground",
				),
			),
			h.Tabindex(0),
			h.Role("img"),
			h.AriaLabel(text),
			h.DataAttribute("slot", "info-hint"),
			...tooltipTrigger(h, text),
		],
		[icon(h, warning ? "AlertWarningIcon" : "CircleQuestionIcon", { size: 12 })],
	)
}
