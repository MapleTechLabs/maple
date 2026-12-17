// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The pods list's component definition: props, Model, messages and the reads. */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import { SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import * as Chart from "@maple/views/kit/charts/Chart"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	ReadRememberedFilterSections,
} from "@maple/views/kit/filters/FilterSections"
import { Number as Num, Array as Arr, Effect, Schema, String as Str, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketSecondsForRange } from "../kit/constants"
import { InfraKubernetesPodsSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import {
	ListInfraPods,
	ListPodFacets,
	PAGE_RESTARTS_LIMIT,
	PodMetric,
	type PodRow,
	ReadPodRestarts,
	ReadPodSeries,
	ReadPodsSummary,
	ReadPodSummary,
} from "../../../queries/kubernetes"
import { FrameFields, reloadSpin, windowArgs } from "../kit/Frame"
import { valueOf } from "../kit/results"
import {
	Facet,
	FilterParam,
	filtersOf,
	PAGE_SIZE,
	pageIndexOf,
	PodScope,
	PodSortKey,
	resolvePeek,
	sortOf,
} from "./derive"

export const DEFAULT_PRESET = "12h"

export const PodsListProps = nativePageProps({ search: InfraKubernetesPodsSearch })
export type PodsListProps = typeof PodsListProps.Type

export const PodsListMessage = UiSchema.TaggedEnum({
	ChangedQuery: { value: Schema.String },
	/** The URL's `q`, read on entry and on every change: a change starts the debounce. */
	ReadQuery: { q: Schema.String },
	ElapsedSearchDebounce: { query: Schema.String },
	ChangedScope: { scope: Schema.optional(PodScope) },
	ClickedShowEnded: {},
	ClickedSort: { key: PodSortKey },
	ToggledFacetOption: { facet: Facet, name: Schema.String },
	ClickedOnlyFacetOption: { facet: Facet, name: Schema.String },
	ClickedExcludeFacetOption: { facet: Facet, name: Schema.String },
	ClickedClearFilters: {},
	RemovedFilterChip: { param: FilterParam },
	ClickedPage: { direction: Schema.Literals([1, -1]) },
	ClickedRetryPods: {},
	ClickedPeekRow: { key: Schema.String },
	StepPeek: { step: Schema.Literals([1, -1]) },
	ClosedPeek: {},
	ClickedRetryPeekSummary: {},
	GotChartMessage: { metric: PodMetric, message: Chart.Message },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedOpenInstall: {},
	ClosedInstall: {},
	ClosedRailSheet: {},
})
export type PodsListMessage = typeof PodsListMessage.Type

export const PodsListModel = Schema.Struct({
	/** The name filter the server sees, 300 ms behind the search box. */
	debouncedQuery: Schema.String,
	/** The index snaps back to 0 whenever the reset key (filters, search, scope, sort) changes. */
	page: Schema.Struct({ resetKey: Schema.String, index: Schema.Number }),
	filterSections: FilterSectionsModel,
	/** The peek's charts by metric: a step redraws in place. */
	charts: Schema.Record(Schema.String, Chart.Model),
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})
export type PodsListModel = typeof PodsListModel.Type

export const DebouncePodsSearch = Command.make(
	"infra-pods/DebounceSearch",
	{ args: { query: Schema.String } },
	({ query }) => Effect.as(Effect.sleep(SEARCH_DEBOUNCE), PodsListMessage.ElapsedSearchDebounce({ query })),
)

export const CompletePodsReloadSpin = reloadSpin("infra-pods/CompleteReloadSpin", (version) =>
	PodsListMessage.CompletedReloadSpin({ version }),
)

export const ReadPodsFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => PodsListMessage.ReadRememberedSections({ remembered })),
	)

const windowFields = <E>(window: AsyncResult.AsyncResult<InfraWindow, E>) =>
	AsyncResult.isSuccess(window) ? window.value.window : undefined

type PeekQueryInput = Readonly<{
	props: PodsListProps
	queries: Readonly<{
		window: AsyncResult.AsyncResult<InfraWindow, unknown>
		pods: AsyncResult.AsyncResult<Readonly<{ data: ReadonlyArray<PodRow> }>, unknown>
	}>
}>

/** The peeked pod's scope over the window, or none while nothing is peeked. */
const peekScopeOf = ({ props, queries }: PeekQueryInput) => {
	const window = windowFields(queries.window)
	const peek = resolvePeek(valueOf(queries.pods)?.data ?? [], props.search.peek)
	return window === undefined || peek === null
		? undefined
		: {
				orgId: props.context.orgId,
				podName: peek.pod.podName,
				namespace: peek.pod.namespace || undefined,
				...window,
			}
}

const peekSeries = (metric: PodMetric) => ({
	query: ReadPodSeries,
	args: (input: PeekQueryInput) => {
		const scope = peekScopeOf(input)
		return Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(scope), (scope) => ({
				...scope,
				metric,
				bucketSeconds: bucketSecondsForRange(scope.startTime, scope.endTime),
			})),
		)
	},
})

export const PodsListDef = Html.component({
	name: "PodsListPage",
	props: PodsListProps,
	model: PodsListModel,
	message: PodsListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		// "Ended" swaps the fleet on screen (lifecycle); the other scopes narrow the live one.
		pods: {
			query: ListInfraPods,
			args: ({ props, model, queries }) => {
				const window = windowFields(queries.window)
				if (window === undefined) return undefined
				const scope = props.search.scope
				const lifecycle: "ended" | "live" = scope === "ended" ? "ended" : "live"
				const query = Str.trim(model.debouncedQuery)
				return {
					orgId: props.context.orgId,
					...window,
					...filtersOf(props.search),
					search: query === "" ? undefined : query,
					scope: scope === "ended" ? undefined : scope,
					lifecycle,
					...sortOf(props.search),
					limit: PAGE_SIZE,
					offset: Num.multiply(
						pageIndexOf(model.page, props.search, model.debouncedQuery),
						PAGE_SIZE,
					),
				}
			},
		},
		/** The restarts of the page on screen, once it has rows. */
		restarts: {
			query: ReadPodRestarts,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				const pods = valueOf(queries.pods)?.data ?? []
				return window === undefined || pods.length === 0
					? undefined
					: {
							orgId: props.context.orgId,
							...window,
							podNames: Arr.map(pods, (pod) => pod.podName),
							limit: PAGE_RESTARTS_LIMIT,
						}
			},
		},
		summary: {
			query: ReadPodsSummary,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
						clusters: props.search.clusters,
						environments: props.search.environments,
						namespaces: props.search.namespaces,
					})),
				)
			},
		},
		facets: {
			query: ListPodFacets,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
					})),
				)
			},
		},
		peekSummary: { query: ReadPodSummary, args: peekScopeOf },
		peekCpuLimit: peekSeries("cpu_limit"),
		peekMemoryLimit: peekSeries("memory_limit"),
		peekCpuUsage: peekSeries("cpu_usage"),
		peekCpuRequest: peekSeries("cpu_request"),
		peekMemoryRequest: peekSeries("memory_request"),
		// The peek's charts paint once the chart library loaded and the theme's colours are read.
		chartRuntime: {
			query: LoadChartRuntime,
			args: (input) => (peekScopeOf(input) === undefined ? undefined : {}),
		},
		themeColors: {
			query: ReadThemeColors,
			args: (input) => (peekScopeOf(input) === undefined ? undefined : { tokens: INFRA_CHART_TOKENS }),
		},
	},
})

export type H = Html.H<PodsListMessage>
