/** The workload's correlation strips and chart grid (Effect UI), as the Foldkit `gcp/workload/view-charts`. */
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { cn } from "@maple/ui/lib/utils"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import * as Chart from "@maple/views/kit/charts/Chart"
import {
	CHART_EMPTY_MESSAGE,
	InfraMetricChart,
	infraMetricModel,
	infraMetricSpec,
	type InfraMetricSpec,
} from "@maple/views/kit/charts/InfraMetricChart"
import {
	LINKED_CURSOR_STYLE,
	LINKED_ZOOM_CLASS,
	type LinkedCursorMessage,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { gridClass } from "@maple/views/kit/grid.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import {
	type GcpChart,
	type GcpChartWindow,
	gcpBuckets,
	gcpChartMetric,
	gcpClassRows,
	gcpLineRows,
} from "../model/gcp/charts"
import type { BucketPoint } from "../model/gcp/data"
import { type GcpStripSummary, gcpStripDomain, gcpWorkloadStrips } from "../model/gcp/workload-signals"
import { AppRoute, hrefOf } from "../../../route"
import { CHART_HEIGHT, ChartCard, ChartCardMessage } from "../../../kit/ChartCard"
import { SeriesLegend } from "../../../kit/SeriesLegend"

export type TimeSearch = Readonly<{
	startTime?: string | undefined
	endTime?: string | undefined
	timePreset?: string | undefined
}>

export type ChartsContext<M> = Readonly<{
	theme: ThemeColors
	timeZone: string
	charts: Readonly<Record<string, Chart.Model>>
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

const STRIP_HEIGHT = 96
const INIT_CHART = Chart.init()

const chart = <M>(
	h: Html.H<M>,
	ctx: ChartsContext<M>,
	chartId: string,
	inputs: Readonly<{ spec: InfraMetricSpec; linkedChartId: string; height: number }>,
) =>
	InfraMetricChart(h, {
		model: ctx.charts[chartId] ?? INIT_CHART,
		onMessage: (message) => ctx.onChart(chartId, message),
		chartId,
		...inputs,
	})

const SummaryView = <M>(h: Html.H<M>, summary: GcpStripSummary): ReadonlyArray<View.Content<M>> => [
	h.span
		.class(
			cn(
				typographyClass({ size: "sm", tone: "foreground", weight: "semibold", numeric: true }),
				summary.alert === true && "text-severity-error",
			),
		)
		.children(summary.value),
	...(summary.caption === undefined
		? []
		: [Typography(h, { size: "3xs", tone: "muted", mono: true }).children(summary.caption)]),
]

/** The signals that explain each other, on one time axis under one cursor. */
export const CorrelationStrips = <M>(
	h: Html.H<M>,
	service: GcpInfraServiceId,
	points: ReadonlyArray<BucketPoint>,
	range: GcpChartWindow,
	maxConnections: number | null,
	ctx: ChartsContext<M>,
) => {
	const strips = gcpWorkloadStrips(service, points, range, maxConnections)
	const xDomain = gcpStripDomain(points, range.bucketSeconds)
	return Panel(h, { className: cn("block", LINKED_ZOOM_CLASS) })
		.attr("style", styleText(LINKED_CURSOR_STYLE))
		.onMount(MountLinkedZoom({ timeZone: ctx.timeZone }).pipe(Mount.map(ctx.onLinkedCursor)))
		.children(
			...Arr.map(strips, (strip, index) => {
				const { spec, info } = infraMetricModel({
					rows: strip.rows,
					unit: strip.unit,
					seriesLabel: strip.label,
					showThreshold: strip.threshold,
					xDomain,
					seriesColors: strip.colors,
					theme: ctx.theme,
					timeZone: ctx.timeZone,
					gradientPrefix: `gcp-strip-${strip.id}`,
				})
				return HStack(h, { gap: "4", className: cn("px-4 py-3", index > 0 && "border-t") })
					.key(strip.id)
					.children(
						VStack(h, { gap: "0.5", className: "w-36 shrink-0" }).children(
							h.span
								.class("font-prose text-xs font-medium text-foreground")
								.children(strip.label),
							h.span.class("font-prose text-3xs text-muted-foreground").children(strip.source),
							VStack(h, { gap: "0.5", className: "mt-2" }).children(
								...SummaryView(h, strip.summary),
							),
						),
						h.div.class("min-w-0 flex-1").children(
							chart(h, ctx, `gcp-strip-${strip.id}`, {
								spec,
								linkedChartId: `lens-gcp-${strip.id}`,
								height: STRIP_HEIGHT,
							}),
							info.series.length > 1
								? SeriesLegend(h, {
										swatch: "line",
										className: "pt-1",
										items: Arr.map(info.series, (name) => ({
											key: name,
											label: info.labelFor(name),
											color: info.colors.get(name),
										})),
									})
								: null,
						),
					)
			}),
		)
}

/** Every chart of a read, each linking its metric into the explorer. */
export const WorkloadCharts = <M>(
	h: Html.H<M>,
	options: Readonly<{
		charts: ReadonlyArray<GcpChart>
		points: ReadonlyArray<BucketPoint>
		range: GcpChartWindow
		/** The workload's filter in the explorer; without one the charts have no link. */
		where: string | null
		timeSearch: TimeSearch
		idPrefix: string
	}>,
	ctx: ChartsContext<M>,
) => {
	const { charts, points, range } = options
	const xDomain = Arr.map(gcpBuckets(points, range.bucketSeconds), ({ bucket }) => bucket)
	return h.div
		.attrs({
			class: cn(gridClass({ cols: 1, lg: 2, gap: "4" }), LINKED_ZOOM_CLASS),
			style: styleText(LINKED_CURSOR_STYLE),
		})
		.onMount(MountLinkedZoom({ timeZone: ctx.timeZone }).pipe(Mount.map(ctx.onLinkedCursor)))
		.children(
			...Arr.map(charts, (spec) => {
				const rows =
					spec.kind === "classes"
						? gcpClassRows(spec.metric, points, range)
						: gcpLineRows(spec.series, points, range)
				const metric = gcpChartMetric(spec, points)
				const label = `Open ${metric.name} in the metrics explorer`
				const explore =
					options.where === null
						? undefined
						: TextLink(h, {
								href: hrefOf(
									AppRoute.Metric({
										metricName: metric.name,
										search: {
											...options.timeSearch,
											type: metric.type,
											where: options.where,
											groupBy: metric.groupBy,
										},
									}),
								),
								tone: "muted",
							})
								.attrs({ "aria-label": label, title: label })
								.children(Icon(h, "ChartLineIcon", { size: 12 }))
				if (rows.length === 0)
					return ChartCard(h, { title: spec.title, scope: explore }, [
						ChartCardMessage(h, spec.note ?? CHART_EMPTY_MESSAGE),
					]).key(spec.title)
				const names = [...new Set(Arr.map(rows, (row) => row.attributeValue))]
				const colors = resolveSeriesColors(names)
				return ChartCard(
					h,
					{
						title: spec.title,
						scope: explore,
						legend:
							names.length > 1 || spec.kind === "classes"
								? SeriesLegend(h, {
										swatch: "line",
										items: Arr.map(names, (name) => ({
											key: name,
											label: name,
											color: colors.get(name),
										})),
									})
								: undefined,
					},
					[
						chart(h, ctx, `${options.idPrefix}-${spec.title}`, {
							spec: infraMetricSpec({
								rows,
								unit: spec.kind === "classes" ? "rate" : spec.unit,
								showThreshold: spec.kind === "lines" && spec.threshold === true,
								xDomain,
								gaps: true,
								theme: ctx.theme,
								timeZone: ctx.timeZone,
								gradientPrefix: `${options.idPrefix}-${Str.replace(/\W+/g, "_")(spec.title)}`,
							}),
							linkedChartId: `gcp-${spec.title}`,
							height: CHART_HEIGHT,
						}),
					],
				).key(spec.title)
			}),
		)
}
