// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { styleText } from "@maple/views/kit/style-text"
import {
	type AnalyticsMetricDescriptor,
	type AnalyticsMetricKey,
	type AnalyticsMetricSource,
	findMetric,
} from "@maple/views/lib/analytics-metrics"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import type { Html } from "effect/ui/html"
import type { Message as ChartMessage, Model } from "@maple/views/charts/chart"
import type { ChartSpec } from "@maple/views/charts/chart-spec"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { CHART_HEIGHT, ChartCard, ChartCardMessage } from "../../kit/ChartCard"
import { SeriesLegend } from "../../kit/SeriesLegend"

// The definition is `packages/views/src/charts/definitions/analytics-traffic.ts`.

export const TRAFFIC_TOKENS = ["--border", "--background", "--primary", "--chart-2"]

const CHART_EMPTY_MESSAGE = "No data for this metric in this window"

type Series = Readonly<{
	key: "primary" | "companion"
	descriptor: AnalyticsMetricDescriptor
	token: string
	total: number
}>

/** Plain data only (a submodel's inputs): the descriptors resolve from their keys inside. */
export type TrafficInputs = Readonly<{
	metricKey: AnalyticsMetricKey
	companionKey: AnalyticsMetricKey | undefined
	source: AnalyticsMetricSource
	theme: ThemeColors
	timeZone: string
	/** Below `sm` the y axis takes a narrower margin. */
	isNarrow: boolean
}>

/** The chart's rows (zero-filled where a metric reports absence as zero) and per-series totals. */
type Resolved = Readonly<{
	metric: AnalyticsMetricDescriptor
	companion: AnalyticsMetricDescriptor | undefined
	source: AnalyticsMetricSource
}>

const trafficData = (inputs: Resolved) => {
	const primaryPoints = inputs.metric.series(inputs.source)
	const companionPoints = inputs.companion?.series(inputs.source) ?? []
	const byBucket = new Map<string, { primary?: number; companion?: number }>()
	Arr.forEach(primaryPoints, (point) =>
		byBucket.set(point.bucket, { ...byBucket.get(point.bucket), primary: point.value }),
	)
	Arr.forEach(companionPoints, (point) =>
		byBucket.set(point.bucket, { ...byBucket.get(point.bucket), companion: point.value }),
	)
	const buckets = [...byBucket.keys()].sort()
	const fills = (descriptor: AnalyticsMetricDescriptor | undefined, count: number) =>
		descriptor?.zeroWhenAbsent === true && count > 0
	const fillPrimary = fills(inputs.metric, primaryPoints.length)
	const fillCompanion = fills(inputs.companion, companionPoints.length)
	const points = Arr.map(buckets, (bucket) => {
		const entry = byBucket.get(bucket) ?? {}
		return {
			bucket,
			primary: entry.primary ?? (fillPrimary ? 0 : null),
			companion: entry.companion ?? (fillCompanion ? 0 : null),
		}
	})
	const series: ReadonlyArray<Series> = [
		{ key: "primary", descriptor: inputs.metric, token: "--primary", total: sum(primaryPoints) },
		...(inputs.companion === undefined
			? []
			: [
					{
						key: "companion" as const,
						descriptor: inputs.companion,
						token: "--chart-2",
						total: sum(companionPoints),
					},
				]),
	]
	return { points, series }
}

const sum = (points: ReadonlyArray<{ readonly value: number }>) =>
	Arr.reduce(points, 0, (total, point) => Num.sum(total, point.value))

export const TrafficChart = <M>(
	h: Html.H<M>,
	model: Model,
	raw: TrafficInputs,
	onMessage: (message: ChartMessage) => M,
) => {
	const inputs = {
		...raw,
		metric: findMetric(raw.metricKey),
		companion: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(raw.companionKey), findMetric)),
	}
	const { points, series } = trafficData(inputs)
	const painted = [...series].sort((a, b) => Num.subtract(b.total, a.total))
	const spec: ChartSpec = {
		_tag: "AnalyticsTraffic",
		points,
		series: Arr.map(painted, (entry) => ({ key: entry.key, metric: entry.descriptor.key })),
		tickMetric: inputs.metric.key,
		colors: {
			primary: resolveColor(inputs.theme, "--primary"),
			companion: resolveColor(inputs.theme, "--chart-2"),
			border: resolveColor(inputs.theme, "--border"),
			background: resolveColor(inputs.theme, "--background"),
		},
		timeZone: inputs.timeZone,
		gradientPrefix: "analytics-traffic",
		isNarrow: raw.isNarrow,
	}
	const companion = inputs.companion
	const legend =
		companion === undefined
			? undefined
			: SeriesLegend(h, {
					items: Arr.map(series, (entry) => ({
						key: entry.key,
						label: entry.descriptor.label,
						color: `var(${entry.token})`,
						value: entry.descriptor.format(entry.total),
					})),
				})

	return ChartCard(
		h,
		{
			title:
				companion === undefined
					? inputs.metric.label
					: `${inputs.metric.label} & ${Str.toLowerCase(companion.label)}`,
			legend,
		},
		[
			points.length === 0
				? ChartCardMessage(h, CHART_EMPTY_MESSAGE)
				: h.div
						.class("w-full")
						.attr("data-linked-cursor-chart", `analytics-${inputs.metric.label}`)
						.attr("style", styleText({ height: `${CHART_HEIGHT}px` }))
						.children(
							PlotFrame(h, {
								chartId: "analytics-traffic",
								spec,
								ariaLabel: inputs.metric.label,
								className: "h-full w-full",
								onMessage,
								tooltipBody: BucketTooltipOf(h, model.tooltip),
							}),
						),
		],
	)
}
