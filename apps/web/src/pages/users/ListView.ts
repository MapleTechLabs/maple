// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { countLabel, EMPTY_VALUE, formatNumber, formatPercentColumn } from "@maple/ui/lib/format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import {
	type FilterOption,
	FilterSection,
	SingleCheckboxFilter,
} from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { PinnedNamespaceNotice } from "@maple/views/kit/filters/PinnedNamespaceNotice"
import { Icon } from "@maple/views/kit/Icon"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/kit/column.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { ListToolbar } from "../../kit/ListToolbar"
import { ListRelativeTime } from "../../kit/RelativeTime"
import { StatRail, StatRailItem, StatRailItemSkeleton } from "../../kit/StatRail"
import {
	Th,
	ToolTable,
	ToolTableBody,
	ToolTableFooter,
	ToolTableHead,
	ToolTableRow,
} from "../../kit/ToolTable"
import { channelSummary, groupLabel, perUserText, type UserRow } from "./data"
import { SignalTags, signalLane, UserAvatar, UserNameBlock } from "./ViewKit"

// `/users`: every end user the SDKs identified in the window, most recently seen first.

/** The rail's state: the toggles and the facet picks (a pinned namespace overrides `namespaces`). */
export type UsersFilters = Readonly<{
	search: string
	hasErrors: boolean
	hasReplay: boolean
	namespaces: ReadonlyArray<string>
	groups: ReadonlyArray<string>
}>

/** A group in the rail: `name` is its id, `label` its name when one was sent. */
export type GroupOption = FilterOption & Readonly<{ label: string | null }>

/** The rail's facets over the window: users per namespace and per group. */
export type UsersFacets = Readonly<{
	namespaces: ReadonlyArray<FilterOption>
	groups: ReadonlyArray<GroupOption>
	withErrors: number
	withReplay: number
}>

export type UsersSummary = Readonly<{
	identified: number
	activeToday: number
	withErrors: number
	anonymousVisitors: number
}>

/** One picked group's numbers, which the strip shows in place of the org's. */
export type UsersGroupSummary = Readonly<{
	kind: "group"
	label: string
	users: number
	activeToday: number
	withErrors: number
	sessions: number
}>

/** The strip's counts, or why it has none: still loading, or the facets read failed. */
export type UsersSummaryState = UsersSummary | UsersGroupSummary | "loading" | "failed"

/** What one directory row is: a user, or a group of them. */
export type UsersGroupBy = "none" | "group"

/** One group in the group view; `groupId` `null` is the users in none. */
export type UsersGroupRow = Readonly<{
	groupId: string | null
	groupName: string | null
	users: number
	activeToday: number
	withErrors: number
	sessions: number
	errors: number
	requests: number
	lastSeenMs: number
}>

export type UsersListOptions<M> = Readonly<{
	nowMs: number
	timeZone: string
	filters: UsersFilters
	groupBy: UsersGroupBy
	onGroupBy: (groupBy: UsersGroupBy) => M
	/** The summary strip's scope: the org pin only, as the facets read it; empty is every namespace. */
	scope: ReadonlyArray<string>
	onSearch: (value: string) => M
	onClearSearch: M
	/** Where a row links; without it rows are plain. */
	userHref?: (userId: string) => string
}>

/** The rail's counts, or why it has none: still loading, or the facets read failed. */
export type UsersRailFacets = UsersFacets | "loading" | Readonly<{ failure: LoadFailure }>

export type UsersRailOptions<M> = Readonly<{
	filters: UsersFilters
	facets: UsersRailFacets
	/** Re-runs the reads when the facets failed. */
	onRetry: M
	/** The org-global pin: the Namespace section becomes its notice and the picks are ignored. */
	pinnedNamespace: string | null
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	onToggleErrors: M
	onToggleReplay: M
	onToggleNamespace: (name: string) => M
	onToggleGroup: (name: string) => M
	onClearNamespacePin: M
	onClearAll: M
}>

/** Whether any rail filter is set (the pin is the org's, not the page's). */
const hasRailFilters = (filters: UsersFilters): boolean =>
	filters.hasErrors || filters.hasReplay || filters.namespaces.length > 0 || filters.groups.length > 0

/** The users filter rail: the toggles, then Namespace (or the pin's notice) and Group. */
export const UsersFilterRail = <M>(h: Html.H<M>, options: UsersRailOptions<M>) => {
	if (options.facets === "loading") return FilterSidebarLoading(h)
	if ("failure" in options.facets) return FilterSidebarError(h, options.facets.failure, options.onRetry)
	const facets = options.facets
	const groupNames = new Map(
		Arr.flatMap(facets.groups, (group) =>
			group.label === null ? [] : [[group.name, group.label] as const],
		),
	)
	return FilterSidebarFrame(h, {}).children(
		FilterSidebarHeader(h, hasRailFilters(options.filters) ? { onClear: options.onClearAll } : {}),
		FilterSidebarBody(h, "users-filters", [
			SingleCheckboxFilter(h, {
				title: "Has errors",
				isChecked: options.filters.hasErrors,
				onToggle: options.onToggleErrors,
				count: facets.withErrors,
			}),
			SingleCheckboxFilter(h, {
				title: "Has replay",
				isChecked: options.filters.hasReplay,
				onToggle: options.onToggleReplay,
				count: facets.withReplay,
			}),
			options.pinnedNamespace !== null
				? PinnedNamespaceNotice(h, options.pinnedNamespace, options.onClearNamespacePin)
				: FilterSection(h, {
						title: "Namespace",
						description:
							"The service.namespace of the services users' requests and sessions reached in this window.",
						options: facets.namespaces,
						selected: options.filters.namespaces,
						isSearchable: true,
						sections: options.sections,
						toSectionsMessage: options.toSectionsMessage,
						onToggle: options.onToggleNamespace,
					}),
			FilterSection(h, {
				title: "Group",
				description: "The company, team or tenant identify() put the user in.",
				options: facets.groups,
				getOptionLabel: (id) => groupNames.get(id) ?? id,
				getOptionDescription: (id) => (groupNames.has(id) ? id : undefined),
				selected: options.filters.groups,
				isSearchable: true,
				sections: options.sections,
				toSectionsMessage: options.toSectionsMessage,
				onToggle: options.onToggleGroup,
			}),
		]),
	)
}

const scopeText = (scope: ReadonlyArray<string>): string =>
	scope.length === 0
		? "every namespace"
		: scope.length === 1
			? `namespace ${scope[0]}`
			: `${scope.length} namespaces`

type SummaryItem = Readonly<{ eyebrow: string; value: number; subline: string; tone?: "crit" | "neutral" }>

/** `24% of users`, or the fallback when there are none to divide by. */
const shareOf = (count: number, of: number, noun: string, fallback: string): string =>
	of === 0 ? fallback : `${formatPercentColumn(Num.divideUnsafe(count, of))} of ${noun}`

const groupSummaryItems = (summary: UsersGroupSummary): ReadonlyArray<SummaryItem> => [
	{ eyebrow: "Users in group", value: summary.users, subline: summary.label },
	{
		eyebrow: "Active today",
		value: summary.activeToday,
		subline: shareOf(summary.activeToday, summary.users, "the group", "any signal in the last 24h"),
	},
	{
		eyebrow: "Hit an error",
		value: summary.withErrors,
		subline: shareOf(summary.withErrors, summary.users, "the group", "users with one or more errors"),
		tone: summary.withErrors > 0 ? "crit" : "neutral",
	},
	{
		eyebrow: "Sessions",
		value: summary.sessions,
		subline:
			summary.users === 0
				? "recorded sessions"
				: `${perUserText(Num.divideUnsafe(summary.sessions, summary.users))} per user`,
	},
]

const summaryItems = (
	summary: UsersSummary | UsersGroupSummary,
	scope: ReadonlyArray<string>,
): ReadonlyArray<SummaryItem> =>
	"kind" in summary ? groupSummaryItems(summary) : orgSummaryItems(summary, scope)

const orgSummaryItems = (summary: UsersSummary, scope: ReadonlyArray<string>): ReadonlyArray<SummaryItem> => [
	{ eyebrow: "Identified users", value: summary.identified, subline: `seen in ${scopeText(scope)}` },
	{
		eyebrow: "Active today",
		value: summary.activeToday,
		subline: shareOf(summary.activeToday, summary.identified, "users", "any signal in the last 24h"),
	},
	{
		eyebrow: "Hit an error",
		value: summary.withErrors,
		subline: shareOf(summary.withErrors, summary.identified, "users", "users with one or more errors"),
		tone: summary.withErrors > 0 ? "crit" : "neutral",
	},
	{
		eyebrow: "Anonymous visitors",
		value: summary.anonymousVisitors,
		subline: "visitor id only, not listed",
	},
]

const SUMMARY_EYEBROWS = ["Identified users", "Active today", "Hit an error", "Anonymous visitors"]

const SummaryRail = <M>(h: Html.H<M>, summary: UsersSummaryState, scope: ReadonlyArray<string>) =>
	summary === "loading"
		? StatRail(h, { columns: 4, isFlush: true, isBusy: true, isOnPageGutter: true }).children(
				Arr.map(SUMMARY_EYEBROWS, () => StatRailItemSkeleton(h)),
			)
		: StatRail(h, { columns: 4, isFlush: true, isOnPageGutter: true }).children(
				summary === "failed"
					? Arr.map(SUMMARY_EYEBROWS, (eyebrow) =>
							StatRailItem(h, {
								eyebrow,
								value: EMPTY_VALUE,
								subline: "couldn't load the counts",
								compact: true,
							}),
						)
					: Arr.map(summaryItems(summary, scope), (item) =>
							StatRailItem(h, {
								eyebrow: item.eyebrow,
								value: formatNumber(item.value),
								subline: item.subline,
								tone: item.tone ?? "neutral",
								compact: true,
							}),
						),
			)

const GROUP_BY_OPTIONS = [
	{ value: "none", label: "Users" },
	{ value: "group", label: "Groups" },
] as const

/** The directory's search box and its row kind; they stay above the empty state a search with no matches shows. */
export const UsersToolbar = <M>(
	h: Html.H<M>,
	options: Pick<UsersListOptions<M>, "filters" | "onSearch" | "onClearSearch" | "groupBy" | "onGroupBy">,
) =>
	// The page scrolls edge to edge (the flush stat rail), so the toolbar pads to the gutter itself.
	ListToolbar(h, {
		className: "px-(--page-gutter) pt-3",
		leading: SegmentedSelect(h, {
			size: "sm",
			ariaLabel: "Group by",
			value: options.groupBy,
			onChange: options.onGroupBy,
			options: GROUP_BY_OPTIONS,
		}),
		trailing: [
			SearchInput(h, {
				id: "users-search",
				value: options.filters.search,
				placeholder: "Search by id, name or email…",
				ariaLabel: "Search users",
				onInput: options.onSearch,
				onClear: options.onClearSearch,
				className: "w-72 max-w-full",
			}),
		],
	})

const NumberCell = <M>(h: Html.H<M>, value: string, className: string, tone?: "error" | "subtle") =>
	Typography(h, {
		size: "xs",
		numeric: true,
		tone: tone ?? "foreground",
		as: "span",
		className: `shrink-0 text-right ${className}`,
	}).children(value)

/** The user's busiest namespace, then how many more they reached. */
const NamespaceCell = <M>(h: Html.H<M>, namespaces: ReadonlyArray<string>) => {
	const [first, ...rest] = namespaces
	return HStack(h, {
		gap: "1.5",
		as: "span",
		className: `hidden ${NAMESPACE_LANE} @min-[680px]/panel:flex`,
	}).children(
		first === undefined
			? Typography(h, { size: "xs", tone: "subtle", as: "span" }).children("none")
			: HStack(h, { gap: "1", as: "span", shrink: true, className: "min-w-0" }).children(
					Icon(h, "LayersIcon", { size: 12, className: "shrink-0 text-foreground-subtle" }),
					Typography(h, { size: "xs", mono: true, truncate: true, as: "span" }).children(first),
				),
		rest.length > 0 &&
			Typography(h, { size: "2xs", mono: true, tone: "muted", as: "span" })
				.attr("title", Arr.join(rest, ", "))
				.children(`+${rest.length}`),
	)
}

/** The user's group by name, its id on hover; the id itself when no name was sent. */
const GroupCell = <M>(h: Html.H<M>, row: UserRow) => {
	const label = groupLabel(row)
	return Typography(h, {
		size: "xs",
		mono: row.groupName === null,
		tone: label === null ? "subtle" : "soft",
		truncate: true,
		as: "span",
		className: `hidden ${GROUP_LANE} @min-[880px]/panel:block`,
	})
		.attr("title", row.groupId !== null && row.groupName !== null ? row.groupId : undefined)
		.children(label ?? EMPTY_VALUE)
}

// The lanes, head and cells. Text lanes keep their width when the panel has room and narrow to a
// floor (truncating) when it does not, so every column a breakpoint shows fits without scrolling.
/** The name: the widest lane, and the first to give way, down to its floor. */
const NAME_LANE = "min-w-28 grow basis-48"
const GROUP_LANE = "w-36 min-w-20"
const NAMESPACE_LANE = "w-32 min-w-16"
const LAST_SEEN_LANE = "w-24 min-w-20 whitespace-nowrap"
const CHANNEL_LANE = columnClass({ width: "28", inset: "4", className: "min-w-24" })
/** Tags cannot truncate, so the lane keeps its width. */
const SIGNALS_LANE = "w-36 shrink-0"
// A phone keeps Errors and drops Sessions: name, last seen and both counts overflow a 390px row.
const SESSIONS_LANE = "hidden w-16 @min-[440px]/panel:block"

/** The channel most requests came from and its share, the whole split on hover. */
const ChannelCell = <M>(h: Html.H<M>, row: UserRow) => {
	const summary = channelSummary(row.channels)
	return HStack(h, {
		gap: "1.5",
		as: "span",
		className: `hidden ${CHANNEL_LANE} @min-[960px]/panel:flex`,
	})
		.attr("title", summary === null ? undefined : summary.split)
		.children(
			summary === null
				? Typography(h, { size: "xs", tone: "subtle", as: "span" }).children(EMPTY_VALUE)
				: [
						Typography(h, { size: "xs", tone: "soft", as: "span" }).children(summary.label),
						summary.share !== null &&
							Typography(h, { size: "xs", numeric: true, tone: "muted", as: "span" }).children(
								summary.share,
							),
					],
		)
}

/** The first signal tags, then `+N` naming the rest on hover, so five signals fit the lane. */
const SignalCell = <M>(h: Html.H<M>, signals: ReadonlyArray<UserRow["signals"][number]>) => {
	const lane = signalLane(signals)
	return [
		...SignalTags(h, lane.shown),
		lane.hidden.length > 0 &&
			Typography(h, { size: "2xs", mono: true, tone: "muted", as: "span" })
				.attr("title", Arr.join(lane.hidden, ", "))
				.children(`+${lane.hidden.length}`),
	]
}

const UserRowLink = <M>(h: Html.H<M>, row: UserRow, options: UsersListOptions<M>) =>
	ToolTableRow(
		h,
		options.userHref === undefined
			? { className: "h-12" }
			: { href: options.userHref(row.userId), className: "h-12" },
	).children(
		HStack(h, { gap: "2.5", as: "span", className: NAME_LANE }).children(
			UserAvatar(h, row),
			UserNameBlock(h, row),
		),
		GroupCell(h, row),
		NamespaceCell(h, row.namespaces),
		h.span.class(`${LAST_SEEN_LANE} text-right`).children(
			ListRelativeTime(h, {
				value: row.lastSeenMs,
				nowMs: options.nowMs,
				timeZone: options.timeZone,
				className: typographyClass({ size: "xs", tone: "soft" }),
			}),
		),
		NumberCell(
			h,
			row.sessions === 0 ? "0" : formatNumber(row.sessions),
			SESSIONS_LANE,
			row.sessions === 0 ? "subtle" : undefined,
		),
		NumberCell(h, formatNumber(row.errors), "w-14", row.errors > 0 ? "error" : "subtle"),
		h.span
			.class("hidden w-28 shrink-0 items-center justify-end gap-2 @min-[760px]/panel:flex")
			.children(
				row.activity.length > 0 &&
					MiniBars(h, { values: row.activity, color: "var(--primary)", className: "h-5 w-14" }),
				Typography(h, { size: "xs", numeric: true, as: "span" }).children(formatNumber(row.requests)),
			),
		ChannelCell(h, row),
		HStack(h, {
			gap: "1",
			as: "span",
			className: `hidden ${SIGNALS_LANE} @min-[1000px]/panel:flex`,
		}).children(SignalCell(h, row.signals)),
		h.span.class("hidden w-20 shrink-0 text-right @min-[1100px]/panel:block").children(
			ListRelativeTime(h, {
				value: row.firstSeenMs,
				nowMs: options.nowMs,
				timeZone: options.timeZone,
				variant: "short",
				className: typographyClass({ size: "xs", tone: "muted" }),
			}),
		),
		HStack(h, {
			justify: "end",
			as: "span",
			className: typographyClass({ tone: "subtle", className: "w-3.5 shrink-0" }),
		}).children(options.userHref !== undefined && Icon(h, "ChevronRightIcon", { size: 14 })),
	)

/** The directory: the summary strip, the search, then one row per user (already filtered). */
export const UsersListBody = <M>(
	h: Html.H<M>,
	shown: ReadonlyArray<UserRow>,
	summary: UsersSummaryState,
	options: UsersListOptions<M>,
) => {
	return VStack(h, { shrink: true, className: "@container/panel" }).children(
		SummaryRail(h, summary, options.scope),
		UsersToolbar(h, options),
		h.section
			.class("min-w-0 px-(--page-gutter) pb-(--page-gutter)")
			.attr("aria-label", "Users")
			.children(
				ToolTable(h, { hasShrinkingLanes: true }).children(
					ToolTableHead(h).children(
						Th(h, { label: "User", width: NAME_LANE }),
						Th(h, {
							label: "Group",
							width: GROUP_LANE,
							hidden: "hidden @min-[880px]/panel:flex",
						}),
						Th(h, {
							label: "Namespace",
							width: NAMESPACE_LANE,
							hidden: "hidden @min-[680px]/panel:flex",
						}),
						Th(h, { label: "Last seen", width: LAST_SEEN_LANE, align: "right" }),
						Th(h, {
							label: "Sessions",
							width: "w-16 shrink-0",
							align: "right",
							hidden: "hidden @min-[440px]/panel:flex",
						}),
						Th(h, { label: "Errors", width: "w-14 shrink-0", align: "right" }),
						Th(h, {
							label: "Requests",
							width: "w-28 shrink-0",
							align: "right",
							hidden: "hidden @min-[760px]/panel:flex",
						}),
						Th(h, {
							label: "Channel",
							width: CHANNEL_LANE,
							hidden: "hidden @min-[960px]/panel:flex",
						}),
						Th(h, {
							label: "Signals",
							width: SIGNALS_LANE,
							hidden: "hidden @min-[1000px]/panel:flex",
						}),
						Th(h, {
							label: "First seen",
							width: "w-20 shrink-0",
							align: "right",
							hidden: "hidden @min-[1100px]/panel:flex",
						}),
						h.span.class("w-3.5 shrink-0").attr("aria-hidden", "true"),
					),
					ToolTableBody(h).children(Arr.map(shown, (row) => UserRowLink(h, row, options))),
				),
				ToolTableFooter(
					h,
					typeof summary === "string"
						? countLabel(shown.length, "user")
						: `${shown.length} of ${countLabel("kind" in summary ? summary.users : summary.identified, "user")}`,
					"· sorted by last seen",
				),
			),
	)
}

/** A group's name over its id; the users in no group get their own label. */
const GroupNameBlock = <M>(h: Html.H<M>, row: UsersGroupRow) =>
	VStack(h, { gap: "0", shrink: true, className: "min-w-0" }).children(
		Typography(h, {
			size: "xs",
			tone: row.groupId === null ? "muted" : "foreground",
			truncate: true,
		}).children(row.groupId === null ? "No group" : (row.groupName ?? row.groupId)),
		Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true }).children(
			row.groupId === null
				? "identify() sent no groupId"
				: row.groupName === null
					? "no name sent"
					: row.groupId,
		),
	)

/** `12 · 25%`: how many of the group's users, and their share. */
const ShareCell = <M>(h: Html.H<M>, count: number, of: number, className: string, tone?: "error") =>
	NumberCell(
		h,
		count === 0
			? "0"
			: `${formatNumber(count)} · ${formatPercentColumn(Num.divideUnsafe(count, Num.ReducerMax.combine(1, of)))}`,
		className,
		count === 0 ? "subtle" : tone,
	)

const GroupRowLink = <M>(h: Html.H<M>, row: UsersGroupRow, options: UsersGroupsOptions<M>) =>
	ToolTableRow(
		h,
		row.groupId === null
			? { className: "h-12" }
			: { href: options.groupHref(row.groupId), className: "h-12" },
	).children(
		HStack(h, { gap: "2.5", as: "span", className: NAME_LANE }).children(
			Icon(h, row.groupId === null ? "UserIcon" : "UsersIcon", {
				size: 14,
				className: "shrink-0 text-foreground-subtle",
			}),
			GroupNameBlock(h, row),
		),
		NumberCell(h, formatNumber(row.users), "w-16"),
		ShareCell(h, row.activeToday, row.users, "hidden w-24 @min-[680px]/panel:block"),
		ShareCell(h, row.withErrors, row.users, "w-24", "error"),
		NumberCell(
			h,
			formatNumber(row.sessions),
			"hidden w-16 @min-[760px]/panel:block",
			row.sessions === 0 ? "subtle" : undefined,
		),
		NumberCell(
			h,
			formatNumber(row.errors),
			"hidden w-14 @min-[760px]/panel:block",
			row.errors > 0 ? "error" : "subtle",
		),
		NumberCell(
			h,
			formatNumber(row.requests),
			"hidden w-20 @min-[880px]/panel:block",
			row.requests === 0 ? "subtle" : undefined,
		),
		h.span.class(`${LAST_SEEN_LANE} text-right`).children(
			ListRelativeTime(h, {
				value: row.lastSeenMs,
				nowMs: options.nowMs,
				timeZone: options.timeZone,
				className: typographyClass({ size: "xs", tone: "soft" }),
			}),
		),
		HStack(h, {
			justify: "end",
			as: "span",
			className: typographyClass({ tone: "subtle", className: "w-3.5 shrink-0" }),
		}).children(row.groupId !== null && Icon(h, "ChevronRightIcon", { size: 14 })),
	)

export type UsersGroupsOptions<M> = UsersListOptions<M> &
	Readonly<{
		/** The directory filtered to one group. */
		groupHref: (groupId: string) => string
		/** More groups exist than the page lists. */
		truncated: boolean
	}>

/** The directory grouped: the summary strip, the search, then one row per group (already filtered). */
export const UsersGroupsBody = <M>(
	h: Html.H<M>,
	shown: ReadonlyArray<UsersGroupRow>,
	summary: UsersSummaryState,
	options: UsersGroupsOptions<M>,
) => {
	const named = Arr.filter(shown, (row) => row.groupId !== null).length
	return VStack(h, { shrink: true, className: "@container/panel" }).children(
		SummaryRail(h, summary, options.scope),
		UsersToolbar(h, options),
		h.section
			.class("min-w-0 px-(--page-gutter) pb-(--page-gutter)")
			.attr("aria-label", "Groups")
			.children(
				ToolTable(h, { hasShrinkingLanes: true }).children(
					ToolTableHead(h).children(
						Th(h, { label: "Group", width: NAME_LANE }),
						Th(h, { label: "Users", width: "w-16 shrink-0", align: "right" }),
						Th(h, {
							label: "Active 24h",
							width: "w-24 shrink-0",
							align: "right",
							hidden: "hidden @min-[680px]/panel:flex",
						}),
						Th(h, { label: "Hit an error", width: "w-24 shrink-0", align: "right" }),
						Th(h, {
							label: "Sessions",
							width: "w-16 shrink-0",
							align: "right",
							hidden: "hidden @min-[760px]/panel:flex",
						}),
						Th(h, {
							label: "Errors",
							width: "w-14 shrink-0",
							align: "right",
							hidden: "hidden @min-[760px]/panel:flex",
						}),
						Th(h, {
							label: "Requests",
							width: "w-20 shrink-0",
							align: "right",
							hidden: "hidden @min-[880px]/panel:flex",
						}),
						Th(h, { label: "Last seen", width: LAST_SEEN_LANE, align: "right" }),
						h.span.class("w-3.5 shrink-0").attr("aria-hidden", "true"),
					),
					ToolTableBody(h).children(Arr.map(shown, (row) => GroupRowLink(h, row, options))),
				),
				ToolTableFooter(
					h,
					options.truncated ? `First ${countLabel(named, "group")}` : countLabel(named, "group"),
					"· sorted by users · a user in two groups counts in both",
				),
			),
	)
}
