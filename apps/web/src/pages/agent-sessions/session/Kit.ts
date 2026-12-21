/** Small pieces the session views share: the Failed tag, the filtered-out empty state. */
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { SessionMessage as Msg } from "./messages"

export const FailedBadge = <M>(h: Html.H<M>, label: string = "Failed") =>
	Badge(h, { variant: "tag", softTone: "crit" }).children(label)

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
