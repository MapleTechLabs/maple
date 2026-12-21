/** The errors hub's views: totals, toolbar, filter rail, list, bulk bar and empty states. */
import {
	MAX_ISSUE_MERGE_SOURCES,
	type IssueKind,
	type WorkflowState,
	allowedTransitionsForAll,
} from "@maple/domain/http"
import type { V2ErrorIssueServiceCount } from "@maple/domain/http/v2"
import { getServiceColor } from "@maple/ui/lib/colors"
import { formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Button } from "@maple/views/kit/Button"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState, failureKind } from "@maple/views/kit/ErrorState"
import { FilterSection, SingleCheckboxFilter } from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsModel, FilterSectionsMessage } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { FilteredEmpty, PresenceLoading } from "@maple/views/kit/SignalEmptyState"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr, Order, String as Str } from "effect"
import type { ErrorSignal } from "./model/kit/error-signal"
import { SOURCE_COLOR, SOURCE_DESCRIPTION, SOURCES } from "./model/kit/source"
import { docsUrl } from "../../kit/docs"
import { SEVERITY_FILL, SEVERITY_LABEL, SEVERITY_ORDER } from "../../kit/issue-severity"
import { WORKFLOW_LABEL } from "../../kit/issue-workflow"
import { SeverityDot } from "../../kit/IssueTriage"
import { ListToolbar, ToolbarCount } from "../../kit/ListToolbar"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import {
	HUB_SECTIONS,
	type HubSection,
	KIND_LABEL,
	type Search,
	sectionOf,
	severityOf,
	sortOf,
	viewOf,
} from "./hub-data"
import { HUB_SORTS, HUB_VIEWS, SEVERITY_FILTERS, type SeverityFilter } from "./hub-params"
import { HubMessage } from "./hub-messages"
import { MountRowSelect } from "./hub-mounts"
import { headlineOf } from "./hub-signal"
import { type HeaderSelection, type RowState, SignalHeader, SignalRow, SignalRowSkeleton } from "./hub-rows"

type H = Html.H<HubMessage>
type Content = View.Content<HubMessage> | null

// --- totals --------------------------------------------------------------------------------------

export type SummaryState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Hidden" }>
	| Readonly<{
			_tag: "Loaded"
			summary: Readonly<{ totalErrors: number; errorRate: number }>
			isRefreshing: boolean
	  }>

const Stat = (h: H, value: number | string, label: string) =>
	HStack(h, { gap: "1.5", align: "center", as: "span", className: "whitespace-nowrap text-sm" }).children(
		Typography(h, { weight: "medium", numeric: true }).children(
			typeof value === "number" ? formatNumber(value) : value,
		),
		Typography(h, { tone: "muted" }).children(label),
	)

/** Window totals; a failed summary draws nothing rather than take the list down. */
export const StatStrip = (h: H, state: SummaryState) => {
	switch (state._tag) {
		case "Loading":
			return HStack(h, { gap: "4", align: "center", className: "px-3 py-2" }).children(
				Skeleton(h, { className: "h-4 w-28" }),
				Skeleton(h, { className: "h-4 w-28" }),
			)
		case "Hidden":
			return null
		case "Loaded":
			return HStack(h, {
				wrap: true,
				className: cn("gap-x-4 gap-y-1 px-3 py-2", refreshingClass(state.isRefreshing)),
			})
				.attrs({ "aria-busy": state.isRefreshing ? "true" : undefined })
				.children(
					HStack(h, { gap: "4", align: "center", wrap: true, className: "gap-y-1" }).children(
						Stat(h, state.summary.totalErrors, "error events"),
						Stat(h, formatErrorRate(state.summary.errorRate), "of all spans"),
					),
					Typography(h, { size: "xs", tone: "subtle" }).children("in the last 24 hours"),
				)
	}
}

// --- toolbar -------------------------------------------------------------------------------------

const VIEW_LABELS = ["Open", "Closed", "All"]
const SORT_LABEL = { last_seen: "Most recent", volume: "Impact", severity: "Severity" } as const

const SEVERITY_FILTER_LABEL = {
	all: "All severities",
	...SEVERITY_LABEL,
	unset: "Unset",
} satisfies Record<SeverityFilter, string>

/** The closed trigger's shorter form: the stacked blob already says "all of them". */
const SEVERITY_TRIGGER_LABEL = { ...SEVERITY_FILTER_LABEL, all: "Severity" } satisfies Record<
	SeverityFilter,
	string
>

const isSeverityFilter = (value: string): value is SeverityFilter =>
	Arr.some(SEVERITY_FILTERS, (filter) => filter === value)

/** The four real levels stacked for "all", the hollow ring for unset. */
const SeverityFilterDot = (h: H, value: SeverityFilter) =>
	value === "all"
		? HStack(h, { align: "stretch", as: "span", className: "shrink-0 -space-x-1" })
				.attr("aria-hidden", "true")
				.children(
					Arr.map(SEVERITY_ORDER, (severity) =>
						StatusDot(h, {
							tone: "custom",
							size: "lg",
							className: cn("ring-1 ring-popover", SEVERITY_FILL[severity]),
						}),
					),
				)
		: SeverityDot(h, value === "unset" ? null : value)

const severityContent = (h: H, value: string, labels: Record<SeverityFilter, string>) =>
	isSeverityFilter(value)
		? [HStack(h, { gap: "2", as: "span" }).children(SeverityFilterDot(h, value), labels[value])]
		: ["Severity"]

const SORT_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(HUB_SORTS, (value) => ({
	_tag: "Item" as const,
	item: { value, label: SORT_LABEL[value] },
}))

const SEVERITY_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(SEVERITY_FILTERS, (value) => ({
	_tag: "Item" as const,
	item: { value, label: SEVERITY_FILTER_LABEL[value] },
}))

const SortSelect = (h: H, value: string) =>
	Select(h, {
		key: "errors-sort",
		props: { id: "errors-sort", value, entries: SORT_ENTRIES },
		onEmit: { ChangedValue: ({ value: picked }) => HubMessage.PickedSort({ value: picked }) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: SORT_ENTRIES,
					size: "sm",
					className: "h-7 w-32 text-xs",
				}),
			),
	})

const SeveritySelect = (h: H, value: string) =>
	Select(h, {
		key: "errors-severity",
		props: { id: "errors-severity", value, entries: SEVERITY_ENTRIES },
		onEmit: { ChangedValue: ({ value: picked }) => HubMessage.PickedSeverity({ value: picked }) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: SEVERITY_ENTRIES,
					size: "sm",
					className: "h-7 w-32 text-xs",
					renderValue: (current) => severityContent(h, current, SEVERITY_TRIGGER_LABEL),
					renderItem: (option) => severityContent(h, option.value, SEVERITY_FILTER_LABEL),
				}),
			),
	})

export const Toolbar = (
	h: H,
	options: Readonly<{
		search: Search
		draft: string
		count: ReadonlyArray<string> | null
		className?: string
	}>,
) =>
	ListToolbar(h, {
		className: options.className,
		leading: TabsView(h, {
			key: "errors-view-tabs",
			idBase: 0,
			values: HUB_VIEWS,
			selected: viewOf(options.search),
			labels: VIEW_LABELS,
			ariaLabel: "Filter errors",
			size: "sm",
			panel: () => undefined,
			onSelect: (value) => HubMessage.SelectedView({ value }),
		}),
		trailing: [
			// Typing is debounced into the URL's `q`.
			SearchInput(h, {
				id: "errors-search",
				size: "sm",
				className: cn("max-w-sm", "w-52"),
				placeholder: "Search issues…",
				shortcutFocus: "search",
				value: options.draft,
				onInput: (value) => HubMessage.ChangedSearchDraft({ value }),
				onClear: HubMessage.ChangedSearchDraft({ value: "" }),
			}),
			SortSelect(h, sortOf(options.search)),
			SeveritySelect(h, severityOf(options.search)),
			...(options.count === null ? [] : [ToolbarCount(h).children(options.count)]),
		],
	})

// --- filter rail ---------------------------------------------------------------------------------

const SOURCE_LEGEND = Arr.join(
	[
		"What opened the issue.",
		...Arr.map(SOURCES, (source) => `${KIND_LABEL[source]}: ${SOURCE_DESCRIPTION[source]}`),
	],
	"\n",
)

const isIssueKind = (value: string): value is IssueKind => Arr.some(SOURCES, (kind) => kind === value)

export type RailState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure; listFailure: LoadFailure | undefined }>
	| Readonly<{
			_tag: "Ready"
			counts: ReadonlyArray<V2ErrorIssueServiceCount> | null
			environments: ReadonlyArray<string>
	  }>

export const FilterRail = (
	h: H,
	options: Readonly<{
		state: RailState
		search: Search
		hasFilters: boolean
		sections: FilterSectionsModel
	}>,
) => {
	const { state, search, hasFilters, sections } = options
	if (state._tag === "Loading") return FilterSidebarLoading(h, 3)
	if (state._tag === "Failed")
		return FilterSidebarError(h, state.failure, HubMessage.ClickedReload(), state.listFailure)
	const services = Arr.map(state.counts ?? [], (row) => ({ name: row.service_name, count: row.open_count }))
	if (state.counts !== null && services.length === 0 && !hasFilters) return FilterSidebarEmpty(h)
	const environments = Arr.map(state.environments, (name) => ({ name, count: 0 }))
	const section = (
		title: string,
		param: "service" | "env" | "kind",
		sectionOptions: ReadonlyArray<{ name: string; count: number }>,
		selected: string | undefined,
		extra: Partial<Parameters<typeof FilterSection<HubMessage>>[1]> = {},
	) =>
		FilterSection(h, {
			title,
			options: sectionOptions,
			selected: selected === undefined ? [] : [selected],
			sections,
			toSectionsMessage: (message: FilterSectionsMessage) =>
				HubMessage.GotFilterSectionsMessage({ message }),
			onToggle: (name) => HubMessage.ToggledFilterOption({ param, name }),
			...extra,
		})
	return FilterSidebarFrame(h, { isWaiting: false }).children(
		FilterSidebarHeader(h, hasFilters ? { onClear: HubMessage.ClickedClearFilters() } : {}),
		FilterSidebarBody(h, "errors-filters", [
			SingleCheckboxFilter(h, {
				title: "Regressed only",
				isChecked: search.regressed === true,
				onToggle: HubMessage.ToggledFilterOption({ param: "regressed", name: "regressed" }),
			}),
			section("Environment", "env", environments, search.env, { showCounts: false }),
			section("Service", "service", services, search.service, {
				// The map covers the facet's services only: a selected unknown one has no swatch.
				colorOf: (name) =>
					Arr.some(services, (option) => option.name === name) ? getServiceColor(name) : undefined,
			}),
			section(
				"Source",
				"kind",
				Arr.map(SOURCES, (name) => ({ name, count: 0 })),
				search.kind,
				{
					description: SOURCE_LEGEND,
					colorOf: (name) => (isIssueKind(name) ? SOURCE_COLOR[name] : undefined),
					getOptionDescription: (name) =>
						isIssueKind(name) ? SOURCE_DESCRIPTION[name] : undefined,
					getOptionLabel: (name) => (isIssueKind(name) ? KIND_LABEL[name] : name),
					showCounts: false,
				},
			),
		]),
	)
}

/** A list failure steps the rail aside like the other list pages, unless changing a filter is the fix. */
export const railFailureOf = (
	countsFailure: LoadFailure | undefined,
	listFailure: LoadFailure | undefined,
): LoadFailure | undefined =>
	countsFailure ??
	(listFailure !== undefined && failureKind(listFailure) !== "fixable" ? listFailure : undefined)

// --- empty states --------------------------------------------------------------------------------

const VIEW_LABEL = { open: "Open", closed: "Closed", all: "All" } as const

const EMPTY_COPY = {
	open: {
		icon: "CircleCheckIcon",
		title: "Nothing open",
		description: "Every issue here is closed out. Check Closed to see recent fixes.",
	},
	all: {
		icon: "CircleCheckIcon",
		title: "No errors recorded",
		description: "Your services are sending traces and none have failed.",
	},
	closed: {
		icon: "HistoryIcon",
		title: "Nothing closed yet",
		description: "Issues you close land here, so you can check whether a fix held.",
	},
} satisfies Record<keyof typeof VIEW_LABEL, { icon: IconName; title: string; description: string }>

const ERRORS_PURPOSE = "Group failed spans and exceptions into issues you can triage, assign and resolve."

const IconMedia = (h: H, name: IconName) => EmptyMedia(h, { variant: "icon" }).children(Icon(h, name))

const Actions = (h: H, children: ReadonlyArray<Content>) =>
	HStack(h, { gap: "2", justify: "center", wrap: true }).children(children)

const ActionButton = (h: H, variant: "outline" | "ghost", onClick: HubMessage, label: string) =>
	Button(h, { size: "sm", variant }, [label]).on("click", onClick)

/** A search with no matches: offer every tab, and the way out of the search. */
const SearchEmpty = (h: H, search: string, view: keyof typeof VIEW_LABEL) =>
	Empty(h, "py-12").children(
		EmptyHeader(h).children(
			IconMedia(h, "MagnifierIcon"),
			EmptyTitle(h).children("No issues match “", search, "”"),
			EmptyDescription(h).children(
				view === "all"
					? "Search covers the type, message and service of every issue."
					: `Nothing in ${VIEW_LABEL[view]} matches. It may be in another tab.`,
			),
		),
		Actions(h, [
			view !== "all"
				? ActionButton(h, "outline", HubMessage.ClickedViewAll(), "Search all issues")
				: null,
			ActionButton(h, "ghost", HubMessage.ClickedClearSearch(), "Clear search"),
		]),
	)

/** Narrowed views say so; an un-narrowed one is an all-clear only once traces have arrived. */
export const HubEmpty = (
	h: H,
	options: Readonly<{
		search: Search
		presence: PresenceState
		isNarrowedBySidebar: boolean
		nowMs: number
		timeZone: string
	}>,
) => {
	const { search: params, presence, isNarrowedBySidebar } = options
	const view = viewOf(params)
	const severity = severityOf(params)
	const search = params.q ?? ""
	if (search !== "") return SearchEmpty(h, search, view)
	const isFiltered = severity !== "all"
	const isNarrowed = isFiltered || isNarrowedBySidebar
	if (!isNarrowed && presence.status === "loading") return PresenceLoading(h, "py-12")
	if (!isNarrowed && presence.status === "absent")
		return SignalEmptyState(h, {
			signal: "traces",
			presence,
			nowMs: options.nowMs,
			timeZone: options.timeZone,
			noun: "errors",
			purpose: ERRORS_PURPOSE,
			guideDocs: "errors",
			className: "py-12",
		})
	if (isNarrowedBySidebar && !isFiltered)
		return FilteredEmpty(h, {
			noun: view === "all" ? "errors" : `${Str.toLowerCase(VIEW_LABEL[view])} errors`,
			description: "Everything in this view was excluded by the sidebar filters.",
			className: "py-12",
			// Open and Closed also offer the All tab, beside the kit's Clear filters.
			...(view === "all"
				? { onClear: HubMessage.ClickedClearFilters() }
				: {
						detail: Actions(h, [
							ActionButton(h, "outline", HubMessage.ClickedClearFilters(), "Clear filters"),
							ActionButton(h, "ghost", HubMessage.ClickedViewAll(), "See every error"),
						]),
					}),
		})
	const copy = EMPTY_COPY[view]
	const isUnknown = !isNarrowed && presence.status === "unknown"
	const iconName: IconName = isNarrowed ? "MagnifierIcon" : isUnknown ? "HistoryIcon" : copy.icon
	const title = !isUnknown
		? copy.title
		: view === "all"
			? "No errors found"
			: `No ${Str.toLowerCase(VIEW_LABEL[view])} errors`
	const description = isUnknown ? ERRORS_PURPOSE : copy.description
	return Empty(h, "py-12").children(
		EmptyHeader(h).children(
			IconMedia(h, iconName),
			EmptyTitle(h).children(
				isFiltered ? `No ${Str.toLowerCase(SEVERITY_FILTER_LABEL[severity])} errors here` : title,
			),
			EmptyDescription(h).children(
				isFiltered
					? `Nothing in ${VIEW_LABEL[view]} matches that severity. Other severities may have plenty.`
					: description,
			),
		),
		view === "all" && !isNarrowed ? DocsLink(h, docsUrl("errors")) : null,
		isFiltered || isNarrowedBySidebar || view !== "all"
			? Actions(h, [
					isFiltered
						? ActionButton(
								h,
								"outline",
								HubMessage.ClickedShowAllSeverities(),
								"Show all severities",
							)
						: null,
					isNarrowedBySidebar
						? ActionButton(
								h,
								isFiltered ? "ghost" : "outline",
								HubMessage.ClickedClearFilters(),
								"Clear filters",
							)
						: null,
					view !== "all"
						? ActionButton(
								h,
								isFiltered || isNarrowedBySidebar ? "ghost" : "outline",
								HubMessage.ClickedViewAll(),
								"See every error",
							)
						: null,
				])
			: null,
	)
}

// --- bulk bar ------------------------------------------------------------------------------------

const DOT_ITEM = "flex items-center gap-2"

const BulkMenu = (
	h: H,
	id: string,
	label: string,
	entries: ReadonlyArray<MenuEntry<HubMessage>>,
	onPick: (value: string) => HubMessage,
) =>
	Menu(h, {
		key: id,
		props: { id, align: "center" },
		onEmit: (event) => (event._tag === "SelectedItem" ? onPick(event.value) : undefined),
		view: (menu) =>
			MenuView(h, menu, {
				entries,
				toView: ({ trigger, withTrigger }) =>
					h.span
						.class("contents")
						.children(
							withTrigger(
								trigger(
									Button(
										h,
										{ size: "sm", variant: "ghost", slot: "dropdown-menu-trigger" },
										[label],
									),
								),
							),
						),
			}),
	})

const severityEntries = (h: H): ReadonlyArray<MenuEntry<HubMessage>> => [
	{
		_tag: "Group",
		label: "Set severity",
		entries: [
			{ _tag: "Separator" },
			...Arr.map(SEVERITY_ORDER, (severity): MenuEntry<HubMessage> => ({
				_tag: "Item",
				value: severity,
				label: SEVERITY_LABEL[severity],
				className: DOT_ITEM,
				content: [SeverityDot(h, severity), SEVERITY_LABEL[severity]],
			})),
			{
				_tag: "Item",
				value: "none",
				label: "Clear severity",
				className: DOT_ITEM,
				content: [SeverityDot(h, null), "Clear severity"],
			},
		],
	},
]

const moveEntries = (
	selected: ReadonlyArray<{ readonly state: WorkflowState }>,
): ReadonlyArray<MenuEntry<HubMessage>> => {
	const targets = allowedTransitionsForAll(Arr.map(selected, (issue) => issue.state))
	const first = selected[0]
	return [
		{
			_tag: "Group",
			label: "Move to state",
			entries: [
				{ _tag: "Separator" },
				...(targets.length === 0
					? [
							{
								_tag: "Item" as const,
								value: "none",
								isDisabled: true,
								label:
									selected.length === 1 && first !== undefined
										? `No moves from ${WORKFLOW_LABEL[first.state]}`
										: "No move applies to every selected issue",
							},
						]
					: Arr.map(targets, (state) => ({
							_tag: "Item" as const,
							value: state,
							label: WORKFLOW_LABEL[state],
						}))),
			],
		},
	]
}

/** The headline and the full type: two types can carry the same message. */
export const mergeLabel = (
	signal: Parameters<typeof headlineOf>[0] & Pick<ErrorSignal, "title" | "serviceName" | "totalCount">,
): string =>
	Arr.join(
		[
			...(signal.detail === "" ? [] : [headlineOf(signal).title]),
			signal.title,
			signal.serviceName,
			formatNumber(signal.totalCount),
		],
		" · ",
	)

/** One entry per selected issue: picking it keeps that issue and folds the rest into it. */
const mergeEntries = (selected: ReadonlyArray<ErrorSignal>): ReadonlyArray<MenuEntry<HubMessage>> => [
	{
		_tag: "Group",
		label: "Keep this issue, merge the rest into it",
		entries: [
			{ _tag: "Separator" },
			...Arr.map(
				// The busiest first: usually the one worth keeping.
				Arr.sort(
					selected,
					Order.mapInput(Order.flip(Order.Number), (signal: ErrorSignal) => signal.totalCount),
				),
				(signal): MenuEntry<HubMessage> => ({
					_tag: "Item",
					value: signal.id,
					label: mergeLabel(signal),
				}),
			),
		],
	},
]

/**
 * Whether the selection can be merged: 2+ live error issues, few enough for one request, which
 * keeps one issue and folds at most MAX_ISSUE_MERGE_SOURCES into it.
 */
export const canMergeSelection = (
	signals: ReadonlyArray<{
		readonly issue: { readonly kind: ErrorSignal["issue"]["kind"]; readonly archivedAt: string | null }
	}>,
): boolean =>
	signals.length >= 2 &&
	signals.length <= Num.increment(MAX_ISSUE_MERGE_SOURCES) &&
	Arr.every(signals, (signal) => signal.issue.kind === "error" && signal.issue.archivedAt === null)

export const BulkBar = (h: H, signals: ReadonlyArray<ErrorSignal>) => {
	if (signals.length === 0) return null
	const selected = Arr.map(signals, (signal) => ({ id: signal.id, state: signal.issue.workflowState }))
	return HStack(h, {
		gap: "1",
		align: "center",
		className:
			"pointer-events-auto fixed bottom-4 left-1/2 z-40 -translate-x-1/2 rounded-lg border bg-popover p-1",
	})
		.attrs({ role: "region", "aria-label": "Bulk actions" })
		.children(
			h.span
				.class("px-2 text-xs font-medium tabular-nums text-foreground")
				.children(String(selected.length), " selected"),
			Button(h, { size: "sm", variant: "ghost" }, ["Claim"]).on("click", HubMessage.ClickedBulkClaim()),
			BulkMenu(h, "errors-bulk-severity", "Severity", severityEntries(h), (value) =>
				HubMessage.PickedBulkSeverity({ value }),
			),
			BulkMenu(h, "errors-bulk-move", "Move to", moveEntries(selected), (value) =>
				HubMessage.PickedBulkState({ value }),
			),
			canMergeSelection(signals)
				? BulkMenu(h, "errors-bulk-merge", "Merge", mergeEntries(signals), (value) =>
						HubMessage.PickedBulkMergeTarget({ value }),
					)
				: null,
			IconButton(h, { label: "Clear selection" }, [Icon(h, "XmarkIcon")]).on(
				"click",
				HubMessage.ClickedClearSelection(),
			),
		)
}

// --- list ----------------------------------------------------------------------------------------

const SKELETON_ROWS = 8
const LOAD_MORE_SKELETON_ROWS = 3

export type PagingState =
	| Readonly<{ _tag: "End" }>
	| Readonly<{ _tag: "More"; cursor: string }>
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed" }>

/** The bottom of a page that is not the bottom of the list. */
export const PagingFooter = (h: H, paging: PagingState) => {
	switch (paging._tag) {
		case "End":
			return null
		case "Loading":
			return SkeletonList(h, {
				rows: LOAD_MORE_SKELETON_ROWS,
				renderRow: (index) => SignalRowSkeleton(h, index),
				className: "gap-0 divide-y divide-border-subtle border-t border-border-subtle",
			})
		case "More":
		case "Failed":
			return ListFooter(h, {
				hasMore: paging._tag === "More",
				isFailed: paging._tag === "Failed",
				onLoadMore:
					paging._tag === "More"
						? HubMessage.ClickedLoadMore({ cursor: paging.cursor })
						: HubMessage.ClickedRetryPage(),
				className: stripClass("block"),
				children: paging._tag === "Failed" ? [h.span.children("Couldn't load more errors")] : [],
			})
	}
}

export type ListState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{
			_tag: "Ready"
			signals: ReadonlyArray<ErrorSignal>
			selectedIds: ReadonlyArray<string>
			paging: PagingState
			canTriage: boolean
			/** Where the "new" part starts; `null` draws one unlabelled list. */
			sinceMs: number | null
			rowState: (signal: ErrorSignal) => RowState
			empty: () => Content
	  }>

const SECTION_LABEL = {
	new: ["New or regressed", "first seen in 24h, or back after a fix"],
	earlier: ["Earlier", "first seen over a day ago"],
	other: ["Alerts and integrations", "not ranked by events"],
} satisfies Record<HubSection, readonly [string, string]>

const SectionLabel = (h: H, section: HubSection) => {
	const [label, hint] = SECTION_LABEL[section]
	return HStack(h, {
		gap: "2",
		align: "baseline",
		className: "border-b border-border-subtle px-3 pt-4 pb-1.5",
	}).children(
		Typography(h, { size: "xs", weight: "medium", tone: "foreground" }).children(label),
		Typography(h, { size: "xs", tone: "muted" }).children(hint),
	)
}

const RowList = (h: H, signals: ReadonlyArray<ErrorSignal>, rowState: (signal: ErrorSignal) => RowState) =>
	h.div.attrs({ role: "list", class: "divide-y divide-border-subtle" }).children(
		Arr.map(signals, (signal) =>
			h.div
				.key(signal.id)
				.attr("role", "listitem")
				.children(SignalRow(h, signal, rowState(signal))),
		),
	)

/** The rows, under a thin label per part that has any when the list reads in parts. */
const SignalRows = (
	h: H,
	signals: ReadonlyArray<ErrorSignal>,
	sinceMs: number | null,
	rowState: (signal: ErrorSignal) => RowState,
): ReadonlyArray<Content> =>
	sinceMs === null
		? [RowList(h, signals, rowState)]
		: Arr.flatMap(HUB_SECTIONS, (section) => {
				const rows = Arr.filter(signals, (signal) => sectionOf(signal, sinceMs) === section)
				return rows.length === 0
					? []
					: [
							h.div
								.key(section)
								.attrs({ role: "group", "aria-label": SECTION_LABEL[section][0] })
								.children(SectionLabel(h, section), RowList(h, rows, rowState)),
						]
			})

export const ListBody = (h: H, state: ListState): ReadonlyArray<Content> => {
	switch (state._tag) {
		case "Loading":
			return [
				SignalHeader(h, null),
				SkeletonList(h, {
					rows: SKELETON_ROWS,
					renderRow: (index) => SignalRowSkeleton(h, index),
					className: "gap-0 divide-y divide-border-subtle",
				}),
			]
		case "Failed":
			// One compact dashed panel at the top of the list area, as on Services and Traces.
			return [
				ErrorState(h, {
					failure: state.failure,
					title: "Couldn't load errors",
					onRetry: HubMessage.ClickedRetry(),
					className: "mt-4",
				}),
			]
		case "Ready": {
			const { signals, canTriage } = state
			// Selection and the bulk bar are triage: an analyst gets neither.
			const bulk = canTriage
				? BulkBar(
						h,
						Arr.filter(signals, (signal) => state.selectedIds.includes(signal.id)),
					)
				: null
			if (signals.length === 0)
				return [h.div.key("empty").class("contents").children(state.empty()), bulk]
			const ids = Arr.map(signals, (signal) => signal.id)
			const selection: HeaderSelection =
				state.selectedIds.length === 0
					? "none"
					: Arr.every(ids, (id) => state.selectedIds.includes(id))
						? "all"
						: "some"
			return [
				h.div
					.key("rows")
					.children(
						SignalHeader(h, canTriage ? selection : null),
						h.div
							.onMount(MountRowSelect())
							.children(SignalRows(h, signals, state.sinceMs, state.rowState)),
						PagingFooter(h, state.paging),
					),
				bulk,
			]
		}
	}
}
