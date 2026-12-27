/** `/metrics/$metricName`: one metric's explorer. One instance per metric; search changes arrive as props. */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { AREA_CHART_TOKENS } from "@maple/views/charts/area-chart"
import { HEATMAP_TOKENS } from "@maple/views/charts/heatmap-chart"
import { encodeJson } from "@maple/views/data/request-key"
import { ChartLoading } from "@maple/views/kit/ChartState"
import * as Chart from "@maple/views/kit/charts/Chart"
import { CopyStatus } from "@maple/views/kit/CopyButton"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { chartUnitFromOtel } from "@maple/views/lib/otel-units"
import { metricTypeLabel } from "@maple/views/kit/metric-type.helpers"
import { Number as Num, Option, Result, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { behindToastContent } from "../dashboards/model/kit/store"
import { docsUrl } from "../../kit/docs"
import { PRESET_VALUES } from "../../kit/time-range-picker"
import { canWidenTimeRange, type PresetValue, WIDEN_PATCH } from "../../kit/time-controls"
import { AppRoute, hrefOf } from "../../route"
import { MetricSearch, MetricSearchAggregation } from "../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { DetailTitle } from "../../kit/DetailHeader"
import { savedViewsLayers, SavedViewsEvents, SavedViewsNoDeps } from "../../kit/SavedViews"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { ReadWhereKeyValues } from "../../queries/where-values"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	type AttributeKeysArgs,
	type DraftArgs,
	GetMetricAttributeKeys,
	GetMetricBreakdown,
	GetMetricDistribution,
	GetMetricExemplars,
	GetMetricResourceKeys,
	GetMetricScopes,
	GetMetricTimeseries,
	ReadDashboardChoices,
} from "../../queries/metric-detail"
import { ListMetrics, ResolveMetricsWindow } from "../../queries/metrics"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { ADD_TO_DASHBOARD_CLOSED, AddToDashboard, explorerTimeRangeOf } from "./add-to-dashboard"
import { AddToDashboardDialog } from "./AddToDashboardDialog"
import { RefreshMetrics } from "./browse-messages"
import {
	appendWhereFilter,
	breakdownGroupBy,
	buildBreakdownDraft,
	buildMetricExplorerDraft,
	type CatalogSummary,
	chartComparison,
	chartQuery,
	SERVICE_KEY,
	summarizeCatalogRows,
} from "./detail-derive"
import {
	AddMetricWidget,
	BuildMetricAlertLink,
	CompleteMetricReloadSpin,
	CopyMetricLink,
	CreateMetricDashboard,
	DebounceMetricWhere,
	HoldMetricLinkStatus,
	MetricDetailMessage,
} from "./detail-messages"
import {
	type DetailState,
	ExemplarsPanel,
	GraduationActions,
	GROUP_BY_NONE_LABEL,
	MetadataPanel,
	matchRead,
	MetricBreakdown,
	MetricChart,
	QueryControls,
} from "./DetailView"
import { isHistogramType, pickedCell } from "./exemplars"
import { metricViewsExplorer } from "./saved-views"
import type { MetricRow } from "./shared"

export const MetricDetailProps = nativePageProps({ metricName: Schema.String, search: MetricSearch })
type MetricDetailProps = typeof MetricDetailProps.Type
type Search = typeof MetricSearch.Type

export const DETAIL_DEFAULT_PRESET: PresetValue = "24h"
/** The catalog rows the page reads for its metric name. */
export const CATALOG_ROWS = 1000
const THEME_TOKENS = [...AREA_CHART_TOKENS, ...HEATMAP_TOKENS]

export const MetricDetailModel = Schema.Struct({
	/** The URL's search as last read: an outside change resyncs the where and step drafts. */
	routeHref: Schema.String,
	/** The where clause as typed; committed to the URL 400 ms after the last edit. */
	whereInput: Schema.String,
	whereGeneration: Schema.Number,
	/** The step interval as typed; committed on blur or Enter. */
	stepInput: Schema.String,
	chart: Chart.Model,
	distributionChart: Chart.Model,
	/** The heatmap cell the exemplars list is narrowed to, and the scope it was picked in. */
	selectedCell: Schema.NullOr(Schema.String),
	selectedScope: Schema.NullOr(Schema.String),
	copyLink: Schema.Struct({ status: CopyStatus, generation: Schema.Number }),
	addToDashboard: AddToDashboard,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type MetricDetailModel = typeof MetricDetailModel.Type

const metricHref = (metricName: string, search: Search) => hrefOf(AppRoute.Metric({ metricName, search }))

/** Back to the browse page with the time range only. */
export const backToMetricsHref = (search: Search): string =>
	hrefOf(
		AppRoute.Metrics({
			search: { startTime: search.startTime, endTime: search.endTime, timePreset: search.timePreset },
		}),
	)

export const entryModel = (props: MetricDetailProps): MetricDetailModel => ({
	routeHref: metricHref(props.metricName, props.search),
	whereInput: props.search.where ?? "",
	whereGeneration: 0,
	stepInput: props.search.step ?? "",
	chart: Chart.init(),
	distributionChart: Chart.init(),
	selectedCell: null,
	selectedScope: null,
	copyLink: { status: "idle", generation: 0 },
	addToDashboard: ADD_TO_DASHBOARD_CLOSED,
	refreshVersion: 0,
	isReloading: false,
})

type ResolvedWindow = Readonly<{ startTime: string; endTime: string }>

const windowOf = (result: AsyncResult.AsyncResult<{ readonly window: ResolvedWindow }, unknown>) =>
	AsyncResult.isSuccess(result) ? result.value.window : null

/** The breakdown key: the URL's `bd`, else `service.name`. */
export const breakdownKeyOf = (search: Search): string => search.bd ?? SERVICE_KEY

/** The catalog summary once the catalog has rows for this metric (and the URL's type). */
const summaryFrom = (
	catalog: AsyncResult.AsyncResult<ReadonlyArray<MetricRow>, unknown>,
	props: MetricDetailProps,
): CatalogSummary | null =>
	AsyncResult.isSuccess(catalog)
		? summarizeCatalogRows(catalog.value, props.metricName, props.search.type)
		: null

/** A histogram whose URL asks for the bucket heatmap. */
const showsDistribution = (search: Search, summary: CatalogSummary) =>
	isHistogramType(summary.metricType) && search.display === "distribution"

/** Exemplars and the distribution ignore the aggregation and grouping: the filters decide them. */
const scopeArgs = (
	orgId: string,
	window: ResolvedWindow,
	summary: CatalogSummary,
	search: Search,
): DraftArgs => ({
	orgId,
	...window,
	query: { ...buildMetricExplorerDraft(summary, search), groupBy: [], seriesLimit: undefined },
})

/** The scope a heatmap pick belongs to: another scope is other cells. */
const scopeKeyOf = (args: DraftArgs) => encodeJson(args)

/** The metric over the window, for the reads the filters do not narrow: its keys and its scopes. */
const catalogArgs = (
	props: MetricDetailProps,
	windowRead: AsyncResult.AsyncResult<{ readonly window: ResolvedWindow }, unknown>,
	catalog: AsyncResult.AsyncResult<ReadonlyArray<MetricRow>, unknown>,
): AttributeKeysArgs | undefined => {
	const window = windowOf(windowRead)
	const summary = summaryFrom(catalog, props)
	return window === null || summary === null
		? undefined
		: {
				orgId: props.context.orgId,
				...window,
				metricName: summary.metricName,
				metricType: summary.metricType,
			}
}

/** The page's reads; each one's args come from the URL, the window and the catalog summary. */
const MetricDetailDef = Html.component({
	name: "MetricDetailPage",
	props: MetricDetailProps,
	model: MetricDetailModel,
	message: MetricDetailMessage,
	queries: {
		window: {
			query: ResolveMetricsWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DETAIL_DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		catalog: {
			query: ListMetrics,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				return window === null
					? undefined
					: {
							orgId: props.context.orgId,
							search: props.metricName,
							metricType: undefined,
							limit: CATALOG_ROWS,
							...window,
						}
			},
		},
		attributeKeys: {
			query: GetMetricAttributeKeys,
			args: ({ props, queries }) => catalogArgs(props, queries.window, queries.catalog),
		},
		resourceKeys: {
			query: GetMetricResourceKeys,
			args: ({ props, queries }) => catalogArgs(props, queries.window, queries.catalog),
		},
		scopes: {
			query: GetMetricScopes,
			args: ({ props, queries }) => catalogArgs(props, queries.window, queries.catalog),
		},
		timeseries: {
			query: GetMetricTimeseries,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				const summary = summaryFrom(queries.catalog, props)
				return window === null || summary === null
					? undefined
					: {
							orgId: props.context.orgId,
							...window,
							query: chartQuery(buildMetricExplorerDraft(summary, props.search)),
							comparison: chartComparison(props.search.compare),
						}
			},
		},
		breakdown: {
			query: GetMetricBreakdown,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				const summary = summaryFrom(queries.catalog, props)
				return window === null || summary === null
					? undefined
					: {
							orgId: props.context.orgId,
							...window,
							query: buildBreakdownDraft(
								buildMetricExplorerDraft(summary, props.search),
								breakdownGroupBy(breakdownKeyOf(props.search)),
							),
						}
			},
		},
		exemplars: {
			query: GetMetricExemplars,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				const summary = summaryFrom(queries.catalog, props)
				return window === null || summary === null
					? undefined
					: scopeArgs(props.context.orgId, window, summary, props.search)
			},
		},
		distribution: {
			query: GetMetricDistribution,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				const summary = summaryFrom(queries.catalog, props)
				return window === null || summary === null || !showsDistribution(props.search, summary)
					? undefined
					: scopeArgs(props.context.orgId, window, summary, props.search)
			},
		},
		// The picked cell's own exemplars: more than a bucket's top few, in the cell's range.
		cellExemplars: {
			query: GetMetricExemplars,
			args: ({ props, model, queries }) => {
				const window = windowOf(queries.window)
				const summary = summaryFrom(queries.catalog, props)
				if (window === null || summary === null || !showsDistribution(props.search, summary))
					return undefined
				const scope = scopeArgs(props.context.orgId, window, summary, props.search)
				const cell =
					model.selectedCell === null ||
					model.selectedScope !== scopeKeyOf(scope) ||
					!AsyncResult.isSuccess(queries.distribution)
						? null
						: pickedCell(queries.distribution.value.rows, model.selectedCell)
				return cell === null ? undefined : { ...scope, cell }
			},
		},
		dashboards: { query: ReadDashboardChoices, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The charts paint once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

type Queries = Parameters<Parameters<typeof MetricDetailDef.view>[0]>[0]["queries"]
type H = Html.H<MetricDetailMessage>

const summaryOf = (queries: Queries, props: MetricDetailProps) => summaryFrom(queries.catalog, props)

/** The picked cell while it is still drawn in the scope it was picked in. */
const liveSelectedCell = (props: MetricDetailProps, model: MetricDetailModel, queries: Queries) => {
	const window = windowOf(queries.window)
	const summary = summaryOf(queries, props)
	if (model.selectedCell === null || window === null || summary === null) return null
	const scope = scopeKeyOf(scopeArgs(props.context.orgId, window, summary, props.search))
	return model.selectedScope === scope &&
		AsyncResult.isSuccess(queries.distribution) &&
		pickedCell(queries.distribution.value.rows, model.selectedCell) !== null
		? model.selectedCell
		: null
}

const stateOf = (props: MetricDetailProps, model: MetricDetailModel, queries: Queries): DetailState => ({
	metricName: props.metricName,
	display: props.search.display === "distribution" ? "distribution" : "line",
	groupBy:
		props.search.groupBy === undefined || props.search.groupBy === ""
			? GROUP_BY_NONE_LABEL
			: props.search.groupBy,
	breakdownKey: breakdownKeyOf(props.search),
	comparison: props.search.compare ?? "none",
	window: windowOf(queries.window),
	nowMs: AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0,
	timeZone: props.context.timeZone,
	whereInput: model.whereInput,
	stepInput: model.stepInput,
	chart: model.chart,
	distributionChart: model.distributionChart,
	selectedCell: liveSelectedCell(props, model, queries),
	copyLinkStatus: model.copyLink.status,
	attributeKeys: queries.attributeKeys,
	resourceKeys: queries.resourceKeys,
	scopes: queries.scopes,
	timeseries: queries.timeseries,
	breakdown: queries.breakdown,
	exemplars: queries.exemplars,
	cellExemplars: queries.cellExemplars,
	distribution: queries.distribution,
	theme:
		AsyncResult.isSuccess(queries.themeColors) && AsyncResult.isSuccess(queries.chartRuntime)
			? queries.themeColors.value
			: null,
})

const Loading = (h: H) =>
	h.div
		.class("space-y-4")
		.children(
			Skeleton(h, { className: "h-14 w-full" }),
			ChartLoading(h, { variant: "area", height: 320 }),
		)

const NoData = (h: H, metricName: string, search: MetricDetailProps["search"]) =>
	EmptyMessage(h, { dashed: true, className: "flex flex-col items-center p-12" }).children(
		Typography(h, { tone: "foreground", weight: "medium", as: "p" }).children(
			"No data for this metric in this window",
		),
		h.p
			.class("mt-2 max-w-md")
			.children(
				Typography(h, { mono: true }).children(metricName),
				" has no datapoints in this window. Widen the time range, or check that the service emitting it is still running.",
			),
		h.div
			.class("mt-4")
			.children(
				EmptyActions(h).children(
					canWidenTimeRange(search, DETAIL_DEFAULT_PRESET) &&
						Button(h, { variant: "outline", size: "sm" }, ["Widen time range"]).on(
							"click",
							MetricDetailMessage.PickedTimeRange({ patch: WIDEN_PATCH }),
						),
					DocsLink(h, docsUrl("metrics")),
				),
			),
	)

const Content = (
	h: H,
	props: MetricDetailProps,
	model: MetricDetailModel,
	queries: Queries,
	summary: CatalogSummary,
) => {
	const draft = buildMetricExplorerDraft(summary, props.search)
	const state = stateOf(props, model, queries)
	return VStack(h, { gap: "4" }).children(
		GraduationActions(h, state),
		AddToDashboardDialog(
			h,
			model.addToDashboard,
			props.metricName,
			AsyncResult.isSuccess(queries.dashboards) ? queries.dashboards.value : [],
		),
		QueryControls(h, state, summary, draft),
		h.div
			.class("grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]")
			.children(
				VStack(h, { gap: "4", shrink: true }).children(
					MetricChart(h, state, draft, summary.unit),
					ExemplarsPanel(
						h,
						state,
						chartUnitFromOtel(summary.unit, summary.metricName),
						showsDistribution(props.search, summary),
					),
					MetricBreakdown(h, state, draft, summary.unit),
				),
				MetadataPanel(h, state, summary),
			),
	)
}

/** The header's Views control over the metric and its query. */
const ViewsControl = (h: H, props: MetricDetailProps) => {
	const explorer = metricViewsExplorer([props.metricName, props.search])
	return SavedViewsNoDeps(h, {
		props: {
			id: "metric-views",
			surface: explorer.surface,
			current: explorer.current,
			hrefOf: explorer.hrefOf,
		},
		onEmit: (event) =>
			SavedViewsEvents.match(event, {
				OpenedView: ({ url, search }) =>
					MetricDetailMessage.OpenedSavedView({
						url,
						where: typeof search["where"] === "string" ? search["where"] : "",
						step: typeof search["step"] === "string" ? search["step"] : "",
					}),
				RequestedToast: ({ type, title, description }) =>
					MetricDetailMessage.RequestedToast({ type, title, description }),
			}),
	})
}

const isSearchAggregation = Schema.is(MetricSearchAggregation)

/** The page's own URL changes replace the history entry; a picked range pushes. */
const navigateTo = (props: MetricDetailProps, search: Search, isReplace = true) =>
	Navigate.make({ url: metricHref(props.metricName, search), isReplace })

/**
 * The URL's search with the Where box as typed. A pick inside the box's debounce would otherwise
 * navigate with the old filter, and the route read would then put that back over the typed one.
 */
const searchWithWhereDraft = (props: MetricDetailProps, whereInput: string): Search => ({
	...props.search,
	where: whereInput === "" ? undefined : whereInput,
})

export const metricDetailImpl = {
	init: ($) => $.set(entryModel($.props)),
	update: {
		ReadRoute: ($, { href, where, step }) =>
			href === $.model.routeHref
				? $.model
				: $.evolve({ routeHref: href, whereInput: where, stepInput: step }),
		// Each pick carries the Where draft and, with a new generation, drops its pending debounce.
		PickedAggregation: ($, { value }) =>
			isSearchAggregation(value)
				? $.evolve({ whereGeneration: Num.increment($.model.whereGeneration) }).run(
						navigateTo($.props, {
							...searchWithWhereDraft($.props, $.model.whereInput),
							agg: value,
						}),
					)
				: $.model,
		PickedGroupBy: ($, { value }) =>
			$.evolve({ whereGeneration: Num.increment($.model.whereGeneration) }).run(
				navigateTo($.props, {
					...searchWithWhereDraft($.props, $.model.whereInput),
					groupBy: value === GROUP_BY_NONE_LABEL ? undefined : value,
				}),
			),
		PickedComparison: ($, { value }) =>
			$.evolve({ whereGeneration: Num.increment($.model.whereGeneration) }).run(
				navigateTo($.props, {
					...searchWithWhereDraft($.props, $.model.whereInput),
					compare: value === "previous_period" ? value : undefined,
				}),
			),
		PickedBreakdownKey: ($, { value }) =>
			$.evolve({ whereGeneration: Num.increment($.model.whereGeneration) }).run(
				navigateTo($.props, { ...searchWithWhereDraft($.props, $.model.whereInput), bd: value }),
			),
		RequestedWhere: ($, { expression }) => {
			const whereGeneration = Num.increment($.model.whereGeneration)
			return $.evolve({ whereInput: expression, whereGeneration }).run(
				DebounceMetricWhere.make({ generation: whereGeneration }),
			)
		},
		// A new generation drops the pending debounce, so the where navigates once.
		SubmittedWhere: ($) =>
			$.evolve({ whereGeneration: Num.increment($.model.whereGeneration) }).run(
				navigateTo($.props, searchWithWhereDraft($.props, $.model.whereInput)),
			),
		CompletedWhereDebounce: ($, { generation }) =>
			generation === $.model.whereGeneration
				? $.run(navigateTo($.props, searchWithWhereDraft($.props, $.model.whereInput)))
				: $.model,
		ChangedStepInput: ($, { value }) => $.evolve({ stepInput: value }),
		CommittedStepInput: ($) =>
			$.model.stepInput === ($.props.search.step ?? "")
				? $.model
				: $.evolve({ whereGeneration: Num.increment($.model.whereGeneration) }).run(
						navigateTo($.props, {
							...searchWithWhereDraft($.props, $.model.whereInput),
							step: $.model.stepInput === "" ? undefined : $.model.stepInput,
						}),
					),
		ChangedChartDisplay: ($, { display }) =>
			$.evolve({
				selectedCell: null,
				whereGeneration: Num.increment($.model.whereGeneration),
			}).run(
				navigateTo($.props, {
					...searchWithWhereDraft($.props, $.model.whereInput),
					display: display === "distribution" ? "distribution" : undefined,
				}),
			),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		// A picked cell narrows the exemplars; picking it again, or empty space, clears it.
		GotDistributionChartMessage: ($, { message }) => {
			const distributionChart = Chart.update($.model.distributionChart, message)
			if (message._tag !== "SelectedChartPoint") return $.evolve({ distributionChart })
			const current = liveSelectedCell($.props, $.model, $.queries)
			const window = windowOf($.queries.window)
			const summary = summaryOf($.queries, $.props)
			const scope =
				window === null || summary === null
					? null
					: scopeKeyOf(scopeArgs($.props.context.orgId, window, summary, $.props.search))
			const selectedCell = Option.match(message.maybeKey, {
				onNone: () => null,
				onSome: (key) => (key === current ? null : key),
			})
			return $.evolve({ distributionChart, selectedCell, selectedScope: scope })
		},
		ClearedCellSelection: ($) => $.evolve({ selectedCell: null }),
		ClickedExemplar: ($, { traceId, spanId, timestamp }) =>
			$.run(
				Navigate.make({
					url: hrefOf(AppRoute.Trace({ traceId, search: { spanId, t: timestamp } })),
					isReplace: false,
				}),
			),
		ClickedBreakdownValue: ($, { groupBy, value }) => {
			const where = appendWhereFilter($.model.whereInput, groupBy, value)
			// The box too: a filter the URL already has is no route change to read it back from.
			return $.evolve({
				whereInput: where,
				whereGeneration: Num.increment($.model.whereGeneration),
			}).run(navigateTo($.props, { ...$.props.search, where: where === "" ? undefined : where }))
		},
		ClickedCreateAlert: ($) => {
			const summary = summaryOf($.queries, $.props)
			return summary === null
				? $.model
				: $.run(
						BuildMetricAlertLink.make({
							query: buildMetricExplorerDraft(summary, $.props.search),
							title: $.props.metricName,
						}),
					)
		},
		BuiltAlertLink: ($, { url }) => $.run(Navigate.make({ url, isReplace: false })),
		ClickedCopyLink: ($) => {
			const generation = Num.increment($.model.copyLink.generation)
			return $.evolve({ copyLink: { ...$.model.copyLink, generation } }).run(
				CopyMetricLink.make({ generation }),
			)
		},
		CompletedCopyLink: ($, { generation, isCopied }) =>
			generation === $.model.copyLink.generation
				? $.evolve({ copyLink: { generation, status: isCopied ? "copied" : "error" } }).run(
						HoldMetricLinkStatus.make({ generation }),
					)
				: $.model,
		CompletedCopyLinkHold: ($, { generation }) =>
			generation === $.model.copyLink.generation
				? $.evolve({ copyLink: { generation, status: "idle" } })
				: $.model,
		ClickedAddToDashboard: ($) => $.evolve({ addToDashboard: { ...$.model.addToDashboard, open: true } }),
		// A write in flight keeps the dialog open, so its answer never navigates a dismissed one.
		ClosedAddToDashboard: ($) =>
			$.model.addToDashboard.busy._tag !== "Idle"
				? $.model
				: $.evolve({ addToDashboard: { ...$.model.addToDashboard, open: false } }),
		ChangedNewDashboardName: ($, { value }) =>
			$.evolve({ addToDashboard: { ...$.model.addToDashboard, newName: value } }),
		ClickedDashboard: ($, { dashboardId }) => {
			const summary = summaryOf($.queries, $.props)
			const dialog = $.model.addToDashboard
			return summary === null || dialog.busy._tag !== "Idle"
				? $.model
				: $.evolve({
						addToDashboard: { ...dialog, busy: { _tag: "Adding", dashboardId }, error: null },
					}).run(
						AddMetricWidget.make({
							orgId: $.props.context.orgId,
							dashboardId,
							draft: buildMetricExplorerDraft(summary, $.props.search),
							declaredUnit: summary.unit,
							comparison: chartComparison($.props.search.compare),
						}),
					)
		},
		// A blank name or a create in flight does nothing.
		ClickedCreateDashboard: ($) => {
			const summary = summaryOf($.queries, $.props)
			const dialog = $.model.addToDashboard
			const name = Str.trim(dialog.newName)
			return name === "" || dialog.busy._tag !== "Idle" || summary === null
				? $.model
				: $.evolve({ addToDashboard: { ...dialog, busy: { _tag: "Creating" }, error: null } }).run(
						CreateMetricDashboard.make({
							orgId: $.props.context.orgId,
							name,
							draft: buildMetricExplorerDraft(summary, $.props.search),
							declaredUnit: summary.unit,
							comparison: chartComparison($.props.search.compare),
							timeRange: explorerTimeRangeOf($.props.search, DETAIL_DEFAULT_PRESET),
						}),
					)
		},
		CompletedAddWidget: ($, { dashboardId, result }) => {
			const dialog = $.model.addToDashboard
			if (dialog.busy._tag !== "Adding" || dialog.busy.dashboardId !== dashboardId) return $.model
			return Result.match(result, {
				onSuccess: (sync) =>
					$.evolve({ addToDashboard: { ...dialog, busy: { _tag: "Idle" }, open: false } }).run(
						openedDashboard(dashboardId, sync === "Behind"),
					),
				onFailure: (failure) =>
					$.evolve({
						addToDashboard: {
							...dialog,
							busy: { _tag: "Idle" },
							error: { title: "Couldn't add widget", failure },
						},
					}),
			})
		},
		CompletedCreateDashboard: ($, { result }) => {
			const dialog = $.model.addToDashboard
			if (dialog.busy._tag !== "Creating") return $.model
			return Result.match(result, {
				onSuccess: (dashboardId) =>
					$.evolve({ addToDashboard: { ...dialog, busy: { _tag: "Idle" }, open: false } }).run(
						openedDashboard(dashboardId, false),
					),
				onFailure: (failure) =>
					$.evolve({
						addToDashboard: {
							...dialog,
							busy: { _tag: "Idle" },
							error: { title: "Couldn't create dashboard", failure },
						},
					}),
			})
		},
		// The window re-reads up to now; a window that cannot move (a custom range) refetches its reads.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMetrics.make({}))
				.run(CompleteMetricReloadSpin.make({ version: refreshVersion }))
		},
		ClickedRetryChart: ($) => $.run(RefreshMetrics.make({})),
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.evolve({ whereGeneration: Num.increment($.model.whereGeneration) }).run(
				navigateTo($.props, {
					...searchWithWhereDraft($.props, $.model.whereInput),
					startTime: undefined,
					endTime: undefined,
					timePreset: DETAIL_DEFAULT_PRESET,
				}),
			),
		PickedTimeRange: ($, { patch }) =>
			$.evolve({ whereGeneration: Num.increment($.model.whereGeneration) }).run(
				navigateTo(
					$.props,
					{ ...searchWithWhereDraft($.props, $.model.whereInput), ...patch },
					false,
				),
			),
		// The Foldkit page dropped a range wider than allowed without a toast.
		RejectedTimeRange: ($) => $.model,
		// A picked view replaces the where and step drafts, and a debounce still pending from the
		// old where draft must not put it back over the view's filter.
		OpenedSavedView: ($, { url, where, step }) =>
			$.evolve({
				whereInput: where,
				stepInput: step,
				whereGeneration: Num.increment($.model.whereGeneration),
			}).run(Navigate.make({ url, isReplace: false })),
		RequestedToast: ($, { type, title, description }) =>
			$.run(ShowToast.make({ type, title, description })),
	},
	subscriptions: ($) => {
		const href = metricHref($.props.metricName, $.props.search)
		return [
			Subscription.make("metric-route", href, (next) =>
				Stream.make(
					MetricDetailMessage.ReadRoute({
						href: next,
						where: $.props.search.where ?? "",
						step: $.props.search.step ?? "",
					}),
				),
			),
			reportBreadcrumbs([
				{ label: "Metrics", href: backToMetricsHref($.props.search) },
				{ label: $.props.metricName },
			]),
		]
	},
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const queries = h.queries
		const window = windowOf(queries.window)
		const summary = summaryOf(queries, props)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					width: "full",
					// A metric name is an identifier, so it is set in mono like elsewhere.
					titleContent: DetailTitle(h, {
						kind: ["Metric", summary === null ? null : metricTypeLabel(summary.metricType)],
						title: [Typography(h, { mono: true }).children(props.metricName)],
						titleText: props.metricName,
					}),
					actions: HStack(h, { gap: "2", wrap: true }).children(
						ViewsControl(h, props),
						TimeControls(h, {
							search,
							defaultPreset: DETAIL_DEFAULT_PRESET,
							window,
							timeZone: props.context.timeZone,
							onReset: MetricDetailMessage.ClickedResetTimeRange(),
							onReload: MetricDetailMessage.ClickedReload(),
							isReloading: model.isReloading,
							trigger: (label) =>
								TimeRangePicker(h, {
									props: {
										id: "metric-time-range",
										label,
										selectedPreset:
											search.timePreset ??
											(search.startTime === undefined
												? DETAIL_DEFAULT_PRESET
												: undefined),
										presets: PRESET_VALUES,
										startTime: search.startTime,
										endTime: search.endTime,
									},
									onEmit: (event) =>
										TimeRangePickerEvents.match(event, {
											PickedRange: ({ patch }) =>
												MetricDetailMessage.PickedTimeRange({ patch }),
											RejectedRange: () => MetricDetailMessage.RejectedTimeRange(),
										}),
								}),
						}),
					),
				},
				[
					matchRead(queries.catalog, {
						onEmpty: () => Loading(h),
						onFailure: (failure) =>
							ErrorState(h, {
								failure,
								title: "Couldn't load metric",
								onRetry: MetricDetailMessage.ClickedReload(),
							}),
						onData: () =>
							summary === null
								? NoData(h, props.metricName, props.search)
								: Content(h, props, model, queries, summary),
					}),
				],
			),
		)
	},
} satisfies Parameters<typeof MetricDetailDef.make>[0]

/** A widget landed: the dashboard opens, with the behind toast when this tab's sync lags. */
const openedDashboard = (dashboardId: string, isBehind: boolean) =>
	Navigate.make({
		url: hrefOf(
			AppRoute.Dashboard({
				dashboardId: AppRoute.Dashboard.fields.dashboardId.make(dashboardId),
				search: {},
			}),
		),
		isReplace: false,
		...(isBehind ? { toast: behindToastContent } : undefined),
	})

export const MetricDetailPageNoDeps = MetricDetailDef.make(metricDetailImpl)

export const metricDetailLayers = [
	ResolveMetricsWindow.layer,
	ListMetrics.layer,
	GetMetricAttributeKeys.layer,
	GetMetricResourceKeys.layer,
	GetMetricScopes.layer,
	GetMetricTimeseries.layer,
	GetMetricBreakdown.layer,
	GetMetricExemplars.layer,
	GetMetricDistribution.layer,
	ReadDashboardChoices.layer,
	ReadWhereKeyValues.layer,
	RefreshMetrics.layer,
	AddMetricWidget.layer,
	CreateMetricDashboard.layer,
	BuildMetricAlertLink.layer,
	...savedViewsLayers,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	...appRequestsLayer,
] as const

export const MetricDetailPage = MetricDetailPageNoDeps.pipe(Component.provide(metricDetailLayers))
