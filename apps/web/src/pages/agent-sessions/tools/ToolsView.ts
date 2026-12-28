/** The Tools tab's view: the toolbar, scope, strip, chart and table, or their loading and error states. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { presetSpanLabel } from "@maple/ui/lib/time-preset"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { type PresenceState, presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { chartBucketSecondsBetween } from "@maple/views/lib/infra-chart-units"
import {
	fillSeriesBuckets,
	metricSpark,
	rankSeriesKeys,
	scopeSummary,
	toolSeriesColors,
} from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import type { TimeWindow } from "../../../data/time-range"
import {
	DEFAULT_TOOL_PRESET,
	selectedMetric,
	selectedPercentile,
	type ToolPercentile,
	type ToolSeriesPoint,
} from "../../../kit/tools/model"
import { DashboardPage } from "../../../kit/DashboardPage"
import { MetricStrip, MetricStripLoading } from "../../../kit/MetricStrip"
import { ScopeRow } from "../../../kit/ScopeRow"
import { SeriesChart } from "../../../kit/SeriesChart"
import { SignalEmptyState } from "../../../kit/SignalEmptyState"
import { FacetSelect, ToolToolbar } from "../../../kit/ToolToolbar"
import type { AgentWindow } from "../../../queries/agent-evals"
import type { Breakdowns, Facets, ToolSeries, TotalsResult } from "../../../queries/agent-tools"
import { AgentSessionsTabs, isRefreshing, matchRead, TimeActions } from "../Parts"
import { ToolsMessage, type ToolsModel, type ToolsProps } from "./messages"
import { ToolsTable } from "./ToolsTable"

type H = Html.H<ToolsMessage>
type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

export type ToolsReads = Readonly<{
	window: AsyncResult.AsyncResult<AgentWindow, unknown>
	series: Read<ToolSeries>
	scopeSeries: Read<ToolSeries>
	totals: Read<TotalsResult>
	breakdowns: Read<Breakdowns>
	facets: Read<Facets>
	tabTotals: Read<TotalsResult>
	tabBreakdowns: Read<Breakdowns>
	presence: Read<SignalPresences>
	chartRuntime: AsyncResult.AsyncResult<unknown, unknown>
	themeColors: AsyncResult.AsyncResult<ThemeColors, unknown>
}>

type ViewData = Readonly<{ props: ToolsProps; model: ToolsModel; queries: ToolsReads }>

export const bucketSecondsOf = (window: TimeWindow): number =>
	chartBucketSecondsBetween(toEpochMs(window.startTime), toEpochMs(window.endTime))

const valueOf = <A>(read: Read<A>): A | undefined => (AsyncResult.isSuccess(read) ? read.value : undefined)
const failureOf = <A>(read: Read<A>): LoadFailure | undefined =>
	matchRead(read, { onEmpty: () => undefined, onFailure: (failure) => failure, onData: () => undefined })

/** The tab strip's counts: the bare window's sessions and tools (the page's own reads when unfiltered). */
const tabCounts = (queries: ToolsReads) => ({
	sessions: valueOf(queries.tabTotals)?.allSessions,
	tools: valueOf(queries.tabBreakdowns)?.tools.length,
})

const presenceState = (presence: Read<SignalPresences>): PresenceState =>
	presenceOf(
		matchRead<SignalPresences, AsyncData.AsyncData<SignalPresences, LoadFailure>>(presence, {
			onEmpty: () => AsyncData.Loading(),
			onFailure: (error) => AsyncData.Failure({ error }),
			onData: (data) => AsyncData.Success({ data }),
		}),
		"traces",
	)

/** The per-tool sparks and swatches, from the split series while it splits by tool. */
const toolLanes = (
	series: ReadonlyArray<ToolSeriesPoint>,
	isModels: boolean,
	percentile: ToolPercentile,
	window: TimeWindow,
) => {
	const keys = [...new Set(Arr.map(series, (point) => point.seriesKey))]
	const sparks = new Map(
		isModels
			? []
			: Arr.map(
					keys,
					(key) =>
						[
							key,
							// Buckets with no calls are absent from the read: zeros keep the days in place.
							metricSpark(
								fillSeriesBuckets(
									Arr.filter(series, (point) => point.seriesKey === key),
									toEpochMs(window.startTime),
									toEpochMs(window.endTime),
									bucketSecondsOf(window),
								),
								"calls",
								percentile,
							),
						] as const,
				),
	)
	const colors = isModels ? new Map<string, string>() : toolSeriesColors(rankSeriesKeys(series))
	return { sparks, colors }
}

const Toolbar = (h: H, { props, model, queries }: ViewData) => {
	const facets = valueOf(queries.facets)
	const select = (facet: "service" | "model" | "env", options: Facets["services"]) =>
		FacetSelect(h, {
			id: `agent-tools-${facet}`,
			label: facet,
			value: props.search[facet],
			options,
			onPick: (value) => ToolsMessage.PickedFacet({ facet, value }),
		})
	return ToolToolbar(h, {
		nameSearch: {
			value: model.searchInput,
			inputId: "agent-tools-search",
			onInput: (value) => ToolsMessage.ChangedSearchInput({ value }),
			onClear: ToolsMessage.ChangedSearchInput({ value: "" }),
		},
		selects: [
			select("service", facets?.services ?? []),
			select("model", facets?.models ?? []),
			select("env", facets?.environments ?? []),
		],
		isFailingOnly: props.search.failing === true,
		onToggleFailingOnly: ToolsMessage.ToggledFailingOnly(),
		isWaiting: isRefreshing(queries.totals),
	})
}

const Loading = (h: H) =>
	VStack(h, { gap: "5", className: "pt-3" }).children(
		Skeleton(h, { className: "mx-(--page-gutter) h-8 max-w-2xl" }),
		MetricStripLoading(h),
		Skeleton(h, { className: "mx-(--page-gutter) h-56" }),
		Skeleton(h, { className: "mx-(--page-gutter) h-80" }),
	)

const Loaded = (h: H, data: ViewData, totals: TotalsResult, window: AgentWindow, theme: ThemeColors) => {
	const { props, model, queries } = data
	const { search, context } = props
	const timeZone = context.timeZone
	const metric = selectedMetric(search)
	const percentile = selectedPercentile(search)
	const isWaiting = isRefreshing(queries.totals)
	const series = valueOf(queries.series) ?? { data: [], seriesKind: "tool" as const }
	const scope = valueOf(queries.scopeSeries)
	const scopeSeries =
		scope === undefined
			? []
			: fillSeriesBuckets(
					scope.data,
					toEpochMs(window.window.startTime),
					toEpochMs(window.window.endTime),
					bucketSecondsOf(window.window),
				)
	const rows = valueOf(queries.breakdowns)?.tools ?? []
	const lanes = toolLanes(series.data, series.seriesKind === "model", percentile, window.window)
	const tabs = tabCounts(queries)
	const body: ReadonlyArray<View.Content<ToolsMessage>> =
		tabs.tools === 0
			? [
					h.div.class("contents").children(
						SignalEmptyState(h, {
							signal: "traces",
							presence: presenceState(queries.presence),
							nowMs: window.nowMs,
							timeZone,
							noun: "agent tool calls",
							purpose: "See every tool your AI agents call, with volume, latency and failures.",
							guideDocs: "agentSessions",
							className: "px-(--page-gutter) py-16",
						}),
					),
				]
			: [
					ScopeRow(h, {
						chips: [
							...(search.tool === undefined
								? []
								: [{ kind: "tool" as const, value: search.tool }]),
							...(search.model === undefined
								? []
								: [{ kind: "model" as const, value: search.model }]),
						],
						summary: scopeSummary(
							totals.current,
							Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.calls)),
						),
						onRemove: (chip) => ToolsMessage.RemovedScopeChip({ kind: chip.kind }),
						onClearAll: ToolsMessage.ClickedClearScope(),
					}),
					MetricStrip(h, {
						totals: totals.current,
						previous: totals.previous,
						series: scopeSeries,
						metric,
						percentile,
						allSessions: totals.allSessions,
						windowLabel:
							search.startTime !== undefined
								? "period"
								: presetSpanLabel(search.timePreset ?? DEFAULT_TOOL_PRESET),
						onSelectMetric: (next) => ToolsMessage.ClickedMetric({ metric: next }),
						percentileHighlight: model.percentileHighlight,
						onPickPercentile: (next, index) =>
							ToolsMessage.ClickedPercentile({ percentile: next, index }),
						onArrowPercentile: (index) => ToolsMessage.ArrowedPercentile({ index }),
					}),
					SeriesChart(h, {
						chartId: "agent-tools-scope-chart",
						series: scopeSeries,
						metric,
						percentile,
						tool: search.tool,
						model: search.model,
						isLoading: scope === undefined && failureOf(queries.scopeSeries) === undefined,
						failure: failureOf(queries.scopeSeries),
						isWaiting,
						theme,
						timeZone,
						chart: model.chart,
						onChart: (message) => ToolsMessage.GotChartMessage({ message }),
					}),
					ToolsTable(h, {
						rows,
						percentile,
						search,
						sort: model.tableSort,
						onSort: (key) => ToolsMessage.ClickedTableSort({ key }),
						sparkFor: (tool) => lanes.sparks.get(tool) ?? [],
						colorFor: (tool) => lanes.colors.get(tool),
						sparkColor: resolveColor(theme, "--primary"),
						onSpark: () => ToolsMessage.GotSparkMessage(),
						isLoading:
							!AsyncResult.isSuccess(queries.breakdowns) &&
							failureOf(queries.breakdowns) === undefined,
						failure: failureOf(queries.breakdowns),
						onRetry: ToolsMessage.ClickedReload(),
						isWaiting,
						nowMs: window.nowMs,
						timeZone,
					}),
				]
	return VStack(h).children(Toolbar(h, data), ...body)
}

const Body = (h: H, data: ViewData) =>
	matchRead(data.queries.totals, {
		onEmpty: () => Loading(h),
		// The loaded view runs edge to edge; the error sits in the page gutter like the Sessions tab.
		onFailure: (failure) =>
			h.div.class("p-4").children(
				ErrorState(h, {
					failure,
					title: "Couldn't load agent tool analytics",
					onRetry: ToolsMessage.ClickedReload(),
				}),
			),
		onData: (totals) => {
			const { window, chartRuntime, themeColors } = data.queries
			return AsyncResult.isSuccess(window) &&
				(AsyncResult.isSuccess(chartRuntime) || AsyncResult.isFailure(chartRuntime)) &&
				AsyncResult.isSuccess(themeColors)
				? Loaded(h, data, totals, window.value, themeColors.value)
				: Loading(h)
		},
	})

export const ToolsView = (h: H, data: ViewData) => {
	const { props, model, queries } = data
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value.window : null
	return h.div.class("contents").children(
		DashboardPage(
			h,
			{
				title: "Agent sessions",
				actions: TimeActions(h, {
					pickerId: "agent-tools-time-range",
					search: props.search,
					window,
					timeZone: props.context.timeZone,
					isReloading: model.isReloading,
					isFailed: false,
					onReset: ToolsMessage.ClickedResetTimeRange(),
					onReload: ToolsMessage.ClickedReload(),
					onPicked: (patch) => ToolsMessage.PickedTimeRange({ patch }),
					onRejected: ToolsMessage.RejectedTimeRange(),
				}),
				tabs: AgentSessionsTabs(h, {
					active: "tools",
					search: props.search,
					hasEvals: props.context.hasLlmEvals === true,
					counts: tabCounts(queries),
				}),
				scrollClassName: "p-0",
			},
			[Body(h, data)],
		),
	)
}
