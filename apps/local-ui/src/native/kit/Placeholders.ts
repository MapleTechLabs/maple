// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { FilterSidebarFrame } from "@maple/views/kit/filters/FilterSidebar"

// Local's page placeholders (Effect UI), as `page/kit/placeholders` and `page/kit/filter-rail`.

/** A page body's "nothing here" block, filling its area. */
export const EmptyNotice = <M, RI = never, RA = never>(
	h: Html.H<M>,
	options: Readonly<{
		icon?: View.Content<M, RI>
		title: string
		hint: string
		action?: View.Content<M, RA>
	}>,
) =>
	Empty(h, "h-full").children(
		options.icon !== undefined && EmptyMedia(h, { variant: "icon" }).children(options.icon),
		EmptyHeader(h).children(
			EmptyTitle(h).children(options.title),
			EmptyDescription(h).children(options.hint),
		),
		options.action !== undefined && EmptyContent(h).children(options.action),
	)

/** A page's filter rail at Local's fixed rail width and inset; chain `.children(...)`. */
export const FilterRailFrame = <M>(
	h: Html.H<M>,
	options: Readonly<{ isWaiting?: boolean; className?: string }>,
) =>
	FilterSidebarFrame(h, {
		className: cn("w-56 shrink-0 px-4", options.className),
		isWaiting: options.isWaiting ?? false,
	})
