// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/agent-sessions`: the sessions list. One instance per org; search changes arrive as props. */
import { Component, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import {
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { RangeHistogramEvent } from "@maple/views/kit/filters/RangeHistogram"
import { Array as Arr, Record as Rec, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { detectionKey } from "../../../../page/agent-sessions/kit/detected-models"
import { emptyWindow } from "../../../../page/agent-sessions/kit/virtualize"
import {
	effectiveSearch,
	MAX_RETAINED_SESSIONS,
	sortPatch,
} from "../../../../page/agent-sessions/list/derive"
import type { SessionsPage } from "../../../../page/agent-sessions/list/model"
import { toolSelection } from "../../../../page/kit/tools/model"
import { AppRoute, hrefOf } from "../../../../route"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportRails } from "../../../chrome"
import { FILTER_RAIL } from "../../../outbox"
import { ListAiEvaluators } from "../../../queries/agent-evals"
import {
	DetectAgentModels,
	GetAiSessionDetails,
	GetAiSessionsDistributions,
	ListAiSessions,
	ResolveAgentSessionsWindow,
} from "../../../queries/agent-sessions-list"
import {
	GetAgentFacets,
	GetAiToolBreakdowns,
	GetAiToolTotals,
	ReadAgentPresence,
} from "../../../queries/agent-tools"
import { RefreshAgentSessions } from "../Parts"
import {
	clearedAllFilters,
	draftOf,
	draftsOf,
	parsedDraft,
	RANGE_KEYS,
	rangeOf,
	toggledEvaluation,
	toggledFacet,
	withoutKey,
	withRange,
} from "./list-edits"
import { type ListReads, ListView } from "./ListView"
import {
	CompleteSessionsReloadSpin,
	DebounceSessionsRange,
	DebounceSessionsSearch,
	ListMessage as Msg,
	ListModel,
	ListProps,
	ReadSessionsFilterSections,
	type Search,
} from "./messages"

export const initialListModel = (search: Search): ListModel => ({
	syncedSearch: search,
	searchInput: search.q ?? "",
	searchVersion: 0,
	lastSentQuery: search.q ?? "",
	rangeDrafts: draftsOf(search),
	rangeDraftVersion: 0,
	histogramHover: {},
	histogramDrag: {},
	filterSections: initFilterSections(),
	hasPaintedTable: false,
	listWindow: emptyWindow,
	refreshVersion: 0,
	isReloading: false,
})

/** The search the reads run under: the route's, less what the org's rollout leaves out. */
const readSearch = (props: ListProps) => effectiveSearch(props.search, props.context.hasLlmEvals === true)

type Resolved = ListReads["window"]

const windowArgs = (props: ListProps, window: Resolved) =>
	AsyncResult.isSuccess(window) ? { orgId: props.context.orgId, ...window.value.window } : undefined

const tabArgs = (props: ListProps, window: Resolved) =>
	AsyncResult.isSuccess(window)
		? { orgId: props.context.orgId, selection: toolSelection({}, window.value.tabWindow) }
		: undefined

const ListDef = Html.component({
	name: "AgentSessionsListPage",
	props: ListProps,
	model: ListModel,
	message: Msg,
	queries: {
		window: {
			query: ResolveAgentSessionsWindow,
			args: ({ props, model }) => ({
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		list: {
			query: ListAiSessions,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							search: readSearch(props),
							window: queries.window.value.window,
						}
					: undefined,
		},
		/** The painted rows' details, a page at a time; asked once the table is on screen and settled. */
		details: {
			query: GetAiSessionDetails,
			args: ({ props, model, queries }) =>
				model.hasPaintedTable &&
				AsyncResult.isSuccess(queries.window) &&
				AsyncResult.isSuccess(queries.list) &&
				!queries.list.waiting
					? {
							orgId: props.context.orgId,
							search: readSearch(props),
							window: queries.window.value.window,
							pages: detailPages(queries.list.value.pages),
						}
					: undefined,
		},
		facets: { query: GetAgentFacets, args: ({ props, queries }) => windowArgs(props, queries.window) },
		distributions: {
			query: GetAiSessionsDistributions,
			args: ({ props, queries }) => windowArgs(props, queries.window),
		},
		evaluators: {
			query: ListAiEvaluators,
			args: ({ props, queries }) =>
				props.context.hasLlmEvals === true ? windowArgs(props, queries.window) : undefined,
		},
		tabTotals: { query: GetAiToolTotals, args: ({ props, queries }) => tabArgs(props, queries.window) },
		tabBreakdowns: {
			query: GetAiToolBreakdowns,
			args: ({ props, queries }) => tabArgs(props, queries.window),
		},
		presence: { query: ReadAgentPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		/** The rail's models (its options and the selected ones), as the catalog names them. */
		railModels: {
			query: DetectAgentModels,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.facets)
					? {
							key: detectionKey([
								...Arr.map(queries.facets.value.models, (option) => option.name),
								...(readSearch(props).models ?? []),
							]),
						}
					: undefined,
		},
		rowModels: {
			query: DetectAgentModels,
			args: ({ queries }) =>
				AsyncResult.isSuccess(queries.list)
					? {
							key: detectionKey(
								Arr.flatMap(
									Arr.take(queries.list.value.items, MAX_RETAINED_SESSIONS),
									(row) => row.models,
								),
							),
						}
					: undefined,
		},
	},
})

/** Each list page's rows, as the details read takes them, up to the rows the list keeps. */
const detailPages = (pages: ReadonlyArray<SessionsPage>) =>
	Arr.filter(
		Arr.mapAccum(pages, MAX_RETAINED_SESSIONS, (left, page) => {
			const rows = Arr.take(page.data, left)
			return [
				left - rows.length,
				Arr.map(rows, (row) => ({
					sessionId: row.sessionId,
					startTime: row.startTime,
					endTime: row.endTime,
				})),
			] as const
		})[1],
		(rows) => rows.length > 0,
	)

const searchHref = (search: Search) => hrefOf(AppRoute.AgentSessions({ search }))
const navigate = (search: Search) => Navigate.make({ url: searchHref(search), isReplace: false })

/** A new URL: drafts of changed ranges and an outside query resync; the box never resyncs on its own echo. */
const synced = (model: ListModel, search: Search): ListModel => {
	const previous = model.syncedSearch
	const query = search.q ?? ""
	const changed = Arr.filter(RANGE_KEYS, (range) => {
		const before = rangeOf(previous, range)
		const after = rangeOf(search, range)
		return before.min !== after.min || before.max !== after.max
	})
	const isOutsideQuery = query !== (previous.q ?? "") && query !== model.lastSentQuery
	return {
		...model,
		syncedSearch: search,
		rangeDrafts: {
			...model.rangeDrafts,
			...Rec.fromEntries(
				Arr.map(changed, (range) => {
					const { min, max } = rangeOf(search, range)
					return [range, draftOf(range, min, max)]
				}),
			),
		},
		searchInput: isOutsideQuery ? query : model.searchInput,
		lastSentQuery: isOutsideQuery ? query : model.lastSentQuery,
	}
}

/** A typed range as a search, with the drafts version moved on (and, `canonical`, the fields rewritten). */
const committedRange = (model: ListModel, search: Search, range: ListModelRange, canonical: boolean) => {
	const { min, max } = parsedDraft(range, model.rangeDrafts[range] ?? { min: "", max: "" })
	const current = rangeOf(search, range)
	const next: Partial<ListModel> = {
		rangeDraftVersion: model.rangeDraftVersion + 1,
		rangeDrafts: canonical
			? { ...model.rangeDrafts, [range]: draftOf(range, min, max) }
			: model.rangeDrafts,
	}
	return {
		next,
		search: current.min === min && current.max === max ? undefined : withRange(search, range, min, max),
	}
}

type ListModelRange = Parameters<typeof rangeOf>[1]

/** The next page is there and nothing loads it. */
const canLoadMore = (queries: ListReads) =>
	AsyncResult.isSuccess(queries.list) &&
	!queries.list.waiting &&
	queries.list.value.more._tag === "Available"

export const ListPageNoDeps = ListDef.make({
	init: ($) => $.set(initialListModel($.props.search)).run(ReadSessionsFilterSections()),
	update: {
		ReadRoute: ($, { search }) =>
			searchHref($.model.syncedSearch) === searchHref(search)
				? $.model
				: $.set(synced($.model, search)),
		PaintedTable: ($) => ($.model.hasPaintedTable ? $.model : $.evolve({ hasPaintedTable: true })),
		ChangedListWindow: ($, { window }) => $.evolve({ listWindow: window }),
		ReachedListEnd: ($) => (canLoadMore($.queries) ? $.loadMore("list") : $.model),
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshAgentSessions.make({}))
				.run(CompleteSessionsReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ChangedSearchInput: ($, { value }) => {
			const searchVersion = $.model.searchVersion + 1
			return $.evolve({ searchInput: value, searchVersion }).run(
				DebounceSessionsSearch.make({ version: searchVersion }),
			)
		},
		ElapsedSearchDebounce: ($, { version }) => {
			if (version !== $.model.searchVersion) return $.model
			const trimmed = Str.trim($.model.searchInput)
			const q = trimmed === "" ? undefined : trimmed
			return $.evolve({ lastSentQuery: q ?? "" }).run(navigate({ ...readSearch($.props), q }))
		},
		ToggledErrorsOnly: ($) => {
			const search = readSearch($.props)
			return $.run(navigate({ ...search, hasErrors: search.hasErrors === true ? undefined : true }))
		},
		ClickedSort: ($, { key }) => {
			const search = readSearch($.props)
			return $.run(navigate({ ...search, ...sortPatch(search, key) }))
		},
		ClickedSessionRow: ($, { url }) => $.run(Navigate.make({ url, isReplace: false })),
		ClickedClearFilters: ($) => {
			const search = readSearch($.props)
			return $.run(navigate({ sortBy: search.sortBy, sortDir: search.sortDir }))
		},
		ClickedClearAllFilters: ($) => $.run(navigate(clearedAllFilters(readSearch($.props)))),
		ToggledFacetOption: ($, { facet, name }) =>
			$.run(navigate(toggledFacet(readSearch($.props), facet, name))),
		ToggledEvaluation: ($, { key }) => $.run(navigate(toggledEvaluation(readSearch($.props), key))),
		ToggledGrouped: ($) => {
			const search = readSearch($.props)
			return $.run(navigate({ ...search, grouped: search.grouped === true ? undefined : true }))
		},
		ChangedRangeDraft: ($, { range, min, max }) => {
			const rangeDraftVersion = $.model.rangeDraftVersion + 1
			return $.evolve({
				rangeDrafts: { ...$.model.rangeDrafts, [range]: { min, max } },
				rangeDraftVersion,
			}).run(DebounceSessionsRange.make({ range, version: rangeDraftVersion }))
		},
		ElapsedRangeDebounce: ($, { range, version }) => {
			if (version !== $.model.rangeDraftVersion) return $.model
			const { next, search } = committedRange($.model, readSearch($.props), range, false)
			return search === undefined ? $.evolve(next) : $.evolve(next).run(navigate(search))
		},
		CommittedRangeDraft: ($, { range }) => {
			const { next, search } = committedRange($.model, readSearch($.props), range, true)
			return search === undefined ? $.evolve(next) : $.evolve(next).run(navigate(search))
		},
		AppliedRange: ($, { range, min, max }) =>
			$.evolve({
				rangeDraftVersion: $.model.rangeDraftVersion + 1,
				rangeDrafts: { ...$.model.rangeDrafts, [range]: draftOf(range, min, max) },
			}).run(navigate(withRange(readSearch($.props), range, min, max))),
		GotHistogramEvent: ($, { range, event }) =>
			RangeHistogramEvent.match(event, {
				PointedHistogramBar: ({ index, dragStart }) =>
					$.evolve({
						histogramHover: { ...$.model.histogramHover, [range]: index },
						histogramDrag:
							dragStart === undefined
								? withoutKey($.model.histogramDrag, range)
								: { ...$.model.histogramDrag, [range]: dragStart },
					}),
				LeftHistogram: () => $.evolve({ histogramHover: withoutKey($.model.histogramHover, range) }),
				SelectedHistogramRange: ({ min, max }) =>
					$.evolve({
						histogramDrag: withoutKey($.model.histogramDrag, range),
						rangeDraftVersion: $.model.rangeDraftVersion + 1,
						rangeDrafts: { ...$.model.rangeDrafts, [range]: draftOf(range, min, max) },
					}).run(navigate(withRange(readSearch($.props), range, min, max))),
			}),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		Subscription.make("agent-sessions-route", searchHref($.props.search), () =>
			Stream.make(Msg.ReadRoute({ search: $.props.search })),
		),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => ListView(h, model, h.props, h.queries),
})

/** The page's view on a fixed Model, for the parity baselines; `queries` replaces reads a server render cannot reach. */
export const listProbe = (model: ListModel, queries: Partial<ListReads> = {}) =>
	ListDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) =>
			ListView(h, current, h.props, {
				window: h.queries.window,
				list: queries.list ?? h.queries.list,
				details: h.queries.details,
				facets: h.queries.facets,
				distributions: h.queries.distributions,
				evaluators: h.queries.evaluators,
				tabTotals: h.queries.tabTotals,
				tabBreakdowns: h.queries.tabBreakdowns,
				presence: h.queries.presence,
				railModels: h.queries.railModels,
				rowModels: h.queries.rowModels,
			}),
	})

export const listDataLayers = [
	ResolveAgentSessionsWindow.layer,
	ListAiSessions.layer,
	GetAiSessionDetails.layer,
	GetAgentFacets.layer,
	GetAiSessionsDistributions.layer,
	ListAiEvaluators.layer,
	GetAiToolTotals.layer,
	GetAiToolBreakdowns.layer,
	ReadAgentPresence.layer,
	DetectAgentModels.layer,
	RefreshAgentSessions.layer,
] as const

export const ListPage = ListPageNoDeps.pipe(Component.provide([...listDataLayers, ...appRequestsLayer]))
