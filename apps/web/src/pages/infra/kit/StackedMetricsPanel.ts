// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Synchronized multi-signal metric strips for infra detail pages (Effect UI).
 * Shares one linked hover cursor and drag-to-zoom controller across every strip in the panel.
 */
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { INFRA_METRIC_CHART_HEIGHT, MetricChart } from "@maple/views/kit/charts/InfraMetricChart"
import {
	LINKED_CURSOR_STYLE,
	LINKED_ZOOM_CLASS,
	type LinkedCursorMessage,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import type { ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { HostSeriesSummary, type SeriesRead } from "../../../kit/InfraCharts"
import { unifiedBucketDomain } from "../service-lens/bucket-domain"

export type MetricStripSpec<K extends string> = Readonly<{
	metric: K
	label: string
	caption: string
	seriesLabel: string
	series: SeriesRead
	absolute?: ChartAbsolute | undefined
	stacked?: boolean | undefined
	showThreshold?: boolean | undefined
}>

export type StackedMetricsPanelInputs<K extends string, M> = Readonly<{
	idPrefix: string
	title?: string | undefined
	headerAction?: View.Content<M> | undefined
	strips: ReadonlyArray<MetricStripSpec<K>>
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onChart: (metric: K, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

const StripChart = <K extends string, M>(
	h: Html.H<M>,
	inputs: StackedMetricsPanelInputs<K, M>,
	strip: MetricStripSpec<K>,
	xDomain: ReadonlyArray<string> | undefined,
) => {
	const theme = inputs.theme
	const chartId = `${inputs.idPrefix}-${strip.metric}`
	return AsyncResult.matchWithError(strip.series, {
		onInitial: () => ChartLoading(h, { variant: "area", height: INFRA_METRIC_CHART_HEIGHT }),
		onDefect: () => ChartLoading(h, { variant: "area", height: INFRA_METRIC_CHART_HEIGHT }),
		onError: (failure) => ChartError(h, { height: INFRA_METRIC_CHART_HEIGHT }).children(failure.message),
		onSuccess: ({ value: series, waiting }) =>
			theme === null || inputs.runtime._tag === "Loading"
				? ChartLoading(h, { variant: "area", height: INFRA_METRIC_CHART_HEIGHT })
				: MetricChart(h, {
						model: inputs.charts[strip.metric] ?? inputs.initChart,
						onMessage: (message) => inputs.onChart(strip.metric, message),
						chartId,
						rows: series.rows,
						unit: series.unit,
						xDomain,
						seriesLabel: strip.seriesLabel,
						absolute: strip.absolute,
						stacked: strip.stacked,
						showThreshold: strip.showThreshold,
						linkedChartId: chartId,
						header: HostSeriesSummary(h),
						isWaiting: waiting,
						plotAreaHeight: INFRA_METRIC_CHART_HEIGHT,
						theme,
						timeZone: inputs.timeZone,
					}),
	})
}

const MetricStripRow = <K extends string, M>(
	h: Html.H<M>,
	inputs: StackedMetricsPanelInputs<K, M>,
	strip: MetricStripSpec<K>,
	xDomain: ReadonlyArray<string> | undefined,
) =>
	h.section
		.key(strip.metric)
		.attrs({ class: "grid grid-cols-1 gap-0 border-t first:border-t-0 lg:grid-cols-[160px_1fr]" })
		.children(
			h.div
				.class("border-b px-1 py-3 lg:border-b-0 lg:border-r lg:py-5")
				.children(
					Typography(h, { size: "xs", tone: "foreground", weight: "medium", as: "div" }).children(
						strip.label,
					),
					h.div
						.class("mt-1 text-2xs leading-relaxed text-muted-foreground")
						.children(strip.caption),
				),
			// Let the strip grow to fit legend + plot + x-axis labels without clipping the next row.
			h.div.class("min-w-0 py-2 lg:pl-4").children(StripChart(h, inputs, strip, xDomain)),
		)

const sharedDomainOf = <K extends string>(
	strips: ReadonlyArray<MetricStripSpec<K>>,
): ReadonlyArray<string> | undefined => {
	const bucketLists = Arr.flatMap(strips, (strip) =>
		AsyncResult.isSuccess(strip.series) ? [Arr.map(strip.series.value.rows, (row) => row.bucket)] : [],
	)
	const domain = unifiedBucketDomain(bucketLists)
	return domain.length > 0 ? domain : undefined
}

/** Synchronized multi-signal panel: drag across any strip to zoom, hover to align all signals. */
export const StackedMetricsPanel = <K extends string, M>(
	h: Html.H<M>,
	inputs: StackedMetricsPanelInputs<K, M>,
) => {
	const xDomain = sharedDomainOf(inputs.strips)
	return Panel(h, { className: "overflow-visible" }).children(
		PanelHeader(h, {
			title: inputs.title ?? "Metrics",
			action: HStack(h, { gap: "4", align: "center" }).children(
				inputs.headerAction ?? null,
				Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
					countLabel(inputs.strips.length, "signal"),
				),
			),
		}),
		h.div
			.attrs({ class: cn("px-4", LINKED_ZOOM_CLASS), style: styleText(LINKED_CURSOR_STYLE) })
			.onMount(MountLinkedZoom({ timeZone: inputs.timeZone }).pipe(Mount.map(inputs.onLinkedCursor)))
			.children(Arr.map(inputs.strips, (strip) => MetricStripRow(h, inputs, strip, xDomain))),
	)
}
