// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Small pieces the session views share: the disclosure chevron, the Failed tag, the filtered-out empty state. */
import type { Html } from "@effect/ui/html"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { SessionMessage as Msg } from "./messages"

/** `right` turns down when open, `down` flips up. */
export const DisclosureChevron = <M>(
	h: Html.H<M>,
	options: Readonly<{ isOpen: boolean; direction?: "right" | "down"; size?: number; className?: string }>,
) => {
	const direction = options.direction ?? "right"
	return Icon(h, direction === "right" ? "ChevronRightIcon" : "ChevronDownIcon", {
		size: options.size,
		className: cn(
			"shrink-0 transition-transform",
			options.isOpen && (direction === "right" ? "rotate-90" : "rotate-180"),
			options.className,
		),
	}).attr("aria-hidden", "true")
}

export const FailedBadge = <M>(h: Html.H<M>, label: string = "Failed") =>
	Badge(h, { variant: "tag", className: TONE_SOFT.crit }).children(label)

/** The flow or waterfall when the search and span toggle exclude every span. */
export const SpansFilteredEmpty = (h: Html.H<Msg>) =>
	FilteredEmpty(h, {
		noun: "spans",
		description: "The search and the agent-spans-only toggle excluded every span in this session.",
		onClear: Msg.ClickedClearFilters(),
	})

/** A span pick: the open span's own row closes it. */
export const openSpan = (openSpanId: string | undefined, spanId: string) =>
	Msg.ClickedSpan({ spanId: openSpanId === spanId ? undefined : spanId })
