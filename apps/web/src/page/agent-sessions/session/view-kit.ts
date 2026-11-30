import { cn } from "@maple/ui/lib/utils"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "@maple/views/ui/display"
import { icon } from "@maple/views/ui/icon"
import { filteredEmpty } from "@maple/views/ui/signal-empty-state"
import { Message } from "./message"

/** `right` turns down when open, `down` flips up. */
export const disclosureChevron = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ isOpen: boolean; direction?: "right" | "down"; size?: number; className?: string }>,
): Html => {
	const direction = options.direction ?? "right"
	return icon(h, direction === "right" ? "ChevronRightIcon" : "ChevronDownIcon", {
		size: options.size,
		className: cn(
			"shrink-0 transition-transform",
			options.isOpen && (direction === "right" ? "rotate-90" : "rotate-180"),
			options.className,
		),
		attributes: [h.AriaHidden(true)],
	})
}

export const failedBadge = <M>(h: HtmlBuilder<M>, label: string = "Failed"): Html =>
	badge(h, { variant: "tag", className: TONE_SOFT.crit }, [label])

/** The flow or waterfall when the search and span toggle exclude every span. */
export const spansFilteredEmpty = (h: HtmlBuilder<Message>): Html =>
	filteredEmpty(h, {
		noun: "spans",
		description: "The search and the agent-spans-only toggle excluded every span in this session.",
		onClear: Message.ClickedClearFilters(),
	})
