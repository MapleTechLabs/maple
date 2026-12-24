/**
 * `/services` in Maple Local: the service catalog as a table over an environment and namespace
 * rail. Its Model, messages and reads are in `def.ts`; the table in `ServicesTable.ts`.
 */
import { Command, Component, Subscription } from "effect/ui"
import type { Html } from "effect/ui/html"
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
import type { FilterOption } from "@maple/views/kit/filters/filter-section.helpers"
import { Number as Num, Array as Arr, Option, Stream, String as Str } from "effect"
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
	activeFilterCount,
	CompleteServicesReloadSpin,
	type FacetParam,
	facetsOf,
	filtersOf,
	LocalServicesDef,
	type LocalServicesModel,
	LocalServicesMessage,
	localServicesDataLayers,
	paramsHash,
	RefreshServices,
	searchParamsOf,
	type ServicesFilters,
	visibleEntries,
	WaitServicesSearch,
} from "./def"
import { ServicesSkeleton, ServicesTable } from "./ServicesTable"
import {
	initialSearch,
	replaceHash as replace,
	searchSubscription,
	searchTextOf,
	settledSearch,
} from "../page-helpers"

type Queries = Parameters<Parameters<typeof LocalServicesDef.view>[0]>[0]["queries"]
type H = Html.H<LocalServicesMessage>

const toSections = (message: Parameters<typeof LocalServicesMessage.GotFilterSections>[0]["message"]) =>
	LocalServicesMessage.GotFilterSections({ message })

const Rail = (h: H, model: LocalServicesModel, queries: Queries, filters: ServicesFilters) => {
	const unfiltered = queries.unfiltered
	const facetsFailure =
		AsyncResult.isFailure(unfiltered) && Option.isNone(AsyncResult.value(unfiltered))
			? Option.getOrElse(AsyncResult.error(unfiltered), () => toLoadFailure(unfiltered.cause))
			: null
	const { envFacets, nsFacets } = facetsOf(unfiltered, filters)
	const facet = (
		title: string,
		param: FacetParam,
		options: ReadonlyArray<FilterOption>,
		selected: string | undefined,
	) =>
		FilterSection(h, {
			title,
			options,
			selected: selected ? [selected] : [],
			isSearchable: true,
			sections: model.sections,
			toSectionsMessage: toSections,
			onToggle: (name) => LocalServicesMessage.ToggledFacetOption({ param, name }),
		})
	return FilterRailFrame(h, { isWaiting: queries.catalog.waiting || queries.unfiltered.waiting }).children(
		FilterSidebarHeader(
			h,
			activeFilterCount(filters) > 0 ? { onClear: LocalServicesMessage.ClickedClearFacets() } : {},
		),
		...FilterSidebarBody(
			h,
			"services-filters",
			facetsFailure !== null
				? [
						ErrorState(h, {
							failure: facetsFailure,
							title: "Couldn't load filters",
							variant: "inline",
							onRetry: LocalServicesMessage.ClickedRefresh(),
						}),
					]
				: [
						facet("Environment", "env", envFacets, filters.env),
						facet("Namespace", "ns", nsFacets, filters.ns),
					],
		),
	)
}

const Content = (h: H, props: NativePageProps, queries: Queries, filters: ServicesFilters) => {
	const catalog = queries.catalog
	if (AsyncResult.isInitial(catalog) || (catalog.waiting && Option.isNone(AsyncResult.value(catalog))))
		return ServicesSkeleton(h)
	if (AsyncResult.isFailure(catalog) && Option.isNone(AsyncResult.value(catalog)))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(catalog), () => toLoadFailure(catalog.cause)),
			title: "Couldn't load services",
			onRetry: LocalServicesMessage.ClickedRefresh(),
		})
	const entries = visibleEntries(catalog, filters)
	if (entries.length === 0)
		return LocalSignalEmptyState(h, {
			signal: "traces",
			noun: "services",
			isFiltered: activeFilterCount(filters) > 0 || filters.search !== undefined,
			onClearFilters: LocalServicesMessage.ClickedClearFilters(),
			range: rangeOf(props.context),
			onWidenRange: LocalServicesMessage.ClickedWidenRange(),
			presence: presenceOf(props.context, "traces"),
			nowMs: props.context.presenceNowMs,
			timeZone: props.context.timeFormat.timeZone,
			guide: { id: "services-empty", endpoint: props.context.env.otlpEndpoint },
		})
	return ServicesTable(h, entries, searchParamsOf(props), catalog.waiting)
}

export const LocalServicesView = (
	h: H,
	model: LocalServicesModel,
	props: NativePageProps,
	queries: Queries,
) => {
	const filters = filtersOf(props)
	const entries = visibleEntries(queries.catalog, filters)
	const totalErrorCount = Arr.reduce(entries, 0, (sum, entry) => Num.sum(sum, entry.errorCount))
	const windowNowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	return PageShell(
		h,
		{
			sidebar: Rail(h, model, queries, filters),
			toolbar: Toolbar(h).children(
				ToolbarSearch(h, {
					id: "services-search",
					value: searchTextOf(model, props),
					placeholder: "Filter by service name…",
					onInput: (text) => LocalServicesMessage.ChangedSearch({ text }),
					onClear: LocalServicesMessage.ClickedClearSearch(),
					className: "min-w-48 flex-1",
				}),
				ToolbarStats(h, "shrink-0").children(
					ToolbarStat(h, { value: entries.length, label: "services" }),
					ToolbarStat(h, { value: Num.round(totalErrorCount, 0), label: "errors", isDanger: true }),
					RefreshButton(h, {
						isSpinning: model.isReloading,
						hasNewData: hasNewDataSince(props.context, windowNowMs),
						onRefresh: LocalServicesMessage.ClickedRefresh(),
					}),
					TimeRangeSelect(h, rangeOf(props.context), (range) =>
						LocalServicesMessage.ChangedRange({ range }),
					),
				),
			),
			activeFilterCount: activeFilterCount(filters),
			isFilterDrawerOpen: model.isFilterDrawerOpen,
			onOpenFilters: LocalServicesMessage.ClickedOpenFilters(),
			onCloseFilters: LocalServicesMessage.ClosedFilters(),
		},
		Content(h, props, queries, filters),
	)
}

const typed = (model: LocalServicesModel, text: string) => {
	const searchVersion = Num.increment(model.searchVersion)
	return {
		next: { searchText: text, searchVersion },
		wait: WaitServicesSearch.make({ version: searchVersion }),
	}
}

const ReadServicesSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => LocalServicesMessage.ReadRememberedSections({ remembered })),
	)

export const initialLocalServicesModel = (props: NativePageProps): LocalServicesModel => ({
	...initialSearch(props),
	refreshVersion: 0,
	isReloading: false,
	sections: initFilterSections(),
	isFilterDrawerOpen: false,
})

/**
 * A settled empty list asks the root for the traces presence, once per catalog and name search
 * (the name search never refetches, so the catalog's change alone would miss it).
 */
const emptyListSubscription = (props: NativePageProps, queries: Queries | undefined) => {
	if (queries === undefined || !AsyncResult.isSuccess(queries.catalog) || queries.catalog.waiting)
		return undefined
	const filters = filtersOf(props)
	if (visibleEntries(queries.catalog, filters).length > 0) return undefined
	const anchor = AsyncResult.isSuccess(queries.window) ? queries.window.value.anchorMs : 0
	return Subscription.make(
		`services-empty|${anchor}|${filters.env ?? ""}|${filters.ns ?? ""}|${filters.search ?? ""}`,
		Stream.succeed(LocalServicesMessage.SettledEmpty()),
	)
}

export const LocalServicesPageNoDeps = LocalServicesDef.make({
	init: ($) => $.set(initialLocalServicesModel($.props)).run(ReadServicesSections()),
	update: {
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshServices.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteServicesReloadSpin.make({ version: refreshVersion }))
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
		ClickedClearFacets: ($) => $.run(replace(paramsHash($.props, { env: null, ns: null }))),
		ClickedClearFilters: ($) => $.run(replace(paramsHash($.props, { env: null, ns: null, q: null }))),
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
		onRefreshRequested(LocalServicesMessage.ClickedRefresh()),
		searchSubscription($.props, (q) => LocalServicesMessage.SettledSearch({ q })),
		emptyListSubscription($.props, $.queries),
	],
	view: (h, model) => LocalServicesView(h, model, h.props, h.queries),
})

export const LocalServicesPage = LocalServicesPageNoDeps.pipe(
	Component.provide([...localServicesDataLayers, ...localRequestsLayer]),
)
