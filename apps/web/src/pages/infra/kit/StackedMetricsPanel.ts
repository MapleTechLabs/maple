// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Synchronized multi-signal metric strips for infra detail pages (Effect UI).
 * Shares one linked hover cursor and drag-to-zoom controller across every strip in the panel,
 * with per-signal live readout + avg/peak summary in each strip's left rail.
 */
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { asChartUnit } from "@maple/views/charts/definitions/infra-metric"
import { hasPlottableValue, summarizeInfraSeries } from "@maple/views/charts/infra-metric-series"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { INFRA_METRIC_CHART_HEIGHT, MetricChart } from "@maple/views/kit/charts/InfraMetricChart"
import {
	LINKED_CURSOR_STYLE,
	LINKED_ZOOM_CLASS,
	type LinkedCursorMessage,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { ChartEmpty, ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { ANY_SERIES, type ChartAbsolute, formatValueWithUnit } from "@maple/views/lib/infra-chart-units"
import { Array as Arr, Number as Num } from "effect"
import { AsyncResult } from "effect/reactivity"
import { HostSeriesSummary, type SeriesRead } from "../../../kit/InfraCharts"
import { unifiedBucketDomain } from "../service-lens/bucket-domain"
import { formatBytesOfAllocatable, formatCoresOfAllocatable, severityLevel } from "./format"

export type MetricStripSpec<K extends string> = Readonly<{
	metric: K
	label: string
	caption: string
	seriesLabel: string
	series: SeriesRead
	absolute?: ChartAbsolute | undefined
	stacked?: boolean | undefined
	showThreshold?: boolean | undefined
	emptyHint?: string | undefined
}>

export type StackedMetricsPanelInputs<K extends string, M> = Readonly<{
	idPrefix: string
	title?: string | undefined
	headerAction?: View.Content<M> | undefined
	emptyGuide?: View.Content<M> | undefined
	strips: ReadonlyArray<MetricStripSpec<K>>
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onChart: (metric: K, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

const EMPTY_STRIP_HEIGHT = 148
const ALL_EMPTY_PANEL_HEIGHT = 200

const StripSummaryReadout = <K extends string, M>(h: Html.H<M>, strip: MetricStripSpec<K>) => {
	if (!AsyncResult.isSuccess(strip.series)) return null
	const { rows, unit: rawUnit } = strip.series.value
	const unit = asChartUnit(rawUnit)
	const summary = summarizeInfraSeries(rows, strip.stacked === true)
	if (summary.latest === null || summary.avg === null || summary.peak === null) {
		return h.div
			.class("mt-3 border-t border-border-subtle pt-2.5")
			.children(Typography(h, { size: "2xs", tone: "subtle" }).children("No data"))
	}
	const clampedLatest =
		strip.stacked === true && unit === "percent"
			? Num.ReducerMin.combine(1, summary.latest)
			: summary.latest
	const clampedAvg =
		strip.stacked === true && unit === "percent" ? Num.ReducerMin.combine(1, summary.avg) : summary.avg
	const clampedPeak =
		strip.stacked === true && unit === "percent" ? Num.ReducerMin.combine(1, summary.peak) : summary.peak
	const tone = strip.showThreshold === true && unit === "percent" ? severityLevel(clampedLatest) : undefined
	const totalAbsolute = strip.absolute?.totals[ANY_SERIES]
	const absoluteSubline =
		unit === "percent" && strip.absolute !== undefined && totalAbsolute !== undefined && totalAbsolute > 0
			? strip.absolute.unit === "cores"
				? formatCoresOfAllocatable(Num.multiply(clampedLatest, totalAbsolute), totalAbsolute)
				: formatBytesOfAllocatable(Num.multiply(clampedLatest, totalAbsolute), totalAbsolute)
			: undefined
	return h.div.class("mt-3 space-y-1.5 border-t border-border-subtle pt-2.5").children(
		HStack(h, { gap: "1.5", align: "baseline" }).children(
			Typography(h, {
				numeric: true,
				weight: "semibold",
				className: cn(
					"text-base tracking-tight",
					tone !== undefined ? TONE_TEXT[tone] : "text-foreground",
				),
			}).children(formatValueWithUnit(clampedLatest, unit)),
			Typography(h, { size: "3xs", tone: "muted" }).children("latest"),
		),
		absoluteSubline !== undefined &&
			Typography(h, { size: "2xs", tone: "muted", numeric: true, as: "div" }).children(absoluteSubline),
		HStack(h, { wrap: true, className: "gap-x-2.5 gap-y-0.5" }).children(
			Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
				"avg ",
				formatValueWithUnit(clampedAvg, unit),
			),
			Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
				"peak ",
				formatValueWithUnit(clampedPeak, unit),
			),
		),
	)
}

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
				: !hasPlottableValue(series.rows)
					? ChartEmpty(h, { height: EMPTY_STRIP_HEIGHT, hint: strip.emptyHint }, [
							"No data for this metric in this window",
						])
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
		.attrs({ class: "grid grid-cols-1 gap-0 border-t first:border-t-0 lg:grid-cols-[192px_1fr]" })
		.children(
			h.div
				.class("border-b px-1 py-3 lg:border-b-0 lg:border-r lg:pr-4 lg:py-4")
				.children(
					Typography(h, { size: "xs", tone: "foreground", weight: "medium", as: "div" }).children(
						strip.label,
					),
					h.div
						.class("mt-0.5 text-2xs leading-relaxed text-muted-foreground")
						.children(strip.caption),
					StripSummaryReadout(h, strip),
				),
			// Let the strip grow to fit legend + plot + x-axis labels without clipping the next row.
			h.div.class("min-w-0 py-3 lg:pl-4").children(StripChart(h, inputs, strip, xDomain)),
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

const areAllStripsEmpty = <K extends string>(strips: ReadonlyArray<MetricStripSpec<K>>): boolean =>
	strips.length > 0 &&
	Arr.every(
		strips,
		(strip) => AsyncResult.isSuccess(strip.series) && !hasPlottableValue(strip.series.value.rows),
	)

/** Synchronized multi-signal panel: drag across any strip to zoom, hover to align all signals. */
export const StackedMetricsPanel = <K extends string, M>(
	h: Html.H<M>,
	inputs: StackedMetricsPanelInputs<K, M>,
) => {
	const xDomain = sharedDomainOf(inputs.strips)
	const allEmpty = areAllStripsEmpty(inputs.strips)
	const signalSummary = Arr.join(
		Arr.map(inputs.strips, (strip) => strip.label),
		" · ",
	)
	return Panel(h, { className: "overflow-visible" }).children(
		PanelHeader(h, {
			title: inputs.title ?? "Metrics",
			action: HStack(h, { gap: "3", align: "center" }).children(
				inputs.headerAction ?? null,
				!allEmpty &&
					Typography(h, {
						size: "2xs",
						tone: "subtle",
						className: "hidden sm:inline",
					}).children("Drag to zoom"),
				Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
					countLabel(inputs.strips.length, "signal"),
				),
			),
		}),
		h.div
			.attrs({
				class: cn("px-4", !allEmpty && LINKED_ZOOM_CLASS),
				style: styleText(LINKED_CURSOR_STYLE),
			})
			.onMount(MountLinkedZoom({ timeZone: inputs.timeZone }).pipe(Mount.map(inputs.onLinkedCursor)))
			.children(
				allEmpty
					? inputs.emptyGuide !== undefined
						? inputs.emptyGuide
						: h.div
								.class("py-4")
								.children(
									ChartEmpty(h, { height: ALL_EMPTY_PANEL_HEIGHT, hint: signalSummary }, [
										"No metrics recorded in this window",
									]),
								)
					: Arr.map(inputs.strips, (strip) => MetricStripRow(h, inputs, strip, xDomain)),
			),
	)
}
