// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/replays`: recorded sessions. One instance per org; search changes arrive as props. */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import {
	FilterSectionsModel,
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { RangeHistogramEvent } from "@maple/views/kit/filters/RangeHistogram"
import { HStack } from "@maple/views/kit/Stack"
import { parseRange } from "@maple/views/kit/filters/range-format"
import { Number as Num, Array as Arr, Record as Rec, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { emptyWindow, VirtualWindow } from "./virtualize"
import { PRESET_VALUES } from "../../kit/time-controls"
import { AppRoute, hrefOf } from "../../route"
import { ReplaysSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../app-requests"
import { reportRails } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { FILTER_RAIL } from "../../outbox"
import { GetReplaysFacets, ListReplays, ResolveReplaysWindow } from "../../queries/replays-list"
import { ReadSignalPresence } from "../../queries/users"
import { FiltersRail } from "./FiltersRail"
import { hasMoreOf, type ReplaysListQueries, rowsOf } from "./list-derive"
import {
	CompleteReplaysReloadSpin,
	DebounceReplaysDraft,
	DebounceReplaysQuery,
	ReadReplaysFilterSections,
	RefreshReplays,
	ReplaysListMessage as Msg,
} from "./list-messages"
import {
	addedRowTag,
	clearedFilters,
	clearedSidebar,
	DEFAULT_PRESET,
	draftOf,
	type Range,
	type Search,
	textValue,
	toggledEngaged,
	toggledFacet,
	toggledTag,
	withRange,
} from "./list-search"
import { ActiveUserFilter, AnalyticsLink, HeaderStats, ListBody, ReplaysToolbar } from "./ListView"

export const ReplaysListProps = nativePageProps({ search: ReplaysSearch })
export type ReplaysListProps = typeof ReplaysListProps.Type

const Draft = Schema.Struct({ min: Schema.String, max: Schema.String })

export const ReplaysListModel = Schema.Struct({
	/** The search the inputs below were last synced to, so a new URL resyncs only what changed. */
	syncedSearch: ReplaysSearch,
	/** The toolbar search: what is typed, and the debounce run that may still commit it. */
	query: Schema.String,
	queryGeneration: Schema.Number,
	/** The sidebar's identity inputs; each commits on Enter. */
	userText: Schema.String,
	userIdText: Schema.String,
	durationDraft: Draft,
	activeDraft: Draft,
	/** The hovered histogram bar per range, for its readout. */
	histogramHover: Schema.Record(Schema.String, Schema.Number),
	draftVersion: Schema.Number,
	/** Folded low-signal runs the reader opened, by their first session id. */
	expandedRuns: Schema.Array(Schema.String),
	/** The virtualizer's window over the rows, as the list Mount reports it. */
	virtualWindow: VirtualWindow,
	filterSections: FilterSectionsModel,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type ReplaysListModel = typeof ReplaysListModel.Type

export const initialReplaysListModel = (search: Search): ReplaysListModel => ({
	syncedSearch: search,
	query: search.q ?? "",
	queryGeneration: 0,
	userText: search.user ?? "",
	userIdText: search.userId ?? "",
	durationDraft: draftOf(search.durationMin, search.durationMax),
	activeDraft: draftOf(search.activeMin, search.activeMax),
	histogramHover: {},
	draftVersion: 0,
	expandedRuns: [],
	virtualWindow: emptyWindow,
	filterSections: initFilterSections(),
	refreshVersion: 0,
	isReloading: false,
})

const ReplaysListDef = Html.component({
	name: "ReplaysListPage",
	props: ReplaysListProps,
	model: ReplaysListModel,
	message: Msg,
	queries: {
		window: {
			query: ResolveReplaysWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		list: {
			query: ListReplays,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							search: props.search,
							window: queries.window.value.window,
						}
					: undefined,
		},
		facets: {
			query: GetReplaysFacets,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							search: props.search,
							window: queries.window.value.window,
						}
					: undefined,
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type H = Html.H<Msg>
const searchHref = (search: Search) => hrefOf(AppRoute.Replays({ search }))
const navigate = (search: Search) => Navigate.make({ url: searchHref(search), isReplace: false })

/** The page's view for its Model, props and reads: the probe and the page share it. */
export const ReplaysListView = (
	h: H,
	model: ReplaysListModel,
	props: ReplaysListProps,
	queries: ReplaysListQueries,
) => {
	const search = props.search
	const rowCount = rowsOf(queries.list).length
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value.window : null
	const banner = (value: string | undefined, label: string, clearLabel: string, onClear: Msg) =>
		value !== undefined && value !== ""
			? ActiveUserFilter(h, { userId: value, count: rowCount, label, clearLabel, onClear })
			: null
	return DashboardPage(
		h,
		{
			title: "Replays",
			description: "Recorded browser sessions, with the errors and requests each one hit.",
			filters: FiltersRail(
				h,
				{
					search,
					sections: model.filterSections,
					userText: model.userText,
					userIdText: model.userIdText,
					durationDraft: model.durationDraft,
					activeDraft: model.activeDraft,
					histogramHover: model.histogramHover,
				},
				queries,
			),
			actions: HStack(h, { gap: "2", wrap: true }).children(
				HStack(h, { gap: "2", wrap: true }).children(
					HeaderStats(h, queries),
					AnalyticsLink(h, search),
				),
				TimeControls(h, {
					search,
					defaultPreset: DEFAULT_PRESET,
					window,
					onReset: Msg.ClickedResetTimeRange(),
					onReload: Msg.ClickedReload(),
					isReloading: model.isReloading,
					trigger: (label) =>
						TimeRangePicker(h, {
							props: {
								id: "replays-time-range",
								label,
								selectedPreset:
									search.timePreset ??
									(search.startTime === undefined ? DEFAULT_PRESET : undefined),
								presets: PRESET_VALUES,
							},
							onEmit: (event) =>
								TimeRangePickerEvents.match(event, {
									PickedRange: ({ patch }) => Msg.PickedTimeRange({ patch }),
									RejectedRange: () => undefined,
								}),
						}),
				}),
			),
			sticky: ReplaysToolbar(h, model.query, search, queries),
			rails: railSheetsOf(props, Msg.ClosedRailSheet()),
		},
		[
			banner(search.userId, "Sessions from", "Clear user filter", Msg.ClickedClearUserId()),
			banner(
				search.visitorId,
				"Sessions from visitor",
				"Clear visitor filter",
				Msg.ClickedClearVisitor(),
			),
			banner(search.groupId, "Sessions from group", "Clear group filter", Msg.ClickedClearGroupId()),
			ListBody(
				h,
				{
					search,
					expandedRuns: model.expandedRuns,
					virtualWindow: model.virtualWindow,
					timeZone: props.context.timeZone,
				},
				queries,
			),
		],
	)
}

/** A new URL: inputs keyed on a changed value (the text filters, the ranges, the search) resync. */
const synced = (model: ReplaysListModel, search: Search): ReplaysListModel => {
	const previous = model.syncedSearch
	return {
		...model,
		syncedSearch: search,
		query: textValue(model.query) === search.q ? model.query : (search.q ?? ""),
		userText: previous.user === search.user ? model.userText : (search.user ?? ""),
		userIdText: previous.userId === search.userId ? model.userIdText : (search.userId ?? ""),
		durationDraft:
			previous.durationMin === search.durationMin && previous.durationMax === search.durationMax
				? model.durationDraft
				: draftOf(search.durationMin, search.durationMax),
		activeDraft:
			previous.activeMin === search.activeMin && previous.activeMax === search.activeMax
				? model.activeDraft
				: draftOf(search.activeMin, search.activeMax),
	}
}

const draftOfRange = (model: ReplaysListModel, range: Range) =>
	range === "duration" ? model.durationDraft : model.activeDraft

/** A typed range as a search; on blur and Enter the fields are rewritten in canonical form. */
const committedDraft = (model: ReplaysListModel, search: Search, range: Range) => {
	const draft = draftOfRange(model, range)
	return withRange(search, range, parseRange(draft.min, "s"), parseRange(draft.max, "s"))
}

/** The next page is there and nothing loads it: the sentinel asks then; Load more also retries a failed one. */
const canLoadMore = (queries: ReplaysListQueries, isRetry: boolean) =>
	AsyncResult.isSuccess(queries.list) &&
	!queries.list.waiting &&
	hasMoreOf(queries.list) &&
	(queries.list.value.more._tag === "Available" || (isRetry && queries.list.value.more._tag === "Failed"))

export const ReplaysListPageNoDeps = ReplaysListDef.make({
	init: ($) => $.set(initialReplaysListModel($.props.search)).run(ReadReplaysFilterSections()),
	update: {
		ReadRoute: ($, { search }) =>
			searchHref($.model.syncedSearch) === searchHref(search)
				? $.model
				: $.set(synced($.model, search)),
		// A failed page waits for its retry (Load more), not for the sentinel.
		ReachedListEnd: ($) => (canLoadMore($.queries, false) ? $.loadMore("list") : $.model),
		ChangedVirtualWindow: ($, { window }) => $.evolve({ virtualWindow: window }),
		ClickedLoadMore: ($) => (canLoadMore($.queries, true) ? $.loadMore("list") : $.model),
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshReplays.make({}))
				.run(CompleteReplaysReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigate({
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_PRESET,
				}),
			),
		PickedTimeRange: ($, { patch }) => $.run(navigate({ ...$.props.search, ...patch })),
		ClickedRetryList: ($) => $.run(RefreshReplays.make({})),
		ChangedQuery: ($, { value }) => {
			const queryGeneration = Num.increment($.model.queryGeneration)
			return $.evolve({ query: value, queryGeneration }).run(
				DebounceReplaysQuery.make({ generation: queryGeneration }),
			)
		},
		ClickedClearQuery: ($) => {
			const queryGeneration = Num.increment($.model.queryGeneration)
			return $.evolve({ query: "", queryGeneration }).run(
				DebounceReplaysQuery.make({ generation: queryGeneration }),
			)
		},
		CompletedQueryDebounce: ($, { generation }) => {
			if (generation !== $.model.queryGeneration) return $.model
			const q = textValue($.model.query)
			return q === $.props.search.q ? $.model : $.run(navigate({ ...$.props.search, q }))
		},
		ToggledErrorsOnly: ($) =>
			$.run(
				navigate({
					...$.props.search,
					hasErrors: $.props.search.hasErrors === true ? undefined : true,
				}),
			),
		ToggledEngagedOnly: ($) => $.run(navigate(toggledEngaged($.props.search))),
		ToggledTag: ($, { tag }) => $.run(navigate(toggledTag($.props.search, tag))),
		ToggledFacetOption: ($, { facet, name }) =>
			$.run(navigate(toggledFacet($.props.search, facet, name))),
		ChangedRangeDraft: ($, { range, min, max }) => {
			const draftVersion = Num.increment($.model.draftVersion)
			return $.evolve({
				...(range === "duration" ? { durationDraft: { min, max } } : { activeDraft: { min, max } }),
				draftVersion,
			}).run(DebounceReplaysDraft.make({ version: draftVersion }))
		},
		// The pause commits what is typed as it is; the duration range first, then the active one.
		CompletedDraftDebounce: ($, { version }) => {
			if (version !== $.model.draftVersion) return $.model
			const search = $.props.search
			const duration = committedDraft($.model, search, "duration")
			if (searchHref(duration) !== searchHref(search)) return $.run(navigate(duration))
			const active = committedDraft($.model, search, "active")
			return searchHref(active) === searchHref(search) ? $.model : $.run(navigate(active))
		},
		CommittedRangeDraft: ($, { range }) => {
			const search = $.props.search
			const committed = committedDraft($.model, search, range)
			const canonical = draftOf(
				range === "duration" ? committed.durationMin : committed.activeMin,
				range === "duration" ? committed.durationMax : committed.activeMax,
			)
			const next = $.evolve({
				draftVersion: Num.increment($.model.draftVersion),
				...(range === "duration" ? { durationDraft: canonical } : { activeDraft: canonical }),
			})
			return searchHref(committed) === searchHref(search) ? next : next.run(navigate(committed))
		},
		AppliedRange: ($, { range, min, max }) =>
			$.evolve({ draftVersion: Num.increment($.model.draftVersion) }).run(
				navigate(withRange($.props.search, range, min, max)),
			),
		GotHistogramEvent: ($, { range, event }) =>
			RangeHistogramEvent.match(event, {
				PointedHistogramBar: ({ index }) =>
					$.evolve({ histogramHover: { ...$.model.histogramHover, [range]: index } }),
				LeftHistogram: () =>
					$.evolve({
						histogramHover: Rec.fromEntries(
							Arr.filter(Rec.toEntries($.model.histogramHover), ([key]) => key !== range),
						),
					}),
				SelectedHistogramRange: ({ min, max }) =>
					$.evolve({ draftVersion: Num.increment($.model.draftVersion) }).run(
						navigate(withRange($.props.search, range, min, max)),
					),
			}),
		ChangedUserText: ($, { value }) => $.evolve({ userText: value }),
		ChangedUserIdText: ($, { value }) => $.evolve({ userIdText: value }),
		SubmittedUser: ($) => $.run(navigate({ ...$.props.search, user: textValue($.model.userText) })),
		SubmittedUserId: ($) => $.run(navigate({ ...$.props.search, userId: textValue($.model.userIdText) })),
		ClickedClearUser: ($) => $.run(navigate({ ...$.props.search, user: undefined })),
		ClickedClearUserId: ($) => $.run(navigate({ ...$.props.search, userId: undefined })),
		ClickedClearVisitor: ($) => $.run(navigate({ ...$.props.search, visitorId: undefined })),
		ClickedClearGroupId: ($) => $.run(navigate({ ...$.props.search, groupId: undefined })),
		ClickedClearSidebarFilters: ($) => $.run(navigate(clearedSidebar($.props.search))),
		ClickedClearFilters: ($) => $.run(navigate(clearedFilters($.props.search))),
		ClickedSession: ($, { sessionId, startTime }) =>
			$.run(
				Navigate.make({
					url: hrefOf(AppRoute.Replay({ sessionId, search: { t: startTime } })),
					isReplace: false,
				}),
			),
		ToggledRun: ($, { key }) =>
			$.evolve({
				expandedRuns: Arr.contains($.model.expandedRuns, key)
					? Arr.filter($.model.expandedRuns, (other) => other !== key)
					: [...$.model.expandedRuns, key],
			}),
		ClickedRowTag: ($, { tag }) => $.run(navigate(addedRowTag($.props.search, tag))),
		ClickedRowGroup: ($, { group }) => $.run(navigate({ ...$.props.search, group })),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		Subscription.make("replays-route", searchHref($.props.search), () =>
			Stream.make(Msg.ReadRoute({ search: $.props.search })),
		),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => ReplaysListView(h, model, h.props, h.queries),
})

/** The page's view on a fixed Model, for the parity baselines; `queries` replaces reads a server render cannot reach. */
export const replaysListProbe = (model: ReplaysListModel, queries: Partial<ReplaysListQueries> = {}) =>
	ReplaysListDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) =>
			ReplaysListView(h, current, h.props, {
				window: queries.window ?? h.queries.window,
				list: queries.list ?? h.queries.list,
				facets: queries.facets ?? h.queries.facets,
				presence: queries.presence ?? h.queries.presence,
			}),
	})

export const replaysListDataLayers = [
	ResolveReplaysWindow.layer,
	ListReplays.layer,
	GetReplaysFacets.layer,
	ReadSignalPresence.layer,
	RefreshReplays.layer,
] as const

export const ReplaysListPage = ReplaysListPageNoDeps.pipe(
	Component.provide([...replaysListDataLayers, ...appRequestsLayer]),
)
