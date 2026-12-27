// The web analytics page's frame: header actions, tabs, filter chips, the visible tab and the
// expand dialog.
import type { View } from "effect/ui"
import { formatNumber, pluralize } from "@maple/ui/lib/format"
import { TONE_BORDER, TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { presenceOf } from "@maple/views/data/signal-presence"
import { LinkButton } from "@maple/views/kit/Button"
import { BadgeButton } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Number as Num, Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { activeFilterChips, replayFiltersOf } from "./model/filters"
import { PRESET_VALUES, type PresetValue } from "../../kit/time-controls"
import { UnderlineTabLink } from "../../kit/LinkTabStrip"
import { shownTimeSearch } from "../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../route"
import { DashboardPage, type RailSheets } from "../../kit/DashboardPage"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { AiTab } from "./AiTab"
import { ExpandDialog } from "./ExpandDialog"
import { filtersRail, searchEventRail, showsBreakdownCards } from "./FiltersRail"
import { AnalyticsMessage as Message } from "./messages"
import { overviewContent, sharedPageFailure } from "./OverviewTab"
import type { H, Model } from "./Parts"
import { filtersOf, tabOf } from "./reads"
import { SearchTab } from "./SearchTab"

export const DEFAULT_PRESET: PresetValue = "1w"

/** The live badge: silent until its first poll lands, then the last number it saw. */
const LiveBadge = (h: H, model: Model) => {
	const live = Option.getOrUndefined(AsyncData.getData(model.live.data))
	if (live === undefined) return null
	const isIdentified = live.visitors > 0
	const count = isIdentified ? live.visitors : live.sessions
	const minutes = Num.ReducerMax.combine(1, Num.round(Num.divideUnsafe(live.windowSeconds, 60), 0))
	const noun = pluralize(count, isIdentified ? "visitor" : "session")
	return HStack(h, {
		as: "span",
		inline: true,
		gap: "1.5",
		className: cn(
			"h-8 rounded-md border px-2.5 text-xs font-medium tabular-nums",
			count > 0 ? cn(TONE_SOFT.ok, TONE_BORDER.ok) : "border-border-subtle text-muted-foreground",
		),
	})
		.attrs({ title: `${count} ${noun} active in the last ${minutes} ${pluralize(minutes, "minute")}` })
		.children(
			count > 0 ? StatusDot(h, { tone: "ok" }) : StatusDot(h),
			h.span
				.attr("aria-live", "polite")
				.children(formatNumber(count), " ", h.span.class("hidden sm:inline").children("online")),
		)
}

const ReplaysLink = (h: H, model: Model) => {
	const { search } = model
	return LinkButton(
		h,
		{
			variant: "outline",
			size: "sm",
			href: hrefOf(
				AppRoute.Replays({
					search: {
						...shownTimeSearch(search, DEFAULT_PRESET),
						...replayFiltersOf(filtersOf(search)),
					},
				}),
			),
		},
		[Icon(h, "PlayRotateClockwiseIcon"), h.span.class("hidden sm:inline").children("Replays")],
	).attr("aria-label", "View session replays")
}

const TAB_LABELS = { overview: "Overview", ai: "AI traffic", search: "Search" } as const

/** A tab's label, as wide as its medium weight in every state, so switching never shifts the strip. */
const TabLabel = (h: H, label: string) =>
	h.span
		.class("inline-grid")
		.children(
			h.span.class("col-start-1 row-start-1").children(label),
			h.span
				.attrs({ "aria-hidden": "true", class: "invisible col-start-1 row-start-1 font-medium" })
				.children(label),
		)

const Tabs = (h: H, model: Model) => {
	const active = tabOf(model.search)
	return HStack(h, {
		as: "nav",
		gap: "6",
		className: "overflow-x-auto overflow-y-hidden border-b -mx-4 -mb-4 px-4",
	})
		.attr("aria-label", "Analytics views")
		.children(
			...Arr.map(["overview", "ai", "search"] as const, (tab) => {
				const isCurrent = tab === active
				// TanStack's partial search match: Overview's link (no `tab`) matches every tab.
				const isLinkActive = tab === "overview" || isCurrent
				return UnderlineTabLink(h, {
					href: hrefOf(
						AppRoute.Analytics({
							search: { ...model.search, tab: tab === "overview" ? undefined : tab },
						}),
					),
					isCurrent,
					isLinkActive,
				})
					.key(tab)
					.attrs({ "aria-current": isCurrent ? "page" : undefined })
					.children(TabLabel(h, TAB_LABELS[tab]))
			}),
		)
}

/** The active filters, removable one at a time. */
const ChipsRow = (h: H, model: Model) => {
	const all = activeFilterChips(filtersOf(model.search))
	// Only the event filter applies on the Search tab; the rest stay in the URL for the other tabs.
	const chips = tabOf(model.search) === "search" ? Arr.filter(all, (chip) => chip.key === "eventName") : all
	if (chips.length === 0) return null
	return HStack(h, { gap: "1.5", wrap: true }).children(
		...Arr.map(chips, (chip) =>
			BadgeButton(h, { variant: "meta", size: "xs", mono: true, className: "h-auto px-1.5 py-0.5" })
				.key(`${chip.key}:${chip.value}`)
				.on("click", Message.ChangedFilter({ key: chip.key, value: undefined }))
				.children(chip.label, " ✕"),
		),
		TextLinkButton(h, { tone: "muted", size: "3xs", weight: "medium", className: "px-1" })
			.on(
				"click",
				tabOf(model.search) === "search"
					? Message.ChangedFilter({ key: "eventName", value: undefined })
					: Message.ClickedClearFilters(),
			)
			.children("Clear all"),
	)
}

const Body = (h: H, model: Model, timeZone: string, isNarrow: boolean): View.Content<Message> => {
	if (tabOf(model.search) === "ai") return AiTab(h, model, timeZone)
	if (tabOf(model.search) === "search") return SearchTab(h, model, isNarrow)
	if (!showsBreakdownCards(model))
		return SignalEmptyState(h, {
			signal: "sessions",
			presence: presenceOf(model.presence, "sessions"),
			nowMs: model.nowMs,
			timeZone,
			noun: "visits",
			purpose: "See your visitors, top pages and where they came from.",
			action: "Set up web analytics",
			guideDocs: "webAnalytics",
		})
	return overviewContent(h, model, timeZone, isNarrow)
}

/** The whole page for a state, in a zone, on a narrow screen or not; below `lg` its rail is a sheet (`rails`). */
export const PageView = (
	h: H,
	model: Model,
	timeZone: string,
	isNarrow: boolean,
	rails?: RailSheets<Message>,
) => {
	const { search } = model
	return h.div.class("contents").children(
		DashboardPage(
			h,
			{
				title: "Web analytics",
				description: "Visitors, pages, referrers, AI traffic and search results for your sites.",
				gap: "lg",
				filters: tabOf(search) === "search" ? searchEventRail(h, model) : filtersRail(h, model),
				actions: HStack(h, { gap: "2", wrap: true }).children(
					LiveBadge(h, model),
					ReplaysLink(h, model),
					TimeControls(h, {
						search,
						defaultPreset: DEFAULT_PRESET,
						window: model.window,
						timeZone,
						onReset: Message.ClickedResetTimeRange(),
						onReload: Message.ClickedReload(),
						isReloading: model.isReloading,
						// The page-level failure card's Try again is the one retry.
						isReloadHidden: showsBreakdownCards(model) && sharedPageFailure(model) !== undefined,
						trigger: (label) =>
							TimeRangePicker(h, {
								props: {
									id: "analytics-time-range",
									label,
									selectedPreset:
										search.timePreset ??
										(search.startTime === undefined ? DEFAULT_PRESET : undefined),
									presets: PRESET_VALUES,
									startTime: search.startTime,
									endTime: search.endTime,
								},
								onEmit: (event) =>
									TimeRangePickerEvents.match(event, {
										PickedRange: ({ patch }) => Message.PickedTimeRange({ patch }),
										RejectedRange: () => undefined,
									}),
							}),
					}),
				),
				tabs: Tabs(h, model),
				rails,
			},
			[ChipsRow(h, model), Body(h, model, timeZone, isNarrow)],
		),
		ExpandDialog(h, model, timeZone),
	)
}
