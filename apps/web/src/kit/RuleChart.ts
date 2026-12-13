// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type {
	AlertCheckDocument,
	AlertComparator,
	AlertIncidentDocument,
	AlertRulePreviewResponse,
	AlertSignalType,
} from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { formatBucketLabel } from "@maple/ui/lib/format"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import {
	type Band,
	clipToDomain,
	GHOST_KEY,
	mergeGhost,
	projectChecks,
	projectPreview,
	resolveChartDomain,
	resolveSource,
	SIGNAL_SOURCE_LABEL,
	SINGLE_KEY,
	type SignalSource,
} from "@maple/web-data/alerts/chart-series"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { ChartEmpty, ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import type { ChartViewOptions } from "@maple/views/kit/charts/Chart"
import { resolveColor, type ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { DateTime, Option, Number as Num, Array as Arr, Record as Rec } from "effect"
import { RAIL_CELLS, RuleChartRail } from "./RuleChartRail"
import { RuleChartNotes } from "./RuleChartNotes"
import { SeriesLegend } from "./SeriesLegend"
import { asFiniteNumber as num } from "@maple/views/charts/timeseries-rows"

// The alert rule chart (Effect UI): the rule's signal against its thresholds, with incidents and
// no-data windows as bands, its notes and the checks' rail.

/** The tokens the rule chart's series, thresholds and chrome resolve to. */
export const RULE_CHART_TOKENS: ReadonlyArray<string> = [
	"--chart-1",
	"--severity-warn",
	"--severity-info",
	"--severity-error",
	"--muted-foreground",
	"--chart-p50",
	"--chart-p95",
	"--chart-p99",
	"--border",
	"--background",
]

// Blue in both themes: `--chart-1` is the dark theme's orange, the warning threshold's colour.
const SIGNAL_TOKEN = "--chart-p50"
const CHART_HEIGHT = 300

export type RuleChartInputs<M> = ChartViewOptions<M> &
	Readonly<{
		chartId: string
		colors: ThemeColors
		timeZone: string
		preview: AlertRulePreviewResponse | null
		checks?: ReadonlyArray<AlertCheckDocument>
		incidents?: ReadonlyArray<AlertIncidentDocument>
		showWouldFire?: boolean
		threshold: number
		thresholdUpper?: number | null
		criticalThreshold?: number | null
		comparator: AlertComparator
		signalType: AlertSignalType
		window: Readonly<{ min: number; max: number }>
		source?: SignalSource
		railCoverage?: string
		selectedBucket?: number | null
		/** The rail cells are buttons when set. */
		onSelectBucket?: (index: number | null) => M
		isLoading?: boolean
		/** Said in place of the loading skeleton, whose drawn trend reads like data (the rule editor). */
		loadingText?: string
		/** Said when there is nothing to chart and nothing failed, in place of "No data in this window". */
		emptyText?: Readonly<{ title: string; hint?: string | undefined }>
		error?: string | null
		className?: string
	}>

/** The incidents over the window, clipped; an open one runs to its hold or the window's end. */
const incidentBandsOf = (
	incidents: ReadonlyArray<AlertIncidentDocument>,
	domain: Readonly<{ min: number; max: number }>,
) =>
	clipToDomain(
		Arr.map(incidents, (incident) => ({
			x1:
				Option.getOrUndefined(DateTime.make(incident.firstTriggeredAt))?.epochMilliseconds ??
				Number.NaN,
			x2: incident.resolvedAt
				? (Option.getOrUndefined(DateTime.make(incident.resolvedAt))?.epochMilliseconds ?? Number.NaN)
				: incident.heldSince
					? toEpochMs(incident.heldSince)
					: domain.max,
			open: incident.status === "open",
		})),
		domain,
	)

const plain = (bands: ReadonlyArray<Band>) => Arr.map(bands, (band) => ({ x1: band.x1, x2: band.x2 }))

/** The signal chart, its threshold caption and notes, and the checks' rail when there are checks. */
export const RuleChart = <M>(h: Html.H<M>, inputs: RuleChartInputs<M>) => {
	const checks = inputs.checks ?? []
	const incidents = inputs.incidents ?? []
	const { threshold, signalType } = inputs
	const thresholdUpper = inputs.thresholdUpper ?? null
	const criticalThreshold = inputs.criticalThreshold ?? null
	const { domain, clampedToPreview } = resolveChartDomain(inputs.window, inputs.preview?.truncatedToStart, {
		hasOverlays: checks.length > 0 || incidents.length > 0,
	})
	const previewChart = projectPreview(inputs.preview, domain.max)
	const checksChart = projectChecks(checks)
	const { source, fellBack, bothAvailable } = resolveSource(inputs.source, {
		preview: previewChart.hasPoints,
		checks: checksChart.hasPoints,
	})
	const seriesKeys = source === "preview" ? previewChart.seriesKeys : [SINGLE_KEY]
	const isMultiSeries = source === "preview" && previewChart.isMultiSeries
	const noDataBands: ReadonlyArray<Band> =
		source === "preview" ? clipToDomain(previewChart.noDataBands, domain) : []
	const primary = source === "preview" ? previewChart.rows : checksChart.rows
	const merged =
		source === "none" || isMultiSeries || !bothAvailable
			? { rows: primary, divergence: null }
			: mergeGhost(
					primary,
					source === "preview" ? checksChart.rows : previewChart.rows,
					Num.divideUnsafe(Num.subtract(domain.max, domain.min), RAIL_CELLS),
				)
	// A point outside the window would draw past the plot, over the axis labels.
	const chartData = Arr.filter(merged.rows, (row) => {
		const t = num(row.t)
		return t >= domain.min && t <= domain.max
	})
	const hasSignal = chartData.length > 0
	const first = Arr.get(chartData, 0)
	const second = Arr.get(chartData, 1)
	const bucketSeconds =
		inputs.preview != null
			? inputs.preview.bucketSeconds
			: first._tag === "Some" && second._tag === "Some"
				? Num.divideUnsafe(Num.subtract(num(second.value.t), num(first.value.t)), 1000)
				: undefined
	const axisContext = {
		rangeMs: Num.subtract(domain.max, domain.min),
		bucketSeconds,
		timeZone: inputs.timeZone,
	}
	const formatTime = (value: number, mode: "tick" | "tooltip") =>
		formatBucketLabel(DateTime.formatIso(DateTime.makeUnsafe(value)), axisContext, mode)
	const seriesColors = resolveSeriesColors(seriesKeys)
	const otherSource: SignalSource = source === "preview" ? "checks" : "preview"
	const hasGhost = source !== "none" && !isMultiSeries && bothAvailable
	const labelOf = (key: string) =>
		isMultiSeries ? key : source === "none" ? "Observed" : SIGNAL_SOURCE_LABEL[source]
	const maxVal = Arr.reduce(
		chartData,
		Num.ReducerMax.combineAll([threshold, thresholdUpper ?? threshold, criticalThreshold ?? threshold]),
		(max, point) =>
			Num.ReducerMax.combineAll([
				max,
				...Arr.map(seriesKeys, (key) => num(point[key])),
				point[GHOST_KEY] != null ? num(point[GHOST_KEY]) : 0,
			]),
	)
	const upper = Num.ReducerMax.combine(Num.multiply(maxVal, 1.15), Num.multiply(threshold, 1.3))
	const incidentBands = incidentBandsOf(incidents, domain)
	const heldBands = clipToDomain(
		Arr.flatMap(incidents, (incident) =>
			incident.status === "open" && incident.heldSince
				? [{ x1: toEpochMs(incident.heldSince), x2: domain.max }]
				: [],
		),
		domain,
	)
	const wouldFireBands =
		inputs.showWouldFire !== true || inputs.preview == null
			? []
			: clipToDomain(
					Arr.map(inputs.preview.wouldFire, (span) => ({
						x1: toEpochMs(span.start),
						x2: toEpochMs(span.end),
					})),
					domain,
				)
	const resolved = (token: string) => resolveColor(inputs.colors, token)
	const spec = ChartSpec.AlertRule({
		rows: Arr.map(chartData, (row) => ({ ...row })),
		seriesKeys,
		labels: Rec.fromEntries([
			...Arr.map(seriesKeys, (key) => [key, labelOf(key)] as const),
			...(hasGhost ? [[GHOST_KEY, SIGNAL_SOURCE_LABEL[otherSource]] as const] : []),
		]),
		isMultiSeries,
		hasGhost,
		colors: {
			signal: resolved(SIGNAL_TOKEN),
			destructive: resolved("--severity-error"),
			warn: resolved("--severity-warn"),
			muted: resolved("--muted-foreground"),
			border: resolved("--border"),
			background: resolved("--background"),
			...Rec.fromEntries(
				Arr.map(seriesKeys, (key) => [key, resolved(seriesColors.get(key) ?? SIGNAL_TOKEN)]),
			),
		},
		domainMin: domain.min,
		domainMax: domain.max,
		yMax: upper > 0 ? upper : 1,
		threshold,
		thresholdUpper,
		criticalThreshold,
		comparator: inputs.comparator,
		signalType,
		bands: {
			noData: plain(noDataBands),
			incidentOpen: plain(Arr.filter(incidentBands, (band) => band.open)),
			incidentClosed: plain(Arr.filter(incidentBands, (band) => !band.open)),
			held: plain(heldBands),
			wouldFire: plain(wouldFireBands),
		},
		meta: Arr.map([...previewChart.meta.entries()], ([t, meta]) => ({
			t,
			sampleCount: meta.sampleCount,
			status: meta.status,
			provisional: meta.provisional,
		})),
		timeZone: inputs.timeZone,
		bucketSeconds: bucketSeconds ?? null,
		gradientId: `${inputs.chartId}-signal`,
	})
	const hint = inputs.emptyText === undefined ? "Try widening the range" : inputs.emptyText.hint
	const chartArea = hasSignal
		? h.div.class("w-full").children(
				isMultiSeries &&
					SeriesLegend(h, {
						className: "h-8 flex-nowrap justify-start overflow-x-auto whitespace-nowrap",
						items: Arr.map(seriesKeys, (key) => ({
							key,
							label: key,
							color: resolved(seriesColors.get(key) ?? SIGNAL_TOKEN),
						})),
					}),
				h.div.attrs({ class: "w-full", style: styleText({ height: `${CHART_HEIGHT}px` }) }).children(
					PlotFrame(h, {
						chartId: inputs.chartId,
						spec,
						ariaLabel: "Alert signal",
						className: "h-full w-full",
						onMessage: inputs.onMessage,
						tooltipBody: BucketTooltipOf(h, inputs.model.tooltip),
					}),
				),
			)
		: inputs.isLoading === true
			? inputs.loadingText === undefined
				? ChartLoading(h, { variant: "area", height: CHART_HEIGHT })
				: ChartEmpty(h, { height: CHART_HEIGHT }, [inputs.loadingText])
			: inputs.error != null
				? ChartError(h, { height: CHART_HEIGHT }).children(
						h.div
							.class("max-w-sm space-y-2")
							.children(
								Typography(h, { size: "sm", weight: "medium", as: "p" }).children(
									"Preview query failed",
								),
								Typography(h, { tone: "muted", as: "p", className: "line-clamp-3" }).children(
									inputs.error,
								),
							),
					)
				: ChartEmpty(h, { height: CHART_HEIGHT, hint }, [
						inputs.emptyText?.title ?? "No data in this window",
					])
	return h.div.class(cn("space-y-2", inputs.className)).children(
		chartArea,
		RuleChartNotes(h, {
			hasSignal,
			fellBack,
			hasGhost,
			source,
			otherSource,
			divergence: merged.divergence,
			threshold,
			thresholdUpper,
			criticalThreshold,
			comparator: inputs.comparator,
			signalType,
			error: inputs.error ?? null,
			showWouldFire: inputs.showWouldFire === true && wouldFireBands.length > 0,
			hasHeld: heldBands.length > 0,
			hasNoData: noDataBands.length > 0,
			truncatedTo: inputs.preview?.truncatedToStart ?? null,
			clampedToPreview,
			formatTime,
		}),
		checks.length > 0 &&
			RuleChartRail(h, {
				checks,
				domain,
				incidentBands,
				formatTime,
				selectedBucket: inputs.selectedBucket,
				onSelectBucket: inputs.onSelectBucket,
				railCoverage: inputs.railCoverage,
			}),
	)
}
