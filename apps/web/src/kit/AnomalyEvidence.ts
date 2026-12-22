import type { AnomalyIncidentDocument } from "@maple/domain/http"
import type { V2AnomalyIncidentTimeseries } from "@maple/domain/http/v2"
import type { Html } from "effect/ui/html"
import { shortIssueId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import { deviation, formatSignalValue, isStaleOpenIncident } from "@maple/web-data/anomalies/format"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { severityToneFor } from "@maple/views/lib/anomaly-display"
import { ChartEmpty, ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import type { ChartViewOptions } from "@maple/views/kit/charts/Chart"
import {
	type ChartRuntime,
	isChartRuntimeReady,
	resolveColor,
	type ThemeColors,
} from "@maple/views/kit/charts/ChartEnv"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { anomalyTimeseriesFromV2 } from "../data/anomaly-incidents"
import { AppRoute, hrefOf } from "../route/index"
import { RelativeTime } from "./RelativeTime"
import { SeriesLegend } from "./SeriesLegend"

// The anomaly detector's evidence (Effect UI): the observed value
// against its baseline, the signal chart with its baseline and threshold, and the grouped fingerprints.

/** The tokens the anomaly signal chart resolves to. */
export const ANOMALY_CHART_TOKENS: ReadonlyArray<string> = [
	"--destructive",
	"--severity-error",
	"--severity-warn",
	"--muted-foreground",
	"--border",
	"--background",
]

const SEVERITY_STROKE = { critical: "--severity-error", warning: "--severity-warn" } as const

/** One sentence: the observed value against its 7-day baseline, the deviation and the threshold. */
export const AnomalySummary = <M>(
	h: Html.H<M>,
	incident: AnomalyIncidentDocument,
	nowMs: number,
	timeZone: string,
) => {
	const tone = severityToneFor(incident)
	const isStale = isStaleOpenIncident(incident, nowMs)
	const dev = deviation(incident)
	const accent = cn(
		typographyClass({ weight: "medium", numeric: true }),
		incident.status === "open" && !isStale ? tone.text : "text-foreground",
	)
	const fmt = (value: number) => formatSignalValue(incident.signalType, value)
	return h.p
		.class("max-w-2xl text-sm text-muted-foreground")
		.children(
			isStale ? "Last recorded" : "Observed",
			" ",
			h.span.class(accent).children(fmt(incident.lastObservedValue)),
			" ",
			"against a ",
			Typography(h, { tone: "foreground", numeric: true }).children(fmt(incident.baselineMedian)),
			" 7-day baseline:",
			" ",
			h.span.class(accent).children(dev.label),
			dev.kind === "sigma" ? " above median" : dev.kind === "percent" ? " vs baseline" : "",
			", threshold ",
			Typography(h, { tone: "foreground", numeric: true }).children(fmt(incident.thresholdValue)),
			".",
			isStale && " Last triggered ",
			isStale && RelativeTime(h, { value: incident.lastTriggeredAt, nowMs, timeZone }),
			isStale && "; this stale detector state does not represent current service health.",
		)
}

export type AnomalySignalChartInputs<M> = ChartViewOptions<M> &
	Readonly<{
		/** Unique per page: the plot id derives from it. */
		chartId: string
		timeseries: AsyncResult.AsyncResult<V2AnomalyIncidentTimeseries, LoadFailure>
		incident: AnomalyIncidentDocument
		colors: ThemeColors | null
		chartRuntime: ChartRuntime
		timeZone: string
		/** Reads the series again. */
		onRetry?: M | undefined
	}>

const loading = <M>(h: Html.H<M>) => ChartLoading(h, { variant: "line", height: 256 })

/** The observed signal with its baseline and threshold; loading until the series, theme and runtime are in. */
export const AnomalySignalChart = <M>(h: Html.H<M>, inputs: AnomalySignalChartInputs<M>) => {
	const { incident, colors } = inputs
	const loaded = (wire: V2AnomalyIncidentTimeseries) => {
		if (colors === null || !isChartRuntimeReady(inputs.chartRuntime)) return loading(h)
		const series = anomalyTimeseriesFromV2(wire)
		if (series.buckets.length === 0)
			return ChartEmpty(h, { height: 256 }, ["No signal data in this window"])
		const stroke = resolveColor(colors, SEVERITY_STROKE[incident.severity])
		// Both threshold rules draw in `--destructive`.
		const rule = resolveColor(colors, "--destructive")
		const fmt = (value: number) => formatSignalValue(series.signalType, value)
		return h.div.class("space-y-2").children(
			PlotFrame(h, {
				chartId: inputs.chartId,
				spec: ChartSpec.AnomalySignal({
					points: Arr.map(series.buckets, (bucket) => ({
						bucket: bucket.bucket,
						value: bucket.value,
					})),
					signalType: series.signalType,
					baselineMedian: series.baselineMedian,
					thresholdValue: series.thresholdValue,
					firstTriggeredAt: incident.firstTriggeredAt,
					resolvedAt: incident.resolvedAt,
					colors: {
						stroke,
						muted: rule,
						threshold: rule,
						border: resolveColor(colors, "--border"),
						background: resolveColor(colors, "--background"),
					},
					gradientId: `${inputs.chartId}-observed`,
					timeZone: inputs.timeZone,
				}),
				ariaLabel: "Observed signal",
				className: "h-64 w-full",
				onMessage: inputs.onMessage,
				tooltipBody: BucketTooltipOf(h, inputs.model.tooltip),
			}),
			SeriesLegend(h, {
				className: "justify-start gap-x-4",
				swatch: "dashed",
				items: [
					{ key: "observed", label: "Observed", color: stroke, swatch: "line" },
					{
						key: "baseline",
						label: "Baseline median",
						value: fmt(series.baselineMedian),
						color: "var(--muted-foreground)",
					},
					{
						key: "threshold",
						label: "Threshold",
						value: fmt(series.thresholdValue),
						color: "var(--severity-error)",
					},
				],
			}),
		)
	}
	const failed = (failure: LoadFailure) =>
		ChartError(h, {
			height: 256,
			failure,
			title: "Couldn't load the signal",
			onRetry: inputs.onRetry,
		})
	return AsyncResult.matchWithError(inputs.timeseries, {
		onInitial: () => loading(h),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: (result) => loaded(result.value),
	})
}

/** One grouped error fingerprint: its issue (or hash) and its last value, or "resolved". */
export const AnomalyFingerprintRow = <M>(
	h: Html.H<M>,
	incident: AnomalyIncidentDocument,
	fingerprint: AnomalyIncidentDocument["fingerprints"][number],
) =>
	h.div
		.key(fingerprint.fingerprintHash)
		.attrs({
			class: "grid min-h-7 grid-cols-[1fr_auto] items-center gap-x-2 py-0.5",
			title: fingerprint.fingerprintHash,
		})
		.children(
			HStack(h, { gap: "1.5", shrink: true, as: "span" }).children(
				StatusDot(h, {
					tone:
						fingerprint.resolvedAt !== null
							? "neutral"
							: fingerprint.severity === "critical"
								? "crit"
								: "warn",
				}),
				fingerprint.errorIssueId !== null
					? TextLink(h, {
							href: hrefOf(
								AppRoute.ErrorIssue({ issueId: fingerprint.errorIssueId, search: {} }),
							),
							tone: "muted",
							isMono: true,
							className: "block truncate text-xs hover:no-underline active:no-underline",
						}).children(shortIssueId(fingerprint.errorIssueId))
					: TruncatedId(h, {
							value: fingerprint.fingerprintHash,
							length: 10,
							className: typographyClass({ size: "xs", tone: "muted", truncate: true }),
						}),
			),
			Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
				fingerprint.resolvedAt !== null
					? "resolved"
					: formatSignalValue(incident.signalType, fingerprint.lastValue),
			),
		)
