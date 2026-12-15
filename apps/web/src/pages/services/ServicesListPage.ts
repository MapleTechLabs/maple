// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/services`: the services list. One instance per org; search changes arrive as props. */
import { parseWarehouseDateTime } from "@maple/query-client"
import { ReadTopology } from "../../queries/deployments"
import { serviceKinds } from "../../kit/deployment-resources"
import { setupPromptLayers } from "../../kit/SetupPrompt"
import { Component, Subscription } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { MAPLE_SERVICES_NAMESPACE } from "@maple/domain/uptime"
import { isDialogOpen } from "@maple/ui/lib/keyboard"
import { TONE_COLOR } from "@maple/ui/lib/tone"
import * as Chart from "@maple/views/charts/chart"
import { hoveredIndex } from "@maple/views/kit/charts/Sparkline"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { presenceOf } from "@maple/views/data/signal-presence"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ActiveFilterChips } from "@maple/views/kit/filters/ActiveFilterChips"
import {
	FilterSectionsModel,
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { editFacet, excludedValue, onlyValue, toggledValue } from "@maple/views/kit/filters/facet-lists"
import { type AlertIncidentRowSchema, rowsToAlertIncidentDocuments } from "@maple/web-data/collections/alerts"
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { Number as Num, Array as Arr, Option, Order, Schema, Stream, Struct } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { emptyOnFailure } from "../../data/enrichment"
import { commitDetailsKey } from "../../kit/commit-card"
import { ENRICHMENT_LOAD_TIMEOUT_MS } from "../../kit/collection-load"
import { healthGapOf } from "../../kit/health-gap-notice"
import { listKeyAction, listKeys } from "../../kit/list-keys"
import type { HealthIncident } from "../../kit/service-health"
import type { PresetValue } from "../../kit/time-controls"
import { LONG_RANGE_PRESET_VALUES } from "../../kit/time-range-picker"
import { AppRoute, hrefOf } from "../../route"
import { ServicesSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { onIslandEvents, reportRails } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { FILTER_RAIL } from "../../outbox"
import { HealthGapNotice } from "../../kit/HealthGapNotice"
import { GetCommitDetail } from "../../kit/CommitCard"
import { TimeControls } from "../../kit/TimeControls"
import { rejectedRangeTitle, TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { AlertIncidentRows } from "../../queries/overview"
import {
	GetCommitSummaries,
	GetLatencyBaseline,
	GetServicesFacets,
	GetServicesOverview,
	GetServicesSparklines,
	ListServicesAnomalies,
	type OverviewInput,
	ResolveServicesWindow,
	type ServicesWindow,
} from "../../queries/services"
import type { ServicesFacetsResponse } from "../../data/services-facets-probe"
import { ReadSignalPresence } from "../../queries/users"
import { asData } from "../overview/derive"
import type { CommitSummary, ServiceRow, ServicesFacets } from "./list-data"
import {
	commitsKey,
	displayedServices,
	type HealthSummary,
	healthSummary,
	isServiceHealth,
	nextServiceSort,
	orderedServices,
	serviceSortOf,
	releaseLabeler,
	resolveGroupBy,
	type Search,
	singleRowServices,
} from "./list-derive"
import {
	CompleteServicesReloadSpin,
	CopyServicesCommitSha,
	type Facet,
	type FilterParam,
	ReadServicesFilterSections,
	RefreshServices,
	RefreshServicesAnomalies,
	RetryServicesFacets,
	ServicesListMessage as Msg,
} from "./list-messages"
import {
	type FacetsRead,
	FiltersRail,
	LoadingState,
	serviceHref,
	ServicesFocusedRow,
	ServicesTable,
	type TableContext,
	THROUGHPUT_COLOR,
} from "./ListView"

export const ServicesListProps = nativePageProps({ search: ServicesSearch })
type ServicesListProps = typeof ServicesListProps.Type

/** The list's default window ("12h" lists). */
export const DEFAULT_PRESET: PresetValue = "12h"
const DESCRIPTION = "Request rate, error rate and latency for every service sending traces."
/** The colour tokens the sparklines read off the theme. */
const THEME_TOKENS = [TONE_COLOR.crit, THROUGHPUT_COLOR]

export const ServicesListModel = Schema.Struct({
	/** The URL's search as last read: a new one starts the keyboard focus over. */
	routeHref: Schema.String,
	/** Returns to the parked page so far: each re-resolves the window as entry does. */
	visit: Schema.Number,
	/** Reloads so far (non-zero stops snapping) and the spinner. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The keyboard-focused row, by its place in the table's order; none until J or K is pressed. */
	focusedIndex: Schema.NullOr(Schema.Number),
	/** The sparkline under the pointer and its hovered point; its cell shows that point's value. */
	hoveredSparkline: Schema.NullOr(Schema.Struct({ slotId: Schema.String, index: Schema.Number })),
	filterSections: FilterSectionsModel,
})
export type ServicesListModel = typeof ServicesListModel.Type
type Model = ServicesListModel

const searchHref = (search: Search) => hrefOf(AppRoute.Services({ search }))

type ResolvedWindow = Readonly<{ startTime: string; endTime: string }>

/** The pin overrides the URL's namespace filters. */
export const overviewInput = (
	search: Search,
	window: ResolvedWindow,
	pinnedNamespace: string | null,
): OverviewInput => {
	const input = {
		startTime: window.startTime,
		endTime: window.endTime,
		environments: search.environments,
		namespaces: search.namespaces,
		commitShas: search.commitShas,
		excludedEnvironments: search.excludedEnvironments,
		excludedNamespaces: search.excludedNamespaces,
		excludedCommitShas: search.excludedCommitShas,
	}
	return pinnedNamespace === null
		? input
		: { ...input, namespaces: [pinnedNamespace], excludedNamespaces: undefined }
}

const windowOf = (
	result: AsyncResult.AsyncResult<{ readonly window: ResolvedWindow }>,
): ResolvedWindow | null => (AsyncResult.isSuccess(result) ? result.value.window : null)

/** The facets as the list reads them: Maple's own namespace stays off the rail. */
const listFacets = (response: {
	readonly data: ServicesFacets & { readonly services: ReadonlyArray<unknown> }
}): ServicesFacets => ({
	environments: response.data.environments,
	namespaces: Arr.filter(response.data.namespaces, (facet) => facet.name !== MAPLE_SERVICES_NAMESPACE),
	commitShas: response.data.commitShas,
})

type LiveIncidents =
	| Readonly<{ _tag: "Rows"; rows: ReadonlyArray<typeof AlertIncidentRowSchema.Type> }>
	| Readonly<{ _tag: "Unavailable" }>

/** The reads the health summary and the commit lookup derive from (typed here: a query's args read them). */
type QueryState = Readonly<{
	window: AsyncResult.AsyncResult<ServicesWindow>
	overview: AsyncResult.AsyncResult<ReadonlyArray<ServiceRow>, LoadFailure>
	facets: AsyncResult.AsyncResult<typeof ServicesFacetsResponse.Type, LoadFailure>
	incidents: AsyncResult.AsyncResult<LiveIncidents>
	anomalies: AsyncResult.AsyncResult<ReadonlyArray<V2AnomalyServiceCount>, LoadFailure>
}>

const ServicesListDef = Html.component({
	name: "ServicesListPage",
	props: ServicesListProps,
	model: ServicesListModel,
	message: Msg,
	queries: {
		window: {
			query: ResolveServicesWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
				visit: model.visit,
			}),
		},
		overview: {
			query: GetServicesOverview,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				return window === null
					? undefined
					: {
							orgId: props.context.orgId,
							input: overviewInput(props.search, window, props.context.pinnedNamespace),
						}
			},
		},
		topology: {
			query: ReadTopology,
			dropPrevious: true,
			args: ({ props, queries }) => {
				const w = windowOf(queries.window)
				if (
					!w ||
					!props.context.canReadDeployments ||
					props.context.pinnedNamespace !== null ||
					!AsyncResult.isSuccess(queries.overview) ||
					queries.overview.value.length === 0
				)
					return undefined
				const envs = props.search.environments
				return {
					orgId: props.context.orgId,
					asOf: parseWarehouseDateTime(w.endTime),
					environments: envs?.length === 0 ? undefined : envs,
				}
			},
		},
		sparklines: {
			query: GetServicesSparklines,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				return window === null
					? undefined
					: {
							orgId: props.context.orgId,
							input: overviewInput(props.search, window, props.context.pinnedNamespace),
						}
			},
		},
		facets: {
			query: GetServicesFacets,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				return window === null ? undefined : { orgId: props.context.orgId, ...window }
			},
		},
		baseline: {
			query: GetLatencyBaseline,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				const pin = props.context.pinnedNamespace
				return window === null
					? undefined
					: {
							orgId: props.context.orgId,
							rangeStartTime: window.startTime,
							environments: props.search.environments,
							namespaces: pin === null ? undefined : [pin],
						}
			},
		},
		anomalies: { query: ListServicesAnomalies, args: ({ props }) => ({ orgId: props.context.orgId }) },
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: ENRICHMENT_LOAD_TIMEOUT_MS }),
		},
		// The deploy commits on screen and the release facet's, once the rows and facets settled.
		commitSummaries: {
			query: GetCommitSummaries,
			args: ({ props, queries }) => {
				const shas = commitShasOf(props.search, queries)
				return shas === undefined || shas === ""
					? undefined
					: { orgId: props.context.orgId, key: commitDetailsKey(props.context.orgId, shas), shas }
			},
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The table paints once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

type Queries = Parameters<Parameters<typeof ServicesListDef.view>[0]>[0]["queries"]

/** The live incidents as health reads them; `Failure` once the sync failed or stalled. */
const incidentsData = (
	incidents: QueryState["incidents"],
): AsyncData.AsyncData<ReadonlyArray<HealthIncident>, "Unavailable"> => {
	const live = AsyncResult.isSuccess(incidents) ? incidents.value : null
	if (live === null) return AsyncData.Loading()
	if (live._tag === "Unavailable") return AsyncData.Failure({ error: "Unavailable" })
	return AsyncData.Success({
		data: Arr.map(rowsToAlertIncidentDocuments(live.rows), (incident) => ({
			ruleId: incident.ruleId,
			ruleName: incident.ruleName,
			status: incident.status,
			groupKey: incident.groupKey,
			severity: incident.severity,
			signalType: incident.signalType,
		})),
	})
}

const nowOf = (queries: Pick<QueryState, "window">) =>
	AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0

/**
 * The time the shown overview is judged at: the one its answer was read at. A kept answer (a reload
 * or a new range still loading) keeps its own, so its rows are not redrawn against a window they
 * were not read for; the new answer brings the new time.
 */
const answeredAt = new WeakMap<ReadonlyArray<ServiceRow>, number>()
const shownNowOf = (queries: Pick<QueryState, "window" | "overview">): number => {
	const overview = queries.overview
	// A failed reload keeps its last answer on screen, so it keeps that answer's time too.
	if (AsyncResult.isFailure(overview))
		return Option.match(overview.previousSuccess, {
			onNone: () => nowOf(queries),
			onSome: (previous) => answeredAt.get(previous.value) ?? nowOf(queries),
		})
	if (!AsyncResult.isSuccess(overview)) return nowOf(queries)
	const known = answeredAt.get(overview.value)
	if (known !== undefined) return known
	if (overview.waiting) return nowOf(queries)
	const now = nowOf(queries)
	answeredAt.set(overview.value, now)
	return now
}

/** Whether two results of a read hold the same answer, or are both without one in the same state. */
const isSameRead = <A, E>(a: AsyncResult.AsyncResult<A, E>, b: AsyncResult.AsyncResult<A, E>): boolean =>
	AsyncResult.isSuccess(a) && AsyncResult.isSuccess(b) ? a.value === b.value : a._tag === b._tag

/** The health summary, once the overview, incidents and anomalies have all settled (a failed enrichment reads as none). */
const summaryOf = (() => {
	// Kept while its inputs are, so a re-render (a reload's busy state) hands the table the same summary.
	let last: Readonly<{
		reads: Pick<QueryState, "overview" | "incidents" | "anomalies">
		nowMs: number
		summary: HealthSummary | undefined
	}> | null = null
	return (queries: QueryState): HealthSummary | undefined => {
		const nowMs = shownNowOf(queries)
		const previous = last
		if (
			previous !== null &&
			previous.nowMs === nowMs &&
			isSameRead(previous.reads.overview, queries.overview) &&
			isSameRead(previous.reads.incidents, queries.incidents) &&
			isSameRead(previous.reads.anomalies, queries.anomalies)
		) {
			return previous.summary
		}
		const summary = computeSummary(queries)
		last = { reads: queries, nowMs, summary }
		return summary
	}
})()

const computeSummary = (queries: QueryState): HealthSummary | undefined => {
	const overview = AsyncData.getData(asData(queries.overview))
	const incidents = AsyncData.getData(emptyOnFailure(incidentsData(queries.incidents)))
	const anomalies = AsyncData.getData(emptyOnFailure(asData(queries.anomalies)))
	return Option.isSome(overview) && Option.isSome(incidents) && Option.isSome(anomalies)
		? healthSummary(overview.value, incidents.value, anomalies.value, shownNowOf(queries))
		: undefined
}

const facetsData = (facets: QueryState["facets"]) => AsyncData.map(asData(facets), listFacets)

/**
 * One lookup for the deploys on screen and the release facet, once the rows settled and the facets
 * settled (a failed facets read goes ahead without them); `undefined` while either is out.
 */
const commitShasOf = (search: Search, queries: QueryState): string | undefined => {
	const overview = asData(queries.overview)
	const facets = facetsData(queries.facets)
	const rows = AsyncData.getData(overview)
	if (Option.isNone(rows) || AsyncData.isPending(overview) || AsyncData.isPending(facets)) return undefined
	const services = displayedServices(rows.value, summaryOf(queries), search)
	const facetShas = Option.match(AsyncData.getData(facets), {
		onNone: () => [],
		onSome: (data) => Arr.map(data.commitShas, (option) => option.name),
	})
	const chosen = Arr.sort(
		[...(search.commitShas ?? []), ...(search.excludedCommitShas ?? [])],
		Order.String,
	)
	return commitsKey(services, [...chosen, ...facetShas])
}

/** The rows the table draws, in its order: what the list keys step over. */
const focusableServices = (props: ServicesListProps, queries: QueryState): ReadonlyArray<ServiceRow> => {
	if (!AsyncResult.isSuccess(queries.overview)) return []
	const services = displayedServices(queries.overview.value, summaryOf(queries), props.search)
	return orderedServices(
		services,
		resolveGroupBy(props.search.groupBy, services, props.context.pinnedNamespace !== null),
		serviceSortOf(props.search),
	)
}

/** The resolved commits by sha; empty until the lookup lands, and when it fails. */
const NO_COMMIT_SUMMARIES: Readonly<Record<string, CommitSummary>> = {}

const commitSummariesOf = (queries: Pick<Queries, "commitSummaries">) =>
	AsyncResult.isSuccess(queries.commitSummaries) ? queries.commitSummaries.value : NO_COMMIT_SUMMARIES

/** One set per overview answer, so the table's context can stay the same object across renders. */
const singleRowSets = new WeakMap<ReadonlyArray<ServiceRow>, ReadonlySet<string>>()
const singleRowServicesOf = (rows: ReadonlyArray<ServiceRow>): ReadonlySet<string> => {
	const known = singleRowSets.get(rows)
	if (known !== undefined) return known
	const set = singleRowServices(rows)
	singleRowSets.set(rows, set)
	return set
}

/**
 * The table's context, kept as the same object while every field is: the table's rows are built
 * with `h.lazy` on it, so a re-render that only flips the reload's busy state reuses them.
 */
const stableContext = (() => {
	let last: TableContext | null = null
	return (next: TableContext): TableContext => {
		const previous = last
		if (previous !== null && Arr.every(Struct.keys(next), (key) => previous[key] === next[key]))
			return previous
		last = next
		return next
	}
})()

const EXCLUDED_OF = {
	environments: "excludedEnvironments",
	namespaces: "excludedNamespaces",
	commitShas: "excludedCommitShas",
} as const satisfies Record<Facet, FilterParam>

/** A facet's include param and its excluded twin. */
const paramsOf = (facet: Facet) => ({ include: facet, exclude: EXCLUDED_OF[facet] })

const windowOnly = (search: Search): Search => ({
	startTime: search.startTime,
	endTime: search.endTime,
	timePreset: search.timePreset,
})

const navigateTo = (search: Search) => Navigate.make({ url: searchHref(search), isReplace: false })

const FACETS = [
	{ label: "Environment", include: "environments", exclude: "excludedEnvironments" },
	{ label: "Namespace", include: "namespaces", exclude: "excludedNamespaces" },
	{ label: "Release", include: "commitShas", exclude: "excludedCommitShas" },
] as const

/** Exclusions first; URL namespace chips hide while the org pin is on. */
const filterChips = (
	search: Search,
	pinnedNamespace: string | null,
	queries: Pick<Queries, "commitSummaries">,
) => {
	const releaseLabel = releaseLabeler(commitSummariesOf(queries))
	const chipOf = (param: FilterParam, label: string, isNegated: boolean) => {
		const values = search[param]
		return values === undefined || values.length === 0
			? []
			: [
					{
						id: param,
						label,
						values,
						isNegated,
						onRemove: Msg.RemovedFilterChip({ param }),
						valueLabel: (value: string) =>
							param === "commitShas" || param === "excludedCommitShas"
								? releaseLabel(value)
								: value,
					},
				]
	}
	return Arr.filter(
		[
			...Arr.flatMap(FACETS, (facet) => chipOf(facet.exclude, facet.label, true)),
			...Arr.flatMap(FACETS, (facet) => chipOf(facet.include, facet.label, false)),
		],
		(chip) => pinnedNamespace === null || (chip.id !== "namespaces" && chip.id !== "excludedNamespaces"),
	)
}

type H = Html.H<Msg>

// Keep the index stable across sparkline hover renders.
const runtimeIndex = (() => {
	let last: Queries["topology"] | undefined
	let kinds: ReturnType<typeof serviceKinds> | undefined
	return (topology: Queries["topology"]) => {
		if (last !== topology) {
			last = topology
			kinds =
				AsyncResult.isSuccess(topology) && !topology.waiting
					? serviceKinds(topology.value)
					: undefined
		}
		return kinds
	}
})()
const TableArea = (h: H, props: ServicesListProps, model: Model, queries: Queries) => {
	const incidents = incidentsData(queries.incidents)
	const overview = asData(queries.overview)
	const blocking = AsyncData.all([
		overview,
		asData(queries.sparklines),
		emptyOnFailure(asData(queries.anomalies)),
		emptyOnFailure(incidents),
	])
	const summary = summaryOf(queries)
	const theme = AsyncResult.isSuccess(queries.themeColors) ? queries.themeColors.value : null
	return AsyncData.matchData(blocking, {
		onEmpty: () => LoadingState(h),
		onFailure: (failure: LoadFailure) =>
			ErrorState(h, { failure, title: "Couldn't load services", onRetry: Msg.ClickedReload() }),
		// The table paints once its sparklines can: they need the chart runtime and theme colours.
		onData: ([rows, sparklines]) => {
			const isPaintReady =
				displayedServices(rows, summary, props.search).length === 0 ||
				(theme !== null && !AsyncResult.isInitial(queries.chartRuntime))
			if (!isPaintReady) return LoadingState(h)
			const ctx = stableContext({
				runtimeKinds:
					AsyncData.isSuccess(overview) && !queries.window.waiting
						? runtimeIndex(queries.topology)
						: undefined,
				search: props.search,
				orgId: props.context.orgId,
				isMobile: props.media.isMobile,
				nowMs: shownNowOf(queries),
				timeZone: props.context.timeZone,
				summary,
				theme,
				isChartReady: AsyncResult.isSuccess(queries.chartRuntime),
				isNamespacePinned: props.context.pinnedNamespace !== null,
				singleRowServices: singleRowServicesOf(rows),
				sparklines,
				baselines: Option.getOrUndefined(AsyncData.getData(asData(queries.baseline))),
				commitSummaries: commitSummariesOf(queries),
				focusedIndex: model.focusedIndex,
				hoveredSparkline: model.hoveredSparkline,
				presence: presenceOf(asData(queries.presence), "traces"),
			})
			return ServicesTable(h, ctx, rows, AsyncData.isRefreshing(blocking))
		},
	})
}

/** Above a loaded table whose health was computed without its alerts or anomalies. */
const HealthGap = (h: H, queries: Queries) => {
	const gap = healthGapOf(incidentsData(queries.incidents), asData(queries.anomalies))
	return gap === null || !AsyncData.hasData(asData(queries.overview))
		? null
		: HealthGapNotice(h, gap, "mb-4")
}

const facetsRead = (queries: Queries): FacetsRead =>
	AsyncData.matchData(facetsData(queries.facets), {
		onEmpty: (): FacetsRead => ({ _tag: "Loading" }),
		onFailure: (failure): FacetsRead => ({
			_tag: "Failed",
			failure,
			overviewFailure: Option.getOrUndefined(AsyncData.getError(asData(queries.overview))),
		}),
		onData: (facets): FacetsRead => ({ _tag: "Loaded", facets }),
	})

/** A sparkline's hover: its point while the pointer is on it, cleared when it leaves that sparkline. */
const hoverSparkline = (model: Model, slotId: string, message: Chart.Message): Model["hoveredSparkline"] =>
	message._tag !== "ChangedChartFocus"
		? model.hoveredSparkline
		: Option.match(hoveredIndex(Chart.update(Chart.init(), message)), {
				onSome: (index) => ({ slotId, index }),
				onNone: () => (model.hoveredSparkline?.slotId === slotId ? null : model.hoveredSparkline),
			})

const openService = (search: Search, serviceName: string, environment: string) =>
	Navigate.make({ url: serviceHref(search, serviceName, environment), isReplace: false })

export const ServicesListPageNoDeps = ServicesListDef.make({
	init: ($) =>
		$.set({
			routeHref: searchHref($.props.search),
			visit: 0,
			refreshVersion: 0,
			isReloading: false,
			focusedIndex: null,
			hoveredSparkline: null,
			filterSections: initFilterSections(),
		}).run(ReadServicesFilterSections()),
	update: {
		// A new search is a new row set: the focus starts over.
		ReadRoute: ($, { href }) =>
			href === $.model.routeHref ? $.model : $.evolve({ routeHref: href, focusedIndex: null }),
		Revived: ($) =>
			$.evolve({
				visit: Num.increment($.model.visit),
				refreshVersion: 0,
				isReloading: false,
				focusedIndex: null,
				hoveredSparkline: null,
			}).run(RefreshServicesAnomalies.make({})),
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshServices.make({}))
				.run(CompleteServicesReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetryFacets: ($) => $.run(RetryServicesFacets.make({})),
		ToggledFacetOption: ($, { facet, name }) =>
			$.run(
				navigateTo(editFacet($.props.search, paramsOf(facet), (lists) => toggledValue(lists, name))),
			),
		ClickedOnlyFacetOption: ($, { facet, name }) =>
			$.run(navigateTo(editFacet($.props.search, paramsOf(facet), () => onlyValue(name)))),
		ClickedExcludeFacetOption: ($, { facet, name }) =>
			$.run(
				navigateTo(editFacet($.props.search, paramsOf(facet), (lists) => excludedValue(lists, name))),
			),
		// Single-select on a multi-select control: the newly ticked value wins, re-unticking clears.
		ToggledHealthOption: ($, { name }) =>
			$.run(
				navigateTo({
					...$.props.search,
					health: name !== $.props.search.health && isServiceHealth(name) ? name : undefined,
				}),
			),
		ClickedClearAllFilters: ($) =>
			$.run(
				navigateTo({
					...windowOnly($.props.search),
					sortBy: $.props.search.sortBy,
					sortDir: $.props.search.sortDir,
				}),
			),
		ClickedClearServiceFilters: ($) =>
			$.run(
				navigateTo({
					...windowOnly($.props.search),
					groupBy: $.props.search.groupBy,
					sortBy: $.props.search.sortBy,
					sortDir: $.props.search.sortDir,
				}),
			),
		ClickedGroupBy: ($, { groupBy }) =>
			groupBy === $.props.search.groupBy ? $.model : $.run(navigateTo({ ...$.props.search, groupBy })),
		ClickedSort: ($, { key }) => {
			const next = nextServiceSort(serviceSortOf($.props.search), key)
			return $.run(
				navigateTo({
					...$.props.search,
					sortBy: next.key ?? undefined,
					sortDir: next.key === null ? undefined : next.dir,
				}),
			)
		},
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo({
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_PRESET,
				}),
			),
		// Picking a preset drops the absolute bounds from the URL.
		PickedTimeRange: ($, { patch }) => $.run(navigateTo({ ...$.props.search, ...patch })),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		ClickedClearNamespacePin: ($) => $.run(PinNamespace.make({ maybeNamespace: Option.none() })),
		RemovedFilterChip: ($, { param }) => $.run(navigateTo({ ...$.props.search, [param]: undefined })),
		ClickedServiceRow: ($, { serviceName, environment }) =>
			$.run(openService($.props.search, serviceName, environment)),
		// Enter opens the focused row exactly as a click on it does.
		PressedListKey: ($, { key }) => {
			const rows = focusableServices($.props, $.queries)
			const action = listKeyAction(key, $.model.focusedIndex, rows.length)
			if (action._tag === "Focus") {
				const next = $.evolve({ focusedIndex: action.index })
				return action.index === null
					? next
					: next.run(
							HtmlCommand.scrollIntoView(
								ServicesFocusedRow,
								() => Msg.CompletedScrollFocusedRow(),
								{
									block: "nearest",
								},
							),
						)
			}
			const row = action._tag === "Open" ? rows[action.index] : undefined
			return row === undefined
				? $.model
				: $.run(openService($.props.search, row.serviceName, row.environment))
		},
		CompletedScrollFocusedRow: ($) => $.model,
		ClickedServiceLink: ($, { url }) => $.run(Navigate.make({ url, isReplace: false })),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		GotSparkline: ($, { slotId, message }) =>
			$.evolve({ hoveredSparkline: hoverSparkline($.model, slotId, message) }),
		ClickedCopyCommitSha: ($, { sha, serviceName, environment }) =>
			$.run(
				CopyServicesCommitSha.make({
					sha,
					rowUrl: serviceHref($.props.search, serviceName, environment),
				}),
			),
		// The navigation carries the write's outcome, so a failure is not lost with this page.
		CompletedCopyCommitSha: ($, { rowUrl, isCopied }) =>
			$.run(
				Navigate.make({
					url: rowUrl,
					isReplace: false,
					toast: isCopied
						? { type: "success", title: "commit SHA copied", description: "" }
						: { type: "error", title: "Couldn't copy commit sha", description: "" },
				}),
			),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => {
		const hasRows = focusableServices($.props, $.queries).length > 0
		return [
			Subscription.make("services-route", searchHref($.props.search), (href) =>
				Stream.make(Msg.ReadRoute({ href })),
			),
			Subscription.make("services-list-keys", hasRows, (active) =>
				active
					? listKeys({ toMessage: (key) => Msg.PressedListKey({ key }), isBlocked: isDialogOpen })
					: Stream.empty,
			),
			onIslandEvents<Msg>({ revived: () => Msg.Revived() }),
			reportRails(FILTER_RAIL),
		]
	},
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const queries = h.queries
		const window = windowOf(queries.window)
		const pinnedNamespace = props.context.pinnedNamespace
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Services",
					description: DESCRIPTION,
					filters: FiltersRail(
						h,
						{
							search,
							sections: model.filterSections,
							summary: summaryOf(queries),
							pinnedNamespace,
							commitSummaries: commitSummariesOf(queries),
							isCommitLookupSettled: AsyncResult.isSuccess(queries.commitSummaries),
							isWaiting: AsyncData.isRefreshing(facetsData(queries.facets)),
						},
						facetsRead(queries),
					),
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
					actions: TimeControls(h, {
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						isReloading: model.isReloading,
						trigger: (label) =>
							TimeRangePicker(h, {
								key: "services-time-range",
								props: {
									id: "services-time-range",
									label,
									selectedPreset:
										search.timePreset ??
										(search.startTime === undefined ? DEFAULT_PRESET : undefined),
									presets: LONG_RANGE_PRESET_VALUES,
								},
								onEmit: (event) =>
									TimeRangePickerEvents.match(event, {
										PickedRange: ({ patch }) => Msg.PickedTimeRange({ patch }),
										RejectedRange: ({ maxRangeSeconds }) =>
											Msg.RejectedTimeRange({ maxRangeSeconds }),
									}),
							}),
					}),
				},
				[
					ActiveFilterChips(h, { chips: filterChips(search, pinnedNamespace, queries) }),
					HealthGap(h, queries),
					TableArea(h, props, model, queries),
				],
			),
		)
	},
})

/** Every read and write the page needs from the app. */
export const servicesListLayers = [
	ResolveServicesWindow.layer,
	GetServicesOverview.layer,
	ReadTopology.layer,
	GetServicesSparklines.layer,
	GetServicesFacets.layer,
	GetLatencyBaseline.layer,
	ListServicesAnomalies.layer,
	AlertIncidentRows.layer,
	GetCommitSummaries.layer,
	GetCommitDetail.layer,
	ReadSignalPresence.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshServices.layer,
	RefreshServicesAnomalies.layer,
	RetryServicesFacets.layer,
	...setupPromptLayers,
	...appRequestsLayer,
]

export const ServicesListPage = ServicesListPageNoDeps.pipe(Component.provide(servicesListLayers))
