// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local metrics page's Model, messages and reads (`LocalMetricsPage.ts` draws it): the metric
 * catalog as a grid of sparkline cards, filtered by type and search (in SQL) and service (here).
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { LoadChartRuntime, ReadThemeColors } from "@maple/views/kit/charts/ChartQueries"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { METRIC_TYPE_COLORS } from "@maple/views/ui/metric-type.helpers"
import { Array as Arr, Duration, Effect, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { withParams } from "../../../page/contract"
import { queryOf } from "../../../route"
import { NativePageProps, rangeOf } from "../../context"
import { ResolveLocalWindow, type ResolvedWindow } from "../../data/window"
import { MetricsListData } from "./catalog"
import { GridViewport, sparklineGroups, sparklineWindow } from "./derive"
import {
	fetchMetricsList,
	fetchMetricsSummary,
	fetchSparklines,
	MetricSparkline,
	SparklineGroup,
	SummaryRow,
} from "./fetch"

export const FacetParam = Schema.Literals(["type", "service"])
export type FacetParam = typeof FacetParam.Type

export const LocalMetricsModel = Schema.Struct({
	/** The search box: what is typed, a version that retires debounce timers, the last sent value. */
	searchText: Schema.String,
	searchSent: Schema.String,
	searchVersion: Schema.Number,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	sections: FilterSectionsModel,
	isFilterDrawerOpen: Schema.Boolean,
	/** The grid's scroller: width picks the columns, height and offset the drawn rows; 0 before measured. */
	grid: GridViewport,
})
export type LocalMetricsModel = typeof LocalMetricsModel.Type

export const LocalMetricsMessage = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	ChangedSearch: { text: Schema.String },
	ClickedClearSearch: {},
	ElapsedSearchDebounce: { version: Schema.Number },
	ToggledFacetOption: { param: FacetParam, name: Schema.String },
	ClickedClearSidebarFilters: {},
	ClickedClearFilters: {},
	MeasuredGrid: { viewport: GridViewport },
	HoveredSparkline: {},
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedOpenFilters: {},
	ClosedFilters: {},
	/** The grid settled empty: the root reads (or reuses) the metrics presence. */
	SettledEmpty: {},
})
export type LocalMetricsMessage = typeof LocalMetricsMessage.Type

/** Every metrics read; Refresh invalidates it. */
export const MetricsTag = Query.Tag("local-metrics")

const Window = { startTime: Schema.String, endTime: Schema.String, apiBase: Schema.String }

export const ListArgs = {
	type: Schema.NullOr(Schema.String),
	search: Schema.NullOr(Schema.String),
	...Window,
}
export const SummaryArgs = { service: Schema.NullOr(Schema.String), ...Window }
export const SparklinesArgs = {
	groups: Schema.Array(SparklineGroup),
	bucketSeconds: Schema.Number,
	...Window,
}

const common = { error: LoadFailure, staleTime: Duration.infinity, tags: [MetricsTag] } as const

const provideHttp =
	<A, B, E>(run: (args: A) => Effect.Effect<B, E, HttpClient.HttpClient>) =>
	(http: HttpClient.HttpClient) =>
	(args: A) =>
		Effect.provideService(run(args), HttpClient.HttpClient, http)

const bounds = (args: Readonly<{ startTime: string; endTime: string }>) => ({
	startTime: args.startTime,
	endTime: args.endTime,
})

export class ReadMetricsList extends Query.Service<ReadMetricsList>()("local/ReadMetricsList", {
	args: ListArgs,
	success: MetricsListData,
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Schema.Struct.Type<typeof ListArgs>) =>
				fetchMetricsList(
					{ type: args.type ?? undefined, search: args.search ?? undefined },
					bounds(args),
					args.apiBase,
				),
			),
		),
	)
}

export class ReadMetricsSummary extends Query.Service<ReadMetricsSummary>()("local/ReadMetricsSummary", {
	args: SummaryArgs,
	success: Schema.Array(SummaryRow),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Schema.Struct.Type<typeof SummaryArgs>) =>
				fetchMetricsSummary(args.service ?? undefined, bounds(args), args.apiBase),
			),
		),
	)
}

export class ReadMetricsSparklines extends Query.Service<ReadMetricsSparklines>()(
	"local/ReadMetricsSparklines",
	{ args: SparklinesArgs, success: Schema.Array(MetricSparkline), ...common },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Schema.Struct.Type<typeof SparklinesArgs>) =>
				fetchSparklines(args.groups, bounds(args), args.bucketSeconds, args.apiBase),
			),
		),
	)
}

export class RefreshMetrics extends Command.Service<RefreshMetrics>()("local/RefreshMetrics", {
	invalidates: () => [MetricsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteMetricsReloadSpin = Command.make(
	"local/CompleteMetricsReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalMetricsMessage.CompletedReloadSpin({ version })),
)

export const WaitMetricsSearch = Command.make(
	"local/WaitMetricsSearch",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), LocalMetricsMessage.ElapsedSearchDebounce({ version })),
)

/** The colours the sparklines resolve: the type palette and the fallback. */
export const THEME_TOKENS = [...METRIC_TYPE_COLORS.values(), "var(--chart-1)"]

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

/** The view's filters: service (here, never in SQL), type and the search (in SQL). */
export const metricsFiltersOf = (props: NativePageProps) => {
	const query = searchParamsOf(props)
	return {
		service: query.get("service") || undefined,
		type: query.get("type") || undefined,
		search: query.get("q") || undefined,
	}
}

export const hashSearchOf = (props: NativePageProps): string => searchParamsOf(props).get("q") ?? ""

type WindowResult = AsyncResult.AsyncResult<ResolvedWindow>

const windowArgs = (props: NativePageProps, window: WindowResult) =>
	AsyncResult.isSuccess(window) ? { ...window.value.window, apiBase: props.context.env.apiBase } : undefined

export const listArgsOf = (props: NativePageProps, window: WindowResult) => {
	const base = windowArgs(props, window)
	if (base === undefined) return undefined
	const { type, search } = metricsFiltersOf(props)
	return { type: type ?? null, search: search ?? null, ...base }
}

export const summaryArgsOf = (props: NativePageProps, window: WindowResult) => {
	const base = windowArgs(props, window)
	return base === undefined ? undefined : { service: metricsFiltersOf(props).service ?? null, ...base }
}

/** The sparklines of the listed metrics (the last list's while a new one loads); none for an empty list. */
export const sparklinesArgsOf = (
	props: NativePageProps,
	window: WindowResult,
	list: AsyncResult.AsyncResult<MetricsListData, LoadFailure>,
) => {
	const base = windowArgs(props, window)
	if (base === undefined || !AsyncResult.isSuccess(window)) return undefined
	const data = AsyncResult.value(list)
	if (data._tag === "None") return undefined
	const groups = sparklineGroups(data.value.entries)
	if (groups.length === 0) return undefined
	const { bucketSeconds } = sparklineWindow(data.value.entries, window.value.window, window.value.nowMs)
	return { groups, bucketSeconds, ...base }
}

/** The service-filtered entries the grid shows (the service filter never re-runs SQL). */
export const visibleEntriesOf = (
	props: NativePageProps,
	list: AsyncResult.AsyncResult<MetricsListData, LoadFailure>,
) => {
	const data = AsyncResult.value(list)
	if (data._tag === "None") return []
	const { service } = metricsFiltersOf(props)
	return service === undefined
		? data.value.entries
		: Arr.filter(data.value.entries, (entry) => entry.serviceNames.includes(service))
}

export const LocalMetricsDef = Html.component({
	name: "LocalMetricsPage",
	props: NativePageProps,
	model: LocalMetricsModel,
	message: LocalMetricsMessage,
	queries: {
		window: {
			query: ResolveLocalWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		list: { query: ReadMetricsList, args: ({ props, queries }) => listArgsOf(props, queries.window) },
		summary: {
			query: ReadMetricsSummary,
			args: ({ props, queries }) => summaryArgsOf(props, queries.window),
		},
		sparklines: {
			query: ReadMetricsSparklines,
			args: ({ props, queries }) => sparklinesArgsOf(props, queries.window, queries.list),
		},
		// The grid paints once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localMetricsDataLayers = [
	ResolveLocalWindow.layer,
	ReadMetricsList.layer,
	ReadMetricsSummary.layer,
	ReadMetricsSparklines.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshMetrics.layer,
] as const
