// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Mount, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ChartError, ChartLoading, ChartPlotArea } from "@maple/views/kit/ChartState"
import * as Chart from "@maple/views/kit/charts/Chart"
import {
	ChartRuntime,
	LoadChartRuntime,
	ResolveThemeColors,
	ThemeColors,
} from "@maple/views/kit/charts/ChartEnv"
import { INFRA_METRIC_CHART_HEIGHT, MetricChart } from "@maple/views/kit/charts/InfraMetricChart"
import { LINKED_CURSOR_STYLE, MountLinkedCursor } from "@maple/views/kit/charts/LinkedCursor"
import { Panel } from "@maple/views/kit/Panel"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SeriesRequest } from "../../page/kit/infra-correlation/command"
import {
	getActiveInfraCorrelations,
	type InfraCorrelation,
} from "../../page/kit/infra-correlation/correlations"
import { chartIdOf, requestsOf } from "../../page/kit/infra-correlation/update"
import type { SeriesData } from "../../page/kit/series"
import { ReadCorrelationSeries, ResolveCorrelationWindow } from "../queries/infra-correlation"
import { HostSeriesSummary, K8sChart } from "./InfraCharts"
import { InfraCorrelationEmpty, InfraCorrelationSection } from "./InfraCorrelation"

// The infra correlation panel (Effect UI), as `page/kit/infra-correlation`: the pod, node,
// container or host charts of the record a log sheet or span panel shows. The window is a query
// on the record's instant; each chart is a component with its own series read and chart state.

/** Each chart component's own series label (its `*_METRIC_LABELS`), not the group's chart label. */
const SERIES_LABELS = new Map([
	["container-cpu", "CPU"],
	["container-memory_percent", "Memory / limit"],
	["container-network", "Network I/O"],
	["pod-cpu_usage", "CPU usage"],
	["pod-cpu_limit", "CPU / limit"],
	["pod-memory_limit", "Memory / limit"],
	["node-cpu_usage", "CPU usage"],
	["node-cpu_utilization", "CPU / allocatable"],
	["node-memory_utilization", "Memory / allocatable"],
	["host-cpu", "CPU"],
	["host-memory", "Memory"],
	["host-filesystem", "Disk"],
])

export const CorrelationChartProps = Schema.Struct({
	orgId: Schema.String,
	chartId: Schema.String,
	/** `null` until the panel's window resolves: nothing is read before. */
	request: Schema.NullOr(SeriesRequest),
	/** A Kubernetes metric card, or a host chart in its titled panel. */
	look: Schema.Literals(["k8s", "host"]),
	label: Schema.String,
	showThreshold: Schema.optional(Schema.Boolean),
	isStacked: Schema.Boolean,
	theme: Schema.NullOr(ThemeColors),
	runtime: ChartRuntime,
	timeZone: Schema.String,
})
export type CorrelationChartProps = typeof CorrelationChartProps.Type

const CorrelationChartMessage = UiSchema.TaggedEnum({ GotChart: { message: Chart.Message } })
type CorrelationChartMessage = typeof CorrelationChartMessage.Type

type SeriesResult = AsyncResult.AsyncResult<SeriesData, LoadFailure>

/** The host chart in the correlation's panel: the plot area holds every state. */
export const HostCorrelationChart = <M>(
	h: Html.H<M>,
	props: CorrelationChartProps,
	series: SeriesResult,
	chart: Chart.ChartViewOptions<M>,
) =>
	ChartPlotArea(h, INFRA_METRIC_CHART_HEIGHT).children(
		AsyncResult.matchWithError(series, {
			onInitial: () => ChartLoading(h, { variant: "area" }),
			onDefect: () => ChartLoading(h, { variant: "area" }),
			onError: (failure) => ChartError(h).children(failure.message),
			onSuccess: ({ value, waiting }) =>
				props.theme === null || props.runtime._tag === "Loading"
					? ChartLoading(h, { variant: "area" })
					: MetricChart(h, {
							...chart,
							chartId: props.chartId,
							rows: value.rows,
							unit: value.unit,
							seriesLabel: SERIES_LABELS.get(props.chartId),
							stacked: props.isStacked,
							showThreshold: props.isStacked,
							linkedChartId: props.chartId,
							header: HostSeriesSummary(h),
							isWaiting: waiting,
							plotAreaHeight: INFRA_METRIC_CHART_HEIGHT,
							theme: props.theme,
							timeZone: props.timeZone,
						}),
		}),
	)

/** One chart as drawn for its props, series and chart state. */
export const CorrelationChartBody = <M>(
	h: Html.H<M>,
	props: CorrelationChartProps,
	series: SeriesResult,
	chart: Chart.ChartViewOptions<M>,
) =>
	props.look === "k8s"
		? K8sChart(h, {
				...chart,
				series,
				chartId: props.chartId,
				seriesLabel: SERIES_LABELS.get(props.chartId) ?? props.chartId,
				showThreshold: props.showThreshold,
				linkedChartId: props.chartId,
				theme: props.theme,
				runtime: props.runtime,
				timeZone: props.timeZone,
			})
		: Panel(h, { padded: true }).children(
				h.div.class("mb-1 text-xs font-medium text-foreground").children(props.label),
				HostCorrelationChart(h, props, series, chart),
			)

/** One chart of the panel: its series read and its chart state. */
export const CorrelationChart = Html.component({
	name: "InfraCorrelationChart",
	props: CorrelationChartProps,
	model: Schema.Struct({ chart: Chart.Model }),
	message: CorrelationChartMessage,
	queries: {
		series: {
			query: ReadCorrelationSeries,
			args: ({ props }) =>
				props.request === null ? undefined : { orgId: props.orgId, request: props.request },
		},
	},
}).make({
	init: () => ({ chart: Chart.init() }),
	update: {
		GotChart: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message).model }),
	},
	view: (h, model) =>
		CorrelationChartBody(h, h.props, h.queries.series, {
			model: model.chart,
			onMessage: (message): CorrelationChartMessage => CorrelationChartMessage.GotChart({ message }),
		}),
})

export const InfraCorrelationPanelProps = Schema.Struct({
	orgId: Schema.String,
	resourceAttributes: Schema.Record(Schema.String, Schema.String),
	/** The log's timestamp or the span's start, and the span's duration (0 for a log). */
	anchor: Schema.String,
	spanDurationMs: Schema.Number,
	timeZone: Schema.String,
})
export type InfraCorrelationPanelProps = typeof InfraCorrelationPanelProps.Type

const PanelMessage = UiSchema.TaggedEnum({
	LoadedChartRuntime: { runtime: ChartRuntime },
	ResolvedThemeColors: { colors: ThemeColors },
	MountedLinkedCursor: {},
})

/** Whether a chart draws its threshold line; `undefined` keeps the chart's default. */
const thresholdOf = (kind: InfraCorrelation["kind"], metric: string): boolean | undefined => {
	switch (kind) {
		case "container":
			return metric === "cpu" || metric === "memory_percent"
		case "pod":
			return Str.startsWith("cpu_")(metric) || Str.startsWith("memory_")(metric)
		case "node":
		case "host":
			return undefined
	}
}

const PanelDef = Html.component({
	name: "InfraCorrelationPanel",
	props: InfraCorrelationPanelProps,
	model: Schema.Struct({ runtime: ChartRuntime, theme: Schema.NullOr(ThemeColors) }),
	message: PanelMessage,
	queries: {
		window: {
			query: ResolveCorrelationWindow,
			args: ({ props }) =>
				getActiveInfraCorrelations({ ...props.resourceAttributes }).length === 0
					? undefined
					: {
							anchor: props.anchor,
							spanDurationMs: props.spanDurationMs,
							timeZone: props.timeZone,
						},
		},
	},
})

/** The panel's chart library loads once; its answer is the runtime the charts wait for. */
const loadRuntime = LoadChartRuntime.make({}).pipe(
	Command.map((message) =>
		PanelMessage.LoadedChartRuntime({
			runtime:
				message._tag === "CompletedLoadChartRuntime"
					? ChartRuntime.Ready()
					: ChartRuntime.Failed({ reason: message.reason }),
		}),
	),
)

/**
 * The panel for a record: the hosts and workloads it ran on, as charts. The caller keys it by the
 * record, so another record remounts it and reads its own window.
 */
export const InfraCorrelationPanelNoDeps = PanelDef.make({
	init: ($) => $.set({ runtime: ChartRuntime.Loading(), theme: null }).run(loadRuntime),
	update: {
		LoadedChartRuntime: ($, { runtime }) => $.evolve({ runtime }),
		ResolvedThemeColors: ($, { colors }) => $.evolve({ theme: colors }),
		MountedLinkedCursor: ($) => $.model,
	},
	view: (h, model) => {
		const props = h.props
		const correlations = getActiveInfraCorrelations({ ...props.resourceAttributes })
		if (correlations.length === 0) return InfraCorrelationEmpty(h)
		const window = AsyncResult.isSuccess(h.queries.window) ? h.queries.window.value : null
		const requests = new Map(
			Arr.map(window === null ? [] : requestsOf(correlations, window), ({ chartId, request }) => [
				chartId,
				request,
			]),
		)
		const identity = Arr.join(
			Arr.map(correlations, (correlation) => `${correlation.kind}:${correlation.identifier}`),
			"|",
		)
		const chartOf = (correlation: InfraCorrelation, metric: string, label: string) => {
			const chartId = chartIdOf(correlation, metric)
			return CorrelationChart(h, {
				key: chartId,
				props: {
					orgId: props.orgId,
					chartId,
					request: requests.get(chartId) ?? null,
					look: correlation.kind === "host" ? "host" : "k8s",
					label,
					showThreshold: thresholdOf(correlation.kind, metric),
					isStacked: correlation.kind === "host" && (metric === "cpu" || metric === "memory"),
					theme: model.theme,
					runtime: model.runtime,
					timeZone: props.timeZone,
				},
			})
		}
		return h.div
			.class("contents")
			.onMount(
				ResolveThemeColors({ tokens: [...INFRA_CHART_TOKENS] }).pipe(
					Mount.map((message) => PanelMessage.ResolvedThemeColors({ colors: message.colors })),
				),
			)
			.children(
				h.div
					.key(`${props.anchor}|${identity}`)
					.attrs({ class: "space-y-6", style: styleText(LINKED_CURSOR_STYLE) })
					.onMount(MountLinkedCursor({}).pipe(Mount.map(() => PanelMessage.MountedLinkedCursor())))
					.children(
						Arr.map(correlations, (correlation) =>
							InfraCorrelationSection(
								h,
								correlation,
								h.div
									.class("space-y-3")
									.children(
										Arr.map(correlation.charts, ({ metric, label }) =>
											chartOf(correlation, metric, label),
										),
									),
							),
						),
					),
			)
	},
})

export const InfraCorrelationPanel = InfraCorrelationPanelNoDeps.pipe(
	Component.provide([ResolveCorrelationWindow.layer, ReadCorrelationSeries.layer]),
)
