// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { ChartEventMarker } from "@maple/views/charts/event-marker-spec"
import {
	type ChartUnit,
	formatValueWithUnit,
	type LongRow,
	transformRows,
	UNNAMED_SERIES_KEY,
} from "@maple/views/charts/infra-metric-series"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import * as Chart from "@maple/views/kit/charts/Chart"
import {
	InfraMetricChart,
	type InfraMetricSpec,
	infraMetricSpec,
} from "@maple/views/kit/charts/InfraMetricChart"
import {
	LINKED_CURSOR_STYLE,
	type LinkedCursorMessage,
	MountLinkedCursor,
} from "@maple/views/kit/charts/LinkedCursor"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import type { CommitMarker } from "./service-metrics/marker-layout"
import { markerLayout } from "./service-metrics/markers"
import { SeriesLegend } from "./SeriesLegend"
import { MarkersOverlay } from "./ServiceMetricsGrid"

// Correlation strips (Effect UI), as `page/infra/kit/correlation-strips`: signals stacked on one
// time axis under one linked cursor, each with its label, source and window summary. The owner keeps
// each strip chart's Model (`charts`, keyed by `stripChartId`) and folds its messages with `update`.

const STRIP_HEIGHT = 96
const LANE_HEIGHT = 20

export type StripSeries<M> = Readonly<{
	id: string
	label: string
	source: string
	rows: ReadonlyArray<LongRow>
	unit: ChartUnit
	showThreshold?: boolean | undefined
	stacked?: boolean | undefined
	/** The window summary under the label; without one the plot gets a last-value legend. */
	summary?: ReadonlyArray<View.Content<M>> | undefined
	/** Fixed series colours (tokens), for names the identity hash can't see. */
	colors?: Readonly<Record<string, string>> | undefined
}>

export type CorrelationStripsOptions<M> = Readonly<{
	strips: ReadonlyArray<StripSeries<M>>
	xDomain: ReadonlyArray<string>
	/** Bands and lines drawn in each chart (a regression's window). */
	markers?: ReadonlyArray<ChartEventMarker> | undefined
	/**
	 * Deploys as the service charts' commit markers: their labels once, in a lane above the strips
	 * (merged with a `+N` where they would collide), and a dash through every strip.
	 */
	deploys?: ReadonlyArray<CommitMarker> | undefined
	isWaiting?: boolean | undefined
	theme: ThemeColors
	timeZone: string
	/** Each strip chart's Model, by `stripChartId`. */
	charts: Readonly<Record<string, Chart.Model>>
	onChart: (chartId: string, message: Chart.Message) => M
	/** The panel's linked-cursor Mount reports here. */
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

/** The chart id of a strip, the key of its Model in `charts`. */
export const stripChartId = (strip: Readonly<{ id: string }>): string => `strip-${strip.id}`

const EMPTY_CHART = Chart.init()

/** `LastValue`: the latest bucket's value per series, keyed only when there are several. */
const LastValue = <M>(h: Html.H<M>, strip: StripSeries<M>, spec: InfraMetricSpec) => {
	const { data, series } = transformRows(strip.rows)
	const latest = data[Num.decrement(data.length)]
	if (latest === undefined) return undefined
	const summary = Arr.flatMap(series, (name) => {
		const value = latest[name]
		return typeof value === "number" ? [{ name, value }] : []
	})
	if (summary.length === 0) return undefined
	const keyed = summary.length > 1
	return SeriesLegend(h, {
		className: "mb-1",
		items: Arr.map(summary, ({ name, value }) => ({
			key: name,
			label: keyed ? (name === UNNAMED_SERIES_KEY ? strip.label : name) : undefined,
			color: keyed ? spec.colors[name] : undefined,
			value: formatValueWithUnit(value, strip.unit),
		})),
	})
}

/**
 * The deploy labels above the strips, laid out over the first strip's plot; empty until that chart
 * reports its geometry, so the strips don't shift when the labels arrive.
 */
const DeployLane = <M>(
	h: Html.H<M>,
	markers: ReadonlyArray<CommitMarker>,
	plot: Option.Option<Chart.PlotGeometry>,
) =>
	HStack(h, { gap: "4", className: "px-4 pt-3" })
		.key("deploys")
		.children(
			Typography(h, { size: "3xs", tone: "muted", mono: true, className: "w-36 shrink-0" }).children(
				"deploys",
			),
			h.div
				.attrs({ class: "relative min-w-0 flex-1", style: styleText({ height: `${LANE_HEIGHT}px` }) })
				.children(
					Option.match(plot, {
						onNone: () => null,
						onSome: (geometry) =>
							MarkersOverlay<M>(h, {
								layout: markerLayout(markers, geometry),
								plot: { ...geometry, y: LANE_HEIGHT },
								scope: "deploys",
								labelGap: 2,
								part: "labels",
							}),
					}),
				),
		)

/** A strip chart's dashes, once it reports its plot. */
const DeployDashes = <M>(
	h: Html.H<M>,
	markers: ReadonlyArray<CommitMarker>,
	plot: Option.Option<Chart.PlotGeometry>,
	scope: string,
) =>
	Option.match(plot, {
		onNone: () => undefined,
		onSome: (geometry) =>
			MarkersOverlay<M>(h, {
				layout: markerLayout(markers, geometry),
				plot: geometry,
				scope,
				labelGap: 0,
				part: "dashes",
			}),
	})

/** The strips in one panel: a label column and a 96px plot per signal, the cursor linked across them. */
export const CorrelationStrips = <M>(h: Html.H<M>, options: CorrelationStripsOptions<M>) => {
	const isWaiting = options.isWaiting === true
	const deploys = options.deploys === undefined || options.deploys.length === 0 ? null : options.deploys
	const plotOf = (chartId: string) => (options.charts[chartId] ?? EMPTY_CHART).plot
	const first = options.strips[0]
	return Panel(h, { className: cn("block", refreshingClass(isWaiting)) })
		.attrs({ "aria-busy": isWaiting ? "true" : undefined, style: styleText(LINKED_CURSOR_STYLE) })
		.onMount(MountLinkedCursor({}).pipe(Mount.map(options.onLinkedCursor)))
		.children(
			deploys === null || first === undefined
				? null
				: DeployLane(h, deploys, plotOf(stripChartId(first))),
			...Arr.map(options.strips, (strip, index) => {
				const chartId = stripChartId(strip)
				const spec = infraMetricSpec({
					rows: strip.rows,
					unit: strip.unit,
					seriesLabel: strip.label,
					stacked: strip.stacked,
					showThreshold: strip.showThreshold,
					xDomain: options.xDomain,
					seriesColors: strip.colors,
					compact: true,
					theme: options.theme,
					timeZone: options.timeZone,
					gradientPrefix: chartId,
					markers: options.markers,
				})
				return HStack(h, { gap: "4", className: cn("px-4 py-3", index > 0 && "border-t") })
					.key(strip.id)
					.children(
						VStack(h, { gap: "0.5", className: "w-36 shrink-0" }).children(
							Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children(
								strip.label,
							),
							Typography(h, { size: "3xs", tone: "muted", mono: true }).children(strip.source),
							strip.summary === undefined
								? null
								: VStack(h, { gap: "0.5", className: "mt-2" }).children(...strip.summary),
						),
						h.div.class("min-w-0 flex-1").children(
							InfraMetricChart(h, {
								model: options.charts[chartId] ?? EMPTY_CHART,
								onMessage: (message) => options.onChart(chartId, message),
								chartId,
								spec,
								linkedChartId: `lens-${strip.id}`,
								height: STRIP_HEIGHT,
								isWaiting,
								header: strip.summary === undefined ? LastValue(h, strip, spec) : undefined,
								reportPlot: deploys !== null,
								overlay:
									deploys === null
										? undefined
										: (DeployDashes(h, deploys, plotOf(chartId), chartId) ?? undefined),
							}),
						),
					)
			}),
		)
}
