// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/sessions` in Maple Local: browser sessions as cards over a filter rail, with Local's range,
 * Refresh and setup guide. Its Model, messages and reads are in `def.ts`.
 */
import { Component } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import {
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Command } from "@effect/ui"
import { Array as Arr, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDEST_RANGE } from "../../../lib/time"
import { isLocalSessionLive } from "../../../lib/session-liveness"
import { filtersOf } from "../../../page/sessions/fetch"
import { hrefFor } from "../../../route"
import { hasNewDataSince, type NativePageProps, presenceOf, rangeOf } from "../../context"
import { PageShell } from "../../kit/PageShell"
import { LocalSignalEmptyState } from "../../kit/SignalEmptyState"
import {
	RefreshButton,
	TimeRangeSelect,
	Toolbar,
	ToolbarSearch,
	ToolbarStat,
	ToolbarStats,
} from "../../kit/Toolbar"
import {
	localRequestsLayer,
	Navigate,
	onRefreshRequested,
	RefetchedInPlace,
	RememberRange,
	RequestPresence,
} from "../../outbox"
import {
	CompleteSessionsReloadSpin,
	hashSearchOf,
	LocalSessionsDef,
	type LocalSessionsModel,
	LocalSessionsMessage,
	localSessionsDataLayers,
	paramsHash,
	RefreshSessions,
	searchParamsOf,
	WaitSessionsSearch,
} from "./def"
import { SessionCard, SessionsRail } from "./view-parts"

type Queries = Parameters<Parameters<typeof LocalSessionsDef.view>[0]>[0]["queries"]
type H = Html.H<LocalSessionsMessage>

const SIDEBAR_FILTERS = { service: null, browser: null, device: null, errors: null }

/** The search box's text: what is typed, unless the hash's `q` moved since. */
export const searchTextOf = (model: LocalSessionsModel, props: NativePageProps): string => {
	const q = hashSearchOf(props)
	return q === model.searchSent ? model.searchText : q
}

const Content = (h: H, props: NativePageProps, queries: Queries) => {
	const query = searchParamsOf(props)
	const filters = filtersOf(query)
	const list = queries.list
	const nowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	if (AsyncResult.isInitial(list) || (list.waiting && !AsyncResult.isSuccess(list)))
		return SkeletonList(h, { rows: 6, gap: "2", className: "p-4", rowClassName: "h-[68px] rounded-md" })
	if (AsyncResult.isFailure(list))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(list), () => toLoadFailure(list.cause)),
			title: "Couldn't load sessions",
			onRetry: LocalSessionsMessage.ClickedRefresh(),
		})
	const sessions = list.value.items
	if (sessions.length === 0)
		return LocalSignalEmptyState(h, {
			signal: "sessions",
			isFiltered:
				filters.service !== undefined ||
				filters.browser !== undefined ||
				filters.device !== undefined ||
				filters.errorsOnly ||
				filters.search !== undefined,
			onClearFilters: LocalSessionsMessage.ClickedClearAllFilters(),
			range: rangeOf(props.context),
			onWidenRange: LocalSessionsMessage.ClickedWidenRange(),
			presence: presenceOf(props.context, "sessions"),
			nowMs: props.context.presenceNowMs,
			timeZone: props.context.timeFormat.timeZone,
			guide: { id: "sessions-empty", endpoint: props.context.env.otlpEndpoint },
		})
	const more = list.value.more._tag
	return h.div.class(cn("p-4", list.waiting && "opacity-60 transition-opacity")).children(
		VStack(h, { gap: "2" }).children(
			Arr.map(sessions, (session) =>
				SessionCard(
					h,
					session,
					hrefFor(`/sessions/${encodeURIComponent(session.sessionId)}`, query),
					nowMs,
					props.context.timeFormat,
				).key(session.sessionId),
			),
		),
		ListFooter(h, {
			hasMore: more === "Available" || more === "Loading",
			isLoading: more === "Loading",
			onLoadMore: LocalSessionsMessage.ClickedLoadMore(),
			className: "pb-0",
		}),
	)
}

export const LocalSessionsView = (
	h: H,
	model: LocalSessionsModel,
	props: NativePageProps,
	queries: Queries,
) => {
	const filters = filtersOf(searchParamsOf(props))
	const activeFilterCount = Arr.filter(
		[filters.service, filters.browser, filters.device, filters.errorsOnly],
		Boolean,
	).length
	const sessions = AsyncResult.isSuccess(queries.list) ? queries.list.value.items : []
	const hasNextPage = AsyncResult.isSuccess(queries.list) && queries.list.value.more._tag !== "End"
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
	const nowMs = window?.nowMs ?? 0
	return PageShell(
		h,
		{
			sidebar: SessionsRail(h, queries.facets, model.sections, filters, activeFilterCount > 0),
			toolbar: Toolbar(h).children(
				ToolbarSearch(h, {
					id: "sessions-search",
					value: searchTextOf(model, props),
					placeholder: "Search by URL…",
					onInput: (text) => LocalSessionsMessage.ChangedSearch({ text }),
					onClear: LocalSessionsMessage.ClickedClearSearch(),
					className: "min-w-48 flex-1",
				}),
				ToolbarStats(h, "shrink-0").children(
					ToolbarStat(h, { value: sessions.length, label: hasNextPage ? "sessions+" : "sessions" }),
					ToolbarStat(h, {
						value: Arr.filter(sessions, (session) => isLocalSessionLive(session, nowMs)).length,
						label: "active",
						hasDot: true,
					}),
					RefreshButton(h, {
						isSpinning: model.isReloading,
						hasNewData: hasNewDataSince(props.context, window?.nowMs ?? 0),
						onRefresh: LocalSessionsMessage.ClickedRefresh(),
					}),
					TimeRangeSelect(h, rangeOf(props.context), (range) =>
						LocalSessionsMessage.ChangedRange({ range }),
					),
				),
			),
			activeFilterCount,
			isFilterDrawerOpen: model.isFilterDrawerOpen,
			onOpenFilters: LocalSessionsMessage.ClickedOpenFilters(),
			onCloseFilters: LocalSessionsMessage.ClosedFilters(),
		},
		Content(h, props, queries),
	)
}

const replace = (hash: string) => Navigate.make({ hash, isReplace: true })

const typed = (model: LocalSessionsModel, props: NativePageProps, text: string) => {
	const searchVersion = model.searchVersion + 1
	return {
		next: { searchText: text, searchSent: hashSearchOf(props), searchVersion },
		wait: WaitSessionsSearch.make({ version: searchVersion }),
	}
}

const ReadSessionsSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => LocalSessionsMessage.ReadRememberedSections({ remembered })),
	)

export const initialLocalSessionsModel = (props: NativePageProps): LocalSessionsModel => ({
	searchText: hashSearchOf(props),
	searchSent: hashSearchOf(props),
	searchVersion: 0,
	refreshVersion: 0,
	isReloading: false,
	sections: initFilterSections(),
	isFilterDrawerOpen: false,
})

export const LocalSessionsPageNoDeps = LocalSessionsDef.make({
	init: ($) => $.set(initialLocalSessionsModel($.props)).run(ReadSessionsSections()),
	update: {
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshSessions.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteSessionsReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ChangedRange: ($, { range }) =>
			$.run(RememberRange.make({ range, hash: paramsHash($.props, { range }) })),
		ClickedWidenRange: ($) =>
			$.run(
				RememberRange.make({
					range: WIDEST_RANGE,
					hash: paramsHash($.props, { range: WIDEST_RANGE }),
				}),
			),
		ChangedSearch: ($, { text }) => {
			const { next, wait } = typed($.model, $.props, text)
			return $.evolve(next).run(wait)
		},
		ClickedClearSearch: ($) => {
			const { next, wait } = typed($.model, $.props, "")
			return $.evolve(next).run(wait)
		},
		ElapsedSearchDebounce: ($, { version }) => {
			if (version !== $.model.searchVersion) return $.model
			const trimmed = Str.trim($.model.searchText)
			return $.evolve({ searchSent: trimmed }).run(
				replace(paramsHash($.props, { q: trimmed === "" ? null : trimmed })),
			)
		},
		ToggledErrorsOnly: ($) =>
			$.run(
				replace(
					paramsHash($.props, {
						errors: filtersOf(searchParamsOf($.props)).errorsOnly ? null : "1",
					}),
				),
			),
		ToggledFacetOption: ($, { param, name }) =>
			$.run(
				replace(
					paramsHash($.props, {
						[param]: searchParamsOf($.props).get(param) === name ? null : name,
					}),
				),
			),
		ClickedClearFilters: ($) => $.run(replace(paramsHash($.props, SIDEBAR_FILTERS))),
		ClickedClearAllFilters: ($) => $.run(replace(paramsHash($.props, { ...SIDEBAR_FILTERS, q: null }))),
		ClickedLoadMore: ($) => $.loadMore("list"),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.sections, message)
			return $.evolve({ sections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ sections: withRemembered($.model.sections, remembered) }),
		ClickedOpenFilters: ($) => $.evolve({ isFilterDrawerOpen: true }),
		ClosedFilters: ($) => $.evolve({ isFilterDrawerOpen: false }),
		SettledEmpty: ($) => $.run(RequestPresence.make({})),
	},
	// The stale-data notice's Try again refetches as Refresh does.
	subscriptions: () => [onRefreshRequested(LocalSessionsMessage.ClickedRefresh())],
	view: (h, model) => LocalSessionsView(h, model, h.props, h.queries),
})

export const LocalSessionsPage = LocalSessionsPageNoDeps.pipe(
	Component.provide([...localSessionsDataLayers, ...localRequestsLayer]),
)
