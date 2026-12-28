/**
 * `/metrics` in Maple Local: the metric catalog as a grid of sparkline cards over a filter rail.
 * Its Model, messages and reads are in `def.ts`; the grid is `MetricGrid.ts`.
 */
import { Command, Component, Subscription } from "effect/ui"
import type { Html } from "effect/ui/html"
import { getServiceColor } from "@maple/ui/lib/colors"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterSection } from "@maple/views/kit/filters/FilterSection"
import { FilterSidebarBody, FilterSidebarHeader } from "@maple/views/kit/filters/FilterSidebar"
import {
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { METRIC_TYPE_COLORS, metricTypeLabel } from "@maple/views/kit/metric-type.helpers"
import { Number as Num, Array as Arr, Option, Order, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDEST_RANGE } from "../../lib/time"
import { hasNewDataSince, type NativePageProps, presenceOf, rangeOf } from "../../context"
import { PageShell } from "../../kit/PageShell"
import { FilterRailFrame } from "../../kit/Placeholders"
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
	onRefreshRequested,
	RefetchedInPlace,
	RememberRange,
	RequestPresence,
} from "../../requests"
import {
	CompleteMetricsReloadSpin,
	LocalMetricsDef,
	type LocalMetricsModel,
	LocalMetricsMessage,
	localMetricsDataLayers,
	metricsFiltersOf,
	paramsHash,
	RefreshMetrics,
	searchParamsOf,
	visibleEntriesOf,
	WaitMetricsSearch,
} from "./def"
import { MetricGrid } from "./MetricGrid"
import {
	initialSearch,
	replaceHash as replace,
	searchSubscription,
	searchTextOf,
	settledSearch,
} from "../page-helpers"

type Queries = Parameters<Parameters<typeof LocalMetricsDef.view>[0]>[0]["queries"]
type H = Html.H<LocalMetricsMessage>
type Filters = ReturnType<typeof metricsFiltersOf>

const toSections = (message: Parameters<typeof LocalMetricsMessage.GotFilterSections>[0]["message"]) =>
	LocalMetricsMessage.GotFilterSections({ message })

const Rail = (
	h: H,
	model: LocalMetricsModel,
	queries: Queries,
	filters: Filters,
	activeFilterCount: number,
) => {
	const summaryResult = queries.summary
	const summary = Option.getOrElse(AsyncResult.value(summaryResult), () => [])
	const summaryFailure =
		AsyncResult.isFailure(summaryResult) && Option.isNone(AsyncResult.value(summaryResult))
			? Option.getOrElse(AsyncResult.error(summaryResult), () => toLoadFailure(summaryResult.cause))
			: null
	// A stable sort: equal counts keep the summary's order.
	const typeFacets = Arr.sort(
		Arr.map(summary, (row) => ({ name: row.metricType, count: row.metricCount })),
		Order.flip(Order.mapInput(Order.Number, (facet: { readonly count: number }) => facet.count)),
	)
	const serviceFacets = Option.match(AsyncResult.value(queries.list), {
		onNone: () => [],
		onSome: (data) => data.serviceFacets,
	})
	return FilterRailFrame(h, { isWaiting: queries.list.waiting }).children(
		FilterSidebarHeader(
			h,
			activeFilterCount > 0 ? { onClear: LocalMetricsMessage.ClickedClearSidebarFilters() } : {},
		),
		...FilterSidebarBody(h, "metrics-filters", [
			summaryFailure !== null
				? ErrorState(h, {
						failure: summaryFailure,
						title: "Couldn't load metric types",
						variant: "inline",
						onRetry: LocalMetricsMessage.ClickedRefresh(),
					})
				: FilterSection(h, {
						title: "Type",
						options: typeFacets,
						selected: filters.type ? [filters.type] : [],
						sections: model.sections,
						toSectionsMessage: toSections,
						onToggle: (name) => LocalMetricsMessage.ToggledFacetOption({ param: "type", name }),
						getOptionLabel: metricTypeLabel,
						colorOf: (name) => METRIC_TYPE_COLORS.get(name),
					}),
			FilterSection(h, {
				title: "Service",
				options: serviceFacets,
				selected: filters.service ? [filters.service] : [],
				isSearchable: true,
				sections: model.sections,
				toSectionsMessage: toSections,
				onToggle: (name) => LocalMetricsMessage.ToggledFacetOption({ param: "service", name }),
				colorOf: getServiceColor,
			}),
		]),
	)
}

/** The metric grid while it loads: one card-sized block per grid cell. */
const GridSkeleton = (h: H) =>
	SkeletonList(h, {
		rows: 9,
		gap: "3",
		className: "m-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
		rowClassName: "h-[124px] rounded-md",
	})

const awaitingFirst = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
	AsyncResult.isInitial(result) || (result.waiting && Option.isNone(AsyncResult.value(result)))

const failedWithoutData = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
	AsyncResult.isFailure(result) && Option.isNone(AsyncResult.value(result))

const Content = (
	h: H,
	model: LocalMetricsModel,
	props: NativePageProps,
	queries: Queries,
	filters: Filters,
	activeFilterCount: number,
) => {
	const list = queries.list
	if (awaitingFirst(list)) return GridSkeleton(h)
	if (AsyncResult.isFailure(list) && Option.isNone(AsyncResult.value(list)))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(list), () => toLoadFailure(list.cause)),
			title: "Couldn't load metrics",
			onRetry: LocalMetricsMessage.ClickedRefresh(),
		})
	const entries = visibleEntriesOf(props, list)
	if (entries.length === 0)
		return LocalSignalEmptyState(h, {
			signal: "metrics",
			isFiltered: activeFilterCount > 0 || filters.search !== undefined,
			onClearFilters: LocalMetricsMessage.ClickedClearFilters(),
			range: rangeOf(props.context),
			onWidenRange: LocalMetricsMessage.ClickedWidenRange(),
			presence: presenceOf(props.context, "metrics"),
			nowMs: props.context.presenceNowMs,
			timeZone: props.context.timeFormat.timeZone,
			guide: { id: "metrics-empty", endpoint: props.context.env.otlpEndpoint },
		})
	if (!AsyncResult.isSuccess(queries.themeColors) || !AsyncResult.isSuccess(queries.chartRuntime))
		return GridSkeleton(h)
	const sparklines = AsyncResult.value(queries.sparklines)
	return MetricGrid(h, {
		entries,
		points: Option.getOrUndefined(
			Option.map(
				sparklines,
				(all) => new Map(Arr.map(all, (entry) => [entry.metricName, entry.points])),
			),
		),
		isLoading: awaitingFirst(queries.sparklines),
		isFailed: failedWithoutData(queries.sparklines),
		query: searchParamsOf(props),
		isDimmed: list.waiting,
		viewport: model.grid,
		theme: queries.themeColors.value,
		onMeasured: (viewport) => LocalMetricsMessage.MeasuredGrid({ viewport }),
		onSparkline: LocalMetricsMessage.HoveredSparkline(),
	})
}

export const LocalMetricsView = (
	h: H,
	model: LocalMetricsModel,
	props: NativePageProps,
	queries: Queries,
) => {
	const filters = metricsFiltersOf(props)
	const range = rangeOf(props.context)
	const entries = visibleEntriesOf(props, queries.list)
	const activeFilterCount = Arr.filter([filters.service, filters.type], Boolean).length
	const summaryResult = queries.summary
	const summaryFailure =
		AsyncResult.isFailure(summaryResult) && Option.isNone(AsyncResult.value(summaryResult))
			? Option.getOrElse(AsyncResult.error(summaryResult), () => toLoadFailure(summaryResult.cause))
			: null
	// The summary counts by type and never sees the search, so a search adds up its own cards.
	const counted: ReadonlyArray<{ readonly dataPointCount: number }> =
		filters.search === undefined
			? Arr.filter(
					Option.getOrElse(AsyncResult.value(summaryResult), () => []),
					(row) => filters.type === undefined || row.metricType === filters.type,
				)
			: entries
	const totalDataPoints = Arr.reduce(counted, 0, (sum, row) => Num.sum(sum, row.dataPointCount))
	const windowNowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	return h.div.class("contents").children(
		PageShell(
			h,
			{
				sidebar: Rail(h, model, queries, filters, activeFilterCount),
				toolbar: Toolbar(h).children(
					ToolbarSearch(h, {
						id: "metrics-search",
						value: searchTextOf(model, props),
						placeholder: "Filter by metric name…",
						onInput: (text) => LocalMetricsMessage.ChangedSearch({ text }),
						onClear: LocalMetricsMessage.ClickedClearSearch(),
						className: "min-w-48 flex-1",
					}),
					ToolbarStats(h, "shrink-0").children(
						ToolbarStat(h, { value: entries.length, label: "metrics" }),
						summaryFailure !== null
							? ErrorState(h, {
									failure: summaryFailure,
									title: "Couldn't load datapoints",
									variant: "quiet",
									onRetry: LocalMetricsMessage.ClickedRefresh(),
								})
							: ToolbarStat(h, { value: totalDataPoints, label: "datapoints" }),
						RefreshButton(h, {
							isSpinning: model.isReloading,
							hasNewData: hasNewDataSince(props.context, windowNowMs),
							onRefresh: LocalMetricsMessage.ClickedRefresh(),
						}),
						TimeRangeSelect(h, range, (next) =>
							LocalMetricsMessage.ChangedRange({ range: next }),
						),
					),
				),
				activeFilterCount,
				isFilterDrawerOpen: model.isFilterDrawerOpen,
				onOpenFilters: LocalMetricsMessage.ClickedOpenFilters(),
				onCloseFilters: LocalMetricsMessage.ClosedFilters(),
			},
			Content(h, model, props, queries, filters, activeFilterCount),
		),
	)
}

const typed = (model: LocalMetricsModel, text: string) => {
	const searchVersion = Num.increment(model.searchVersion)
	return {
		next: { searchText: text, searchVersion },
		wait: WaitMetricsSearch.make({ version: searchVersion }),
	}
}

const ReadMetricsSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => LocalMetricsMessage.ReadRememberedSections({ remembered })),
	)

export const initialLocalMetricsModel = (props: NativePageProps): LocalMetricsModel => ({
	...initialSearch(props),
	refreshVersion: 0,
	isReloading: false,
	sections: initFilterSections(),
	isFilterDrawerOpen: false,
	grid: { width: 0, height: 0, scrollTop: 0 },
})

/**
 * A settled empty grid asks the root for the metrics presence, once per list and service filter
 * (the service filter never refetches, so a list's change alone would miss it).
 */
const emptyGridSubscription = (props: NativePageProps, queries: Queries | undefined) => {
	if (queries === undefined || !AsyncResult.isSuccess(queries.list)) return undefined
	if (visibleEntriesOf(props, queries.list).length > 0) return undefined
	const filters = metricsFiltersOf(props)
	const anchor = AsyncResult.isSuccess(queries.window) ? queries.window.value.anchorMs : 0
	return Subscription.make(
		`metrics-empty|${anchor}|${filters.type ?? ""}|${filters.search ?? ""}|${filters.service ?? ""}`,
		Stream.succeed(LocalMetricsMessage.SettledEmpty()),
	)
}

export const LocalMetricsPageNoDeps = LocalMetricsDef.make({
	init: ($) => $.set(initialLocalMetricsModel($.props)).run(ReadMetricsSections()),
	update: {
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMetrics.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteMetricsReloadSpin.make({ version: refreshVersion }))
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
		ToggledFacetOption: ($, { param, name }) =>
			$.run(
				replace(
					paramsHash($.props, {
						[param]: searchParamsOf($.props).get(param) === name ? null : name,
					}),
				),
			),
		ClickedClearSidebarFilters: ($) => $.run(replace(paramsHash($.props, { service: null, type: null }))),
		ClickedClearFilters: ($) =>
			$.run(replace(paramsHash($.props, { service: null, type: null, q: null }))),
		MeasuredGrid: ($, { viewport }) => $.evolve({ grid: viewport }),
		HoveredSparkline: ($) => $.model,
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
		onRefreshRequested(LocalMetricsMessage.ClickedRefresh()),
		searchSubscription($.props, (q) => LocalMetricsMessage.SettledSearch({ q })),
		emptyGridSubscription($.props, $.queries),
	],
	view: (h, model) => LocalMetricsView(h, model, h.props, h.queries),
})

export const LocalMetricsPage = LocalMetricsPageNoDeps.pipe(
	Component.provide([...localMetricsDataLayers, ...localRequestsLayer]),
)
