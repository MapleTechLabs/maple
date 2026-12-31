/** The `/replays` page view: header, toolbar, rail, the identity banners and the sessions list. */
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { initialsFrom } from "@maple/ui/lib/initials"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { ListFooter, LoadingMoreRow } from "@maple/views/kit/ListFooter"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { HStack } from "@maple/views/kit/Stack"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { warmAvatarTone } from "@maple/views/kit/avatar-tone"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { shownTimeSearch } from "../../kit/view-tabs"
import type { SessionListItem } from "./session-row"
import { AppRoute, hrefOf } from "../../route"
import { ListToolbar, ToolbarStat } from "../../kit/ListToolbar"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import {
	engagedCount,
	facetsOf,
	hasMoreOf,
	isCapped,
	isFetchingMore,
	isMoreFailed,
	itemsOf,
	listEndKey,
	nowMsOf,
	type ReplaysListQueries,
	rowsOf,
	STALLED_PAGE_LIMIT,
	stalledPages,
} from "./list-derive"
import { ReplaysListMessage as Msg } from "./list-messages"
import { DEFAULT_PRESET, hasActiveFilters, type Search, selectedTags } from "./list-search"
import { WatchListEnd, SessionsList, SessionsListSkeleton } from "./SessionsList"
import type { VirtualWindow } from "./virtualize"

type H = Html.H<Msg>

export const HeaderStats = (h: H, search: Search, queries: ReplaysListQueries) => {
	const facets = facetsOf(queries)
	// The counts do not know active time, so under that filter they would not describe this list.
	return facets === undefined || search.activeMin !== undefined || search.activeMax !== undefined
		? null
		: h.div.class("hidden items-center gap-3 sm:flex").children(
				ToolbarStat(h, { value: formatNumber(facets.totalSessions), label: "sessions" }),
				facets.liveSessions > 0
					? ToolbarStat(h, {
							value: formatNumber(facets.liveSessions),
							label: "live",
							dot: "ok",
						})
					: null,
			)
}

export const AnalyticsLink = (h: H, search: Search) =>
	LinkButton(
		h,
		{
			variant: "outline",
			size: "sm",
			href: hrefOf(AppRoute.Analytics({ search: shownTimeSearch(search, DEFAULT_PRESET) })),
		},
		[Icon(h, "ChartBarHorizontalIcon"), h.span.class("hidden sm:inline").children("Analytics")],
	).attr("aria-label", "View web analytics")

const TriageChip = (
	h: H,
	options: Readonly<{
		isPressed: boolean
		onClick: Msg
		tone: Tone
		label: string
		count: number | undefined
		tooltip: string
	}>,
) =>
	FilterChip(
		h,
		{
			isPressed: options.isPressed,
			onClick: options.onClick,
			tone: options.tone,
			hasDot: true,
			size: "sm",
			count: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.count), formatNumber)),
		},
		[options.label],
	).attrs(tooltipTrigger(options.tooltip))

/** The URL search and the triage chips. */
export const ReplaysToolbar = (h: H, query: string, search: Search, queries: ReplaysListQueries) => {
	const isWaiting = AsyncResult.isInitial(queries.list) || queries.list.waiting
	const facets = facetsOf(queries)
	const isErrorsOnly = search.hasErrors === true
	const isEngagedOnly = selectedTags(search).includes("engaged")
	// The sticky area pads the page edge, so the toolbar adds no gap under itself.
	return ListToolbar(h, {
		className: "pb-0",
		leading: SearchInput(h, {
			id: "replays-search",
			value: query,
			placeholder: "Search by URL…",
			shortcutFocus: "search",
			onInput: (value) => Msg.ChangedQuery({ value }),
			onClear: Msg.ClickedClearQuery(),
			size: "sm",
			className: cn("max-w-sm", "w-full sm:max-w-sm"),
		}),
		trailing: [
			HStack(h, { gap: "2", wrap: true, className: refreshingClass(isWaiting) })
				.attrs({
					"aria-busy": isWaiting ? "true" : undefined,
					role: "group",
					"aria-label": "Quick filters",
				})
				.children(
					TriageChip(h, {
						isPressed: isErrorsOnly,
						onClick: Msg.ToggledErrorsOnly(),
						tone: "crit",
						label: "With errors",
						count: facets?.errorCount,
						tooltip: isErrorsOnly ? "Show all sessions" : "Show only sessions with errors",
					}),
					TriageChip(h, {
						isPressed: isEngagedOnly,
						onClick: Msg.ToggledEngagedOnly(),
						tone: "ok",
						label: "Engaged",
						count: engagedCount(search, facets),
						tooltip: isEngagedOnly
							? "Show every session type"
							: "Hide bots, bounces, idle tabs and glances",
					}),
				),
		],
	})
}

/** The banner over the list while a user, visitor or group filter is set; no count until the list is read. */
export const ActiveUserFilter = (
	h: H,
	config: Readonly<{
		userId: string
		count: number | null
		label: string
		clearLabel: string
		onClear: Msg
	}>,
) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: "mb-3 rounded-md border border-primary-a3 bg-primary-a1 px-3 py-2",
	}).children(
		h.div
			.class(
				`grid size-8 shrink-0 place-items-center rounded-full ${warmAvatarTone(config.userId)} text-xs font-semibold`,
			)
			.children(initialsFrom(config.userId)),
		h.div.class("min-w-0 flex-1").children(
			HStack(h, { gap: "2", align: "baseline" }).children(
				Typography(h, { size: "xs", tone: "muted" }).children(config.label),
				TruncatedText(h, {
					text: config.userId,
					mono: true,
					tooltip: "none",
					className: typographyClass({ size: "sm", weight: "medium" }),
				}),
			),
			config.count === null
				? null
				: Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
						countLabel(config.count, "session"),
						" loaded",
					),
		),
		IconButton(h, { shape: "pill", variant: "ghost-muted", label: config.clearLabel }, [
			Icon(h, "XmarkIcon"),
		]).on("click", config.onClear),
	)

/** The sentinel, or Load more (also the retry of a failed page), then the cap footer and the loading row. */
const ListFooterParts = (h: H, queries: ReplaysListQueries, items: ReadonlyArray<SessionListItem>) => {
	const list = queries.list
	const isFailed = isMoreFailed(list)
	const isFetching = isFetchingMore(list)
	const hidesSessions = Arr.some(items, (item) => item.kind === "quiet" && !item.expanded)
	// Folded pages barely grow the list, so the sentinel stays in view: stop once pages show nothing.
	const isManual = hidesSessions && stalledPages(list, items) >= STALLED_PAGE_LIMIT
	return [
		hasMoreOf(list)
			? isManual || isFailed
				? ListFooter(h, {
						hasMore: true,
						isFailed,
						isLoading: isFetching,
						onLoadMore: Msg.ClickedLoadMore(),
						children: isFailed ? [h.span.children("Couldn't load more sessions")] : [],
					})
				: h.div
						.key(listEndKey(list))
						.attrs({ "aria-hidden": "true", "data-replays-list-end": "", class: "h-px w-full" })
						.onMount(WatchListEnd().pipe(Mount.map(() => Msg.ReachedListEnd())))
			: null,
		isCapped(list)
			? ListFooter(h, {
					shown: rowsOf(list).length,
					noun: "sessions",
					isCapped: true,
					align: "start",
					className: "px-0",
				})
			: null,
		isFetching ? h.div.class("py-6").children(LoadingMoreRow(h, "Loading more sessions…")) : null,
	]
}

/** Presence as the empty state reads it: loading until the read settles, unknown if it failed. */
const presenceData = (
	presence: ReplaysListQueries["presence"],
): AsyncData.AsyncData<SignalPresences, LoadFailure> =>
	AsyncResult.matchWithError(presence, {
		onInitial: () => AsyncData.Loading(),
		onDefect: (defect) => AsyncData.Failure({ error: toLoadFailure(defect) }),
		onError: (error) => AsyncData.Failure({ error }),
		onSuccess: ({ value }) => AsyncData.Success({ data: value }),
	})

export type ListBodyState = Readonly<{
	search: Search
	expandedRuns: ReadonlyArray<string>
	virtualWindow: VirtualWindow
	timeZone: string
}>

export const ListBody = (h: H, state: ListBodyState, queries: ReplaysListQueries) => {
	const failed = (failure: LoadFailure) =>
		ErrorState(h, {
			failure,
			title: "Couldn't load session replays",
			onRetry: Msg.ClickedRetryList(),
		})
	return AsyncResult.matchWithError(queries.list, {
		onInitial: () => SessionsListSkeleton(h),
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onError: failed,
		onSuccess: () => {
			const nowMs = nowMsOf(queries)
			if (rowsOf(queries.list).length === 0)
				return h.div.class("contents").children(
					SignalEmptyState(h, {
						signal: "sessions",
						presence: presenceOf(presenceData(queries.presence), "sessions"),
						nowMs,
						timeZone: state.timeZone,
						isFiltered: hasActiveFilters(state.search),
						onClearFilters: Msg.ClickedClearFilters(),
					}),
				)
			const items = itemsOf(state.search, queries.list, state.expandedRuns, nowMs)
			return SessionsList(
				h,
				{
					items,
					nowMs,
					timeZone: state.timeZone,
					durationP95: facetsOf(queries)?.durationP95,
					sessionHref: (session) =>
						hrefOf(
							AppRoute.Replay({
								sessionId: session.sessionId,
								search: { t: session.startTime },
							}),
						),
					onToggleRun: (key) => Msg.ToggledRun({ key }),
					onFilterTag: (tag) => Msg.ClickedRowTag({ tag }),
					onFilterGroup: (group) => Msg.ClickedRowGroup({ group }),
				},
				{ window: state.virtualWindow, onWindow: (window) => Msg.ChangedVirtualWindow({ window }) },
				ListFooterParts(h, queries, items),
			)
		},
	})
}
