/**
 * `/traces` in Maple Local: traces in the window as a paged table over a facet rail. Its Model,
 * messages and reads are in `def.ts`; the rows and toolbar in `TraceListParts.ts`, the rail in
 * `TracesRail.ts`.
 */
import { Command, Component, Subscription } from "effect/ui"
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import {
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { parseRange } from "@maple/views/kit/filters/range-format"
import { Number as Num, Array as Arr, Option, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDEST_RANGE } from "../../lib/time"
import { hasNewDataSince, type NativePageProps, presenceOf, rangeOf } from "../../context"
import { PageShell } from "../../kit/PageShell"
import { LocalSignalEmptyState } from "../../kit/SignalEmptyState"
import {
	localRequestsLayer,
	onRefreshRequested,
	RefetchedInPlace,
	RememberRange,
	RequestPresence,
} from "../../requests"
import {
	CompleteTracesReloadSpin,
	durationDraftOf,
	durationDraftShown,
	durationKey,
	LocalTracesDef,
	type LocalTracesModel,
	LocalTracesMessage,
	localTracesDataLayers,
	paramsHash,
	RefreshTraces,
	searchParamsOf,
	traceFiltersOf,
	tracesArgsOf,
	WaitTracesDuration,
	WaitTracesSearch,
} from "./def"
import { activeFilterCount, clearedFilters, filtersOf, type TraceFilters } from "./filters"
import { TracesToolbar, TraceTableRow } from "./TraceListParts"
import { TracesRail } from "./TracesRail"
import {
	initialSearch,
	replaceHash as replace,
	searchSubscription,
	searchTextOf,
	settledSearch,
} from "../page-helpers"

type Queries = Parameters<Parameters<typeof LocalTracesDef.view>[0]>[0]["queries"]
type H = Html.H<LocalTracesMessage>

const SKELETON_COLUMNS = [
	{ header: "Trace", headClassName: "w-[40%]", skeleton: "w-56" },
	{ header: "Services", skeleton: "w-40" },
	{ header: "Duration", headClassName: "text-right", skeleton: "ml-auto w-14" },
	{ header: "Spans", headClassName: "text-right", skeleton: "ml-auto w-8" },
	{ header: "Status", skeleton: "w-10" },
	{ header: "Started", headClassName: "text-right", skeleton: "ml-auto w-16" },
]

const Content = (h: H, props: NativePageProps, queries: Queries, filters: TraceFilters, count: number) => {
	const list = queries.list
	if (AsyncResult.isInitial(list) || (list.waiting && !AsyncResult.isSuccess(list)))
		return TableSkeleton(h, { className: "rounded-none border-0", rows: 12, columns: SKELETON_COLUMNS })
	if (AsyncResult.isFailure(list))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(list), () => toLoadFailure(list.cause)),
			title: "Couldn't load traces",
			onRetry: LocalTracesMessage.ClickedRefresh(),
		})
	const rows = list.value.items
	if (rows.length === 0)
		return LocalSignalEmptyState(h, {
			signal: "traces",
			isFiltered: count > 0 || filters.search !== undefined,
			onClearFilters: LocalTracesMessage.ClickedClearFilters(),
			range: rangeOf(props.context),
			onWidenRange: LocalTracesMessage.ClickedWidenRange(),
			presence: presenceOf(props.context, "traces"),
			nowMs: props.context.presenceNowMs,
			timeZone: props.context.timeFormat.timeZone,
			guide: { id: "traces-empty", endpoint: props.context.env.otlpEndpoint },
		})
	const more = list.value.more._tag
	const nowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	const query = searchParamsOf(props)
	return h.div.class(refreshingClass(list.waiting && more !== "Loading")).children(
		Table(h).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Trace"], "w-[40%]"),
					TableHead(h, ["Services"]),
					TableHead(h, ["Duration"], "text-right"),
					TableHead(h, ["Spans"], "text-right"),
					TableHead(h, ["Status"]),
					TableHead(h, ["Started"], "text-right"),
				),
			),
			TableBody(h).children(
				Arr.map(rows, (row) => TraceTableRow(h, row, query, nowMs, props.context.timeFormat)),
			),
		),
		ListFooter(h, {
			hasMore: more !== "End",
			isFailed: more === "Failed",
			isLoading: more === "Loading",
			onLoadMore: LocalTracesMessage.ClickedLoadMore(),
			children: more === "Failed" ? [h.span.children("Couldn't load more traces")] : [],
		}),
	)
}

export const LocalTracesView = (h: H, model: LocalTracesModel, props: NativePageProps, queries: Queries) => {
	const query = searchParamsOf(props)
	const filters = filtersOf(query)
	const count = activeFilterCount(query)
	const list = queries.list
	const rows = AsyncResult.isSuccess(list) ? list.value.items : []
	const hasNextPage = AsyncResult.isSuccess(list) && list.value.more._tag !== "End"
	const windowNowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	const facetsResult = queries.facets
	const facetsFailure =
		AsyncResult.isFailure(facetsResult) && Option.isNone(AsyncResult.value(facetsResult))
			? Option.getOrElse(AsyncResult.error(facetsResult), () => toLoadFailure(facetsResult.cause))
			: null
	return PageShell(
		h,
		{
			sidebar: TracesRail(h, model, {
				filters,
				facets: Option.getOrNull(AsyncResult.value(queries.facets)),
				facetsFailure,
				isWaiting: queries.facets.waiting,
				activeFilterCount: count,
				durationDraft: durationDraftShown(model, props),
			}),
			toolbar: TracesToolbar(h, filters, {
				searchText: searchTextOf(model, props),
				isReloading: model.isReloading,
				rowCount: rows.length,
				hasNextPage,
				range: rangeOf(props.context),
				hasNewData: hasNewDataSince(props.context, windowNowMs),
			}),
			activeFilterCount: count,
			isFilterDrawerOpen: model.isFilterDrawerOpen,
			onOpenFilters: LocalTracesMessage.ClickedOpenFilters(),
			onCloseFilters: LocalTracesMessage.ClosedFilters(),
		},
		Content(h, props, queries, filters, count),
	)
}

/** A reversed pair is a typo, so it is swapped; values are rounded. */
const committedRange = (min: number | undefined, max: number | undefined) => {
	const [low, high] = min !== undefined && max !== undefined && min > max ? [max, min] : [min, max]
	return {
		minDurationMs: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(low), (low) => Num.round(low, 0)),
		),
		maxDurationMs: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(high), (high) => Num.round(high, 0)),
		),
	}
}

const durationParams = (range: ReturnType<typeof committedRange>) => ({
	minDur: range.minDurationMs === undefined ? null : String(range.minDurationMs),
	maxDur: range.maxDurationMs === undefined ? null : String(range.maxDurationMs),
})

const typed = (model: LocalTracesModel, text: string) => {
	const searchVersion = Num.increment(model.searchVersion)
	return {
		next: { searchText: text, searchVersion },
		wait: WaitTracesSearch.make({ version: searchVersion }),
	}
}

const ReadTracesSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => LocalTracesMessage.ReadRememberedSections({ remembered })),
	)

export const initialLocalTracesModel = (props: NativePageProps): LocalTracesModel => {
	const filters = traceFiltersOf(props)
	return {
		...initialSearch(props),
		durationDraft: durationDraftOf(filters),
		durationFor: durationKey(filters),
		durationVersion: 0,
		refreshVersion: 0,
		isReloading: false,
		sections: initFilterSections(),
		isFilterDrawerOpen: false,
	}
}

/** A settled empty list asks the root for the traces presence, once per filtered window. */
const emptyListSubscription = (props: NativePageProps, queries: Queries | undefined) => {
	if (queries === undefined || !AsyncResult.isSuccess(queries.list) || queries.list.waiting)
		return undefined
	if (queries.list.value.items.length > 0) return undefined
	const args = tracesArgsOf(props, queries.window)
	const anchor = AsyncResult.isSuccess(queries.window) ? queries.window.value.anchorMs : 0
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(args), (args) =>
			Subscription.make(
				`traces-empty|${anchor}|${args.search}`,
				Stream.succeed(LocalTracesMessage.SettledEmpty()),
			),
		),
	)
}

export const LocalTracesPageNoDeps = LocalTracesDef.make({
	init: ($) => $.set(initialLocalTracesModel($.props)).run(ReadTracesSections()),
	update: {
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshTraces.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteTracesReloadSpin.make({ version: refreshVersion }))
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
		ClickedLoadMore: ($) => $.loadMore("list"),
		ChangedSearch: ($, { text }) => {
			const { next, wait } = typed($.model, text)
			return $.evolve(next).run(wait)
		},
		ClickedClearSearch: ($) => {
			const { next, wait } = typed($.model, "")
			return $.evolve(next).run(wait)
		},
		SettledSearch: ($, { q }) => $.evolve(settledSearch($.model, q)),
		ElapsedSearchDebounce: ($, { version }) => {
			if (version !== $.model.searchVersion) return $.model
			const trimmed = Str.trim($.model.searchText)
			return $.evolve({ searchSent: [...$.model.searchSent, trimmed] }).run(
				replace(paramsHash($.props, { q: trimmed === "" ? null : trimmed })),
			)
		},
		ToggledErrorsOnly: ($) =>
			$.run(replace(paramsHash($.props, { errors: traceFiltersOf($.props).errorsOnly ? null : "1" }))),
		ToggledFacetOption: ($, { param, name }) =>
			$.run(
				replace(
					paramsHash($.props, {
						[param]: searchParamsOf($.props).get(param) === name ? null : name,
					}),
				),
			),
		ChangedDurationDraft: ($, { min, max }) => {
			const durationVersion = Num.increment($.model.durationVersion)
			return $.evolve({
				durationDraft: { min, max },
				durationFor: durationKey(traceFiltersOf($.props)),
				durationVersion,
			}).run(WaitTracesDuration.make({ version: durationVersion }))
		},
		ElapsedDurationDebounce: ($, { version }) => {
			if (version !== $.model.durationVersion) return $.model
			const draft = durationDraftShown($.model, $.props)
			const range = committedRange(parseRange(draft.min, "ms"), parseRange(draft.max, "ms"))
			return $.evolve({ durationFor: durationKey({ ...traceFiltersOf($.props), ...range }) }).run(
				replace(paramsHash($.props, durationParams(range))),
			)
		},
		CommittedDurationDraft: ($) => {
			const draft = durationDraftShown($.model, $.props)
			const range = committedRange(parseRange(draft.min, "ms"), parseRange(draft.max, "ms"))
			const next = { ...traceFiltersOf($.props), ...range }
			return $.evolve({
				durationDraft: durationDraftOf(next),
				durationFor: durationKey(next),
				durationVersion: Num.increment($.model.durationVersion),
			}).run(replace(paramsHash($.props, durationParams(range))))
		},
		AppliedDuration: ($, { min, max }) => {
			const range = committedRange(min ?? undefined, max ?? undefined)
			const next = { ...traceFiltersOf($.props), ...range }
			return $.evolve({
				durationDraft: durationDraftOf(next),
				durationFor: durationKey(next),
				durationVersion: Num.increment($.model.durationVersion),
			}).run(replace(paramsHash($.props, durationParams(range))))
		},
		ClickedClearFilters: ($) => $.run(replace(paramsHash($.props, clearedFilters()))),
		ClickedExitSpanScope: ($) => $.run(replace(paramsHash($.props, { scope: null }))),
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
	subscriptions: ($) => [
		// The stale-data notice's Try again refetches as Refresh does.
		onRefreshRequested(LocalTracesMessage.ClickedRefresh()),
		searchSubscription($.props, (q) => LocalTracesMessage.SettledSearch({ q })),
		emptyListSubscription($.props, $.queries),
	],
	view: (h, model) => LocalTracesView(h, model, h.props, h.queries),
})

export const LocalTracesPage = LocalTracesPageNoDeps.pipe(
	Component.provide([...localTracesDataLayers, ...localRequestsLayer]),
)
