import type { Html } from "effect/ui/html"
import { typographyClass } from "../typography.helpers"
import { BareInput } from "../BareInput"
import { Icon } from "../Icon"
import { IconButton } from "../IconButton"
import { HStack } from "../Stack"
import { Typography } from "../Typography"

// The span search of a trace view (Effect UI): the box the timeline and the waterfall share. It
// counts the matches over the whole trace; Enter and Shift+Enter step through them.

export const SPAN_SEARCH_PLACEHOLDER = "Search spans…"

export type SpanSearchState = Readonly<{
	searchQuery: string
	/** 1-based current search match; 0 = none active. */
	matchCursor: number
	matchCount: number
	totalCount: number
}>

export type SpanSearchEvents<M> = Readonly<{
	changedSearch: (query: string) => M
	pressedSearchKey: (key: string, isShift: boolean) => M
	clickedClearSearch: M
}>

export const SpanSearchBar = <M>(h: Html.H<M>, state: SpanSearchState, events: SpanSearchEvents<M>) =>
	HStack(h, {
		gap: "2",
		align: "center",
		className:
			"shrink-0 border-b border-border bg-surface-faint px-3 py-1.5 has-[input:focus-visible]:ring-1 has-[input:focus-visible]:ring-inset has-[input:focus-visible]:ring-ring",
	}).children(
		Icon(h, "MagnifierIcon", { size: 14, className: "text-muted-foreground shrink-0" }),
		BareInput(h, {
			className:
				"flex-1 font-mono text-xs text-foreground placeholder:text-foreground-subtle pointer-coarse:text-base",
		})
			.attrs({
				placeholder: SPAN_SEARCH_PLACEHOLDER,
				type: "text",
				"aria-label": "Search spans",
				"data-shortcut-focus": "search",
				title: "Matches a span's name, service and id, and the key attributes loaded with the trace. Other attributes are not searched.",
			})
			.value(state.searchQuery)
			.on("input", ({ value }) => events.changedSearch(value))
			.on(
				"keydown",
				// Enter that confirms an input method's text is not a step to the next match.
				({ key, shift, composing }) =>
					!composing && ((key === "Enter" && state.matchCount > 0) || key === "Escape")
						? events.pressedSearchKey(key, shift)
						: undefined,
				{ preventDefault: true },
			),
		state.searchQuery !== "" &&
			Typography(h, { size: "3xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
				state.matchCursor > 0
					? `${state.matchCursor}/${state.matchCount}`
					: `${state.matchCount} of ${state.totalCount}`,
			),
		state.searchQuery !== "" &&
			IconButton(
				h,
				{
					label: "Clear search",
					size: "icon-2xs",
					hasTooltip: false,
					className: typographyClass({
						tone: "muted",
						hoverTone: "foreground",
						className: "shrink-0",
					}),
				},
				[Icon(h, "XmarkIcon", { size: 12 })],
			).on("click", events.clickedClearSearch),
	)
