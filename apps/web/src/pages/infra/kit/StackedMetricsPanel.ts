/**
 * Synchronized multi-signal metric strips for infra detail pages (Effect UI).
 * Shares one linked hover cursor, synced multi-strip readout, and drag-to-zoom controller across
 * every strip in the panel, with per-signal live readout + avg/peak summary in each strip's rail.
 */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { asChartUnit } from "@maple/views/charts/definitions/infra-metric"
import {
	hasPlottableValue,
	infraSeriesBucketValues,
	summarizeInfraBuckets,
} from "@maple/views/charts/infra-metric-series"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { INFRA_METRIC_CHART_HEIGHT, MetricChart } from "@maple/views/kit/charts/InfraMetricChart"
import {
	encodeLinkedReadout,
	LINKED_CURSOR_STYLE,
	LINKED_CURSOR_TIME_ATTR,
	LINKED_READOUT_ATTR,
	LINKED_READOUT_HOVER_LABEL,
	LINKED_READOUT_SUBLINE_ATTR,
	LINKED_READOUT_VALUE_ATTR,
	LINKED_ZOOM_CLASS,
	type LinkedCursorMessage,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { LinkButton } from "@maple/views/kit/Button"
import { ChartEmpty, ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { ANY_SERIES, type ChartAbsolute, formatValueWithUnit } from "@maple/views/lib/infra-chart-units"
import { Array as Arr, Number as Num } from "effect"
import { AsyncResult } from "effect/reactivity"
import { chartFailureTitle, HostSeriesSummary, type SeriesRead } from "../../../kit/InfraCharts"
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
	exploreHref?: string | undefined
	exploreLabel?: string | undefined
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
	/** Try again on a failed strip. */
	onRetry: M
}>

const EMPTY_STRIP_HEIGHT = 148
const ALL_EMPTY_PANEL_HEIGHT = 200

const clampValue = (value: number, stacked: boolean, unit: ReturnType<typeof asChartUnit>): number =>
	stacked && unit === "percent" ? Num.ReducerMin.combine(1, value) : value

const formatAbsoluteSubline = (
	value: number,
	unit: ReturnType<typeof asChartUnit>,
	absolute: ChartAbsolute | undefined,
): string | undefined => {
	const totalAbsolute = absolute?.totals[ANY_SERIES]
	if (unit !== "percent" || absolute === undefined || totalAbsolute === undefined || totalAbsolute <= 0)
		return undefined
	return absolute.unit === "cores"
		? formatCoresOfAllocatable(Num.multiply(value, totalAbsolute), totalAbsolute)
		: formatBytesOfAllocatable(Num.multiply(value, totalAbsolute), totalAbsolute)
}

const StripSummaryReadout = <K extends string, M>(
	h: Html.H<M>,
	strip: MetricStripSpec<K>,
	hiddenKeys: ReadonlyArray<string>,
) => {
	if (!AsyncResult.isSuccess(strip.series)) return null
	const { rows, unit: rawUnit } = strip.series.value
	const unit = asChartUnit(rawUnit)
	const isStacked = strip.stacked === true
	const bucketPoints = infraSeriesBucketValues(rows, isStacked, hiddenKeys)
	const summary = summarizeInfraBuckets(bucketPoints)
	if (summary.latest === null || summary.avg === null || summary.peak === null) {
		return h.div
			.class("mt-3 border-t border-border-subtle pt-2.5")
			.children(
				Typography(h, { size: "2xs", tone: "subtle" }).children(
					hasPlottableValue(rows) ? "All series hidden" : "No data",
				),
			)
	}
	const clampedLatest = clampValue(summary.latest, isStacked, unit)
	const clampedAvg = clampValue(summary.avg, isStacked, unit)
	const clampedPeak = clampValue(summary.peak, isStacked, unit)
	const tone = strip.showThreshold === true && unit === "percent" ? severityLevel(clampedLatest) : undefined
	const defaultValue = formatValueWithUnit(clampedLatest, unit)
	const absoluteSubline = formatAbsoluteSubline(clampedLatest, unit, strip.absolute)
	const encodedReadout = encodeLinkedReadout(
		Arr.map(bucketPoints, (point) => {
			const clamped = clampValue(point.value, isStacked, unit)
			return {
				ms: point.ms,
				value: formatValueWithUnit(clamped, unit),
				subline: formatAbsoluteSubline(clamped, unit, strip.absolute),
			}
		}),
	)
	return h.div
		.attrs({
			class: "group/readout mt-3 space-y-1.5 border-t border-border-subtle pt-2.5",
			[LINKED_READOUT_ATTR]: encodedReadout,
		})
		.children(
			h.div.class("space-y-1.5 group-data-[hovering=true]/readout:hidden").children(
				HStack(h, { gap: "1.5", align: "baseline" }).children(
					Typography(h, {
						numeric: true,
						weight: "semibold",
						className: cn(
							"text-base tracking-tight",
							tone !== undefined ? TONE_TEXT[tone] : "text-foreground",
						),
					}).children(defaultValue),
					Typography(h, { size: "3xs", tone: "muted" }).children("latest"),
				),
				absoluteSubline !== undefined &&
					Typography(h, { size: "2xs", tone: "muted", numeric: true, as: "div" }).children(
						absoluteSubline,
					),
			),
			h.div.class("hidden space-y-1.5 group-data-[hovering=true]/readout:block").children(
				HStack(h, { gap: "1.5", align: "baseline" }).children(
					Typography(h, {
						numeric: true,
						weight: "semibold",
						className: "text-base tracking-tight text-foreground",
					}).attr(LINKED_READOUT_VALUE_ATTR, ""),
					Typography(h, { size: "3xs", tone: "muted" }).children(LINKED_READOUT_HOVER_LABEL),
				),
				strip.absolute !== undefined &&
					Typography(h, {
						size: "2xs",
						tone: "muted",
						numeric: true,
						as: "div",
						className: "empty:hidden",
					}).attr(LINKED_READOUT_SUBLINE_ATTR, ""),
			),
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
	const failed = (failure: LoadFailure) =>
		ChartError(h, {
			height: INFRA_METRIC_CHART_HEIGHT,
			failure,
			title: chartFailureTitle(strip.label),
			onRetry: inputs.onRetry,
		})
	return AsyncResult.matchWithError(strip.series, {
		onInitial: () => ChartLoading(h, { variant: "area", height: INFRA_METRIC_CHART_HEIGHT }),
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onError: failed,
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
) => {
	const chartModel = inputs.charts[strip.metric] ?? inputs.initChart
	const exploreLabel = strip.exploreLabel ?? `Open ${strip.label} in Metrics Explorer`
	return h.section
		.key(strip.metric)
		.attrs({ class: "grid grid-cols-1 gap-0 border-t first:border-t-0 lg:grid-cols-[192px_1fr]" })
		.children(
			h.div.class("border-b px-1 py-3 lg:border-b-0 lg:border-r lg:pr-4 lg:py-4").children(
				HStack(h, { gap: "2", align: "center", justify: "between" }).children(
					Typography(h, {
						size: "xs",
						tone: "foreground",
						weight: "medium",
						truncate: true,
						className: "min-w-0",
					}).children(strip.label),
					strip.exploreHref !== undefined &&
						LinkButton(
							h,
							{
								href: strip.exploreHref,
								variant: "ghost",
								size: "icon-xs",
								className: "shrink-0 -my-1 -mr-1.5",
							},
							[Icon(h, "ChartLineIcon", { size: 12 })],
						).attrs({ "aria-label": exploreLabel, title: exploreLabel }),
				),
				h.div.class("mt-0.5 text-2xs leading-relaxed text-muted-foreground").children(strip.caption),
				StripSummaryReadout(h, strip, chartModel.hiddenKeys),
			),
			// Let the strip grow to fit legend + plot + x-axis labels without clipping the next row.
			h.div.class("min-w-0 py-3 lg:pl-4").children(StripChart(h, inputs, strip, xDomain)),
		)
}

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

/** Synchronized multi-signal panel: drag across any strip to zoom, hover to align and read all signals. */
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
	return Panel(h, { className: "overflow-visible" })
		.attr("style", styleText(LINKED_CURSOR_STYLE))
		.onMount(MountLinkedZoom({ timeZone: inputs.timeZone }).pipe(Mount.map(inputs.onLinkedCursor)))
		.children(
			PanelHeader(h, {
				title: inputs.title ?? "Metrics",
				scope: Badge(h, {
					variant: "meta",
					size: "xs",
					mono: true,
					className: "tabular-nums empty:hidden",
				}).attr(LINKED_CURSOR_TIME_ATTR, ""),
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
				})
				.children(
					allEmpty
						? inputs.emptyGuide !== undefined
							? inputs.emptyGuide
							: h.div
									.class("py-4")
									.children(
										ChartEmpty(
											h,
											{ height: ALL_EMPTY_PANEL_HEIGHT, hint: signalSummary },
											["No metrics recorded in this window"],
										),
									)
						: Arr.map(inputs.strips, (strip) => MetricStripRow(h, inputs, strip, xDomain)),
				),
		)
}
