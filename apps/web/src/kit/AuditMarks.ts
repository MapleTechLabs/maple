import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Icon } from "@maple/views/kit/Icon"
import { type DayClock, dayLabel } from "./day-label"

// `ExpandChevron`, `RefusedBadge`, `JsonBlock` and `DayEyebrow` (Effect UI), as `page/kit/expand-chevron`,
// `page/kit/refused-badge`, `page/kit/json-block` and `page/kit/day-label`.

export { prettyJson } from "./json-block"

/** The chevron at the start of a row that opens in place: right when closed, down when open. */
export const ExpandChevron = <M>(h: Html.H<M>, isExpanded: boolean) =>
	DisclosureChevron(h, { isOpen: isExpanded, size: 12, className: "text-foreground-subtle" })

/** The mark on an audit entry that did not go through: a crossed circle and what happened ("Denied", "Failed"). */
export const RefusedBadge = <M>(h: Html.H<M>, label: string) =>
	Badge(h, { variant: "crit", size: "sm", className: "shrink-0" }).children(
		Icon(h, "CircleXmarkIcon"),
		label,
	)

/** A JSON document or other preformatted text in a scrolling well (an audit entry's payload). */
export const JsonBlock = <M>(h: Html.H<M>, text: string, className?: string) =>
	h.pre
		.class(
			cn(
				"bg-surface-well max-h-64 overflow-auto rounded-md border px-2.5 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap wrap-anywhere",
				className,
			),
		)
		.children(text)

/** The day as a list's group heading: a calendar glyph and "Today", "Yesterday" or "Mon 2 Nov". */
export const DayEyebrow = <M>(h: Html.H<M>, atMs: number, clock: DayClock) =>
	Eyebrow(h, { variant: "mono", icon: "CalendarIcon", className: "gap-2" }, [dayLabel(atMs, clock)])
