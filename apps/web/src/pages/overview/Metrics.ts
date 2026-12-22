/** The home page's metrics grid: request volume, error rate, latency and log volume. */
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import * as Chart from "@maple/views/charts/chart"
import { ChartSpec, type FixedMetricRow } from "@maple/views/charts/chart-spec"
import type { FixedMetricChartInputs } from "@maple/views/charts/fixed-metric-chart"
import {
	fixedMetricModel,
	type FixedMetricSeries,
	hasRequests,
	LATENCY_SERIES,
	throughputLegend,
	throughputPlot,
} from "@maple/views/charts/fixed-metric-series"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { FAILURE_KEY_SEPARATOR, failureKey, type LoadFailure } from "@maple/views/data/load-failure"
import { presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { chartFrameClass } from "@maple/views/kit/ChartFrame"
import { ChartSkeleton, type ChartSkeletonVariant } from "@maple/views/kit/ChartSkeleton"
import { ChartEmpty } from "@maple/views/kit/ChartState"
import { FixedMetricChart } from "@maple/views/kit/charts/FixedMetricChart"
import {
	LINKED_CURSOR_STYLE,
	LINKED_ZOOM_CLASS,
	LinkedCursorMessage,
	LinkedCursorOverlay,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { ErrorState, type FailureKind, failureKind } from "@maple/views/kit/ErrorState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { AsyncResult } from "effect/reactivity"
import { Typography } from "@maple/views/kit/Typography"
import { mergeExactThroughput } from "@maple/web-data/warehouse/custom-charts"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { WidgetShell } from "../../kit/WidgetShell"
import type { OverviewPoint, RefinementPoint } from "./data"
import { asData } from "./derive"

export type CardId = "throughput" | "error-rate" | "latency" | "log-volume"
export const CARD_IDS: ReadonlyArray<CardId> = ["throughput", "error-rate", "latency", "log-volume"]

/** The cards whose query can be retried from their error state. */
export type RetryTarget = "Overview" | "LogVolume" | "Refinement"

/** The colour tokens the four charts and their chrome read off the theme. */
export const THEME_TOKENS = [
	"--chart-throughput",
	"--chart-error",
	"--chart-p99",
	"--chart-p95",
	"--chart-p50",
	"--border",
	"--background",
]

/** The slots the grid reads, as the Foldkit page held them. */
export type MetricsData = Readonly<{
	overviewSeries: AsyncData.AsyncData<ReadonlyArray<OverviewPoint>, LoadFailure>
	logSeries: AsyncData.AsyncData<ReadonlyArray<FixedMetricRow>, LoadFailure>
	refinement: AsyncData.AsyncData<ReadonlyArray<RefinementPoint>, LoadFailure>
	presence: AsyncData.AsyncData<SignalPresences, LoadFailure>
}>

/** The exact pre-sampling volume, merged by ISO bucket where present (`mergeExactThroughput`). */
export const overviewPoints = (data: MetricsData, useRefinement: boolean): ReadonlyArray<OverviewPoint> => {
	const base = AsyncData.getOrElse(data.overviewSeries, () => [])
	const exact = useRefinement ? AsyncData.getOrElse(data.refinement, () => []) : []
	return base.length === 0
		? base
		: mergeExactThroughput(base, new Map(Arr.map(exact, (point) => [point.bucket, point.throughput])))
}

type Spec = FixedMetricChartInputs["spec"]

/** One card's body: the chart, its loading ghost, or the error that replaced it. */
type CardBody =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure; retry: RetryTarget }>
	| Readonly<{ _tag: "Chart"; spec: Spec; ariaLabel: string }>
	| Readonly<{ _tag: "Empty"; isPresent: boolean }>
	| Readonly<{ _tag: "NeverReceived"; signal: "traces" | "logs" }>

type GridItem<M> = Readonly<{
	id: CardId
	title: string
	skeleton: ChartSkeletonVariant
	legend: ReadonlyArray<FixedMetricSeries>
	headerValue?: View.Content<M>
	footer?: ReadonlyArray<View.Content<M> | string>
	body: CardBody
}>

const bodyOf = <A>(
	data: AsyncData.AsyncData<A, LoadFailure>,
	retry: RetryTarget,
	toChart: (value: A) => CardBody,
): CardBody =>
	AsyncData.match(data, {
		onIdle: (): CardBody => ({ _tag: "Loading" }),
		onLoading: (): CardBody => ({ _tag: "Loading" }),
		onFailure: (error): CardBody => ({ _tag: "Failed", failure: error, retry }),
		onStale: ({ error }): CardBody => ({ _tag: "Failed", failure: error, retry }),
		onRefreshing: (value) => toChart(value),
		onSuccess: (value) => toChart(value),
	})

export type GridContext = Readonly<{
	colors: ThemeColors
	/** Theme and chart runtime are in: before that a card shows its ghost. */
	isChartReady: boolean
	timeZone: string
	nowMs: number
	/** Sampling is on over every environment: the refinement is merged and may fail. */
	useRefinement: boolean
	/** The strips' `failureKey`s joined; a card failing the same way says so in one line. */
	pageFailureKeys: string
}>

const specOf = (
	chart: Spec["chart"],
	rows: ReadonlyArray<FixedMetricRow>,
	colors: Readonly<Record<string, string>>,
	context: GridContext,
	perSecond: boolean,
	gradientPrefix: string,
): Spec =>
	ChartSpec.FixedMetric({
		chart,
		rows,
		colors: {
			...colors,
			border: resolveColor(context.colors, "--border"),
			background: resolveColor(context.colors, "--background"),
		},
		perSecond,
		timeZone: context.timeZone,
		nowMs: context.nowMs,
		gradientPrefix,
		showTooltip: true,
	})

const throughputColors = (context: GridContext) => ({
	throughput: resolveColor(context.colors, "--chart-throughput"),
	error: resolveColor(context.colors, "--chart-error"),
})

const throughputChips = (rows: ReadonlyArray<FixedMetricRow>, perSecond: boolean, context: GridContext) =>
	throughputLegend(
		throughputPlot(fixedMetricModel(rows, context.timeZone, context.nowMs), perSecond),
		throughputColors(context),
	)

const latencyColors = (context: GridContext) =>
	Rec.fromEntries(
		Arr.map(LATENCY_SERIES, (entry) => [entry.key, resolveColor(context.colors, entry.token)]),
	)

const LOADING: CardBody = { _tag: "Loading" }

/** An empty chart reads presence: a skeleton until it is known, setup copy when never received. */
const emptyBody = (data: MetricsData, signal: "traces" | "logs"): CardBody => {
	const { status } = presenceOf(data.presence, signal)
	if (status === "loading") return LOADING
	return status === "absent"
		? { _tag: "NeverReceived", signal }
		: { _tag: "Empty", isPresent: status === "present" }
}

/** The series come back zero-filled per bucket, so a never-received signal still has rows to draw. */
const isNeverReceived = (data: MetricsData, signal: "traces" | "logs"): boolean =>
	presenceOf(data.presence, signal).status === "absent"

export type MetricsHandlers<M> = Readonly<{
	onRetry: (target: RetryTarget) => M
	onChart: (chartId: CardId, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

const gridItem = <M>(
	h: Html.H<M>,
	data: MetricsData,
	context: GridContext,
	handlers: MetricsHandlers<M>,
	id: CardId,
): GridItem<M> => {
	const chart = (body: CardBody) => (context.isChartReady || body._tag !== "Chart" ? body : LOADING)
	const throughput = throughputColors(context)
	if (id === "log-volume") {
		const rows = AsyncData.getOrElse(data.logSeries, () => [])
		const body = chart(
			bodyOf(data.logSeries, "LogVolume", (rows): CardBody =>
				rows.length === 0 || isNeverReceived(data, "logs")
					? emptyBody(data, "logs")
					: {
							_tag: "Chart",
							spec: specOf("Throughput", rows, throughput, context, false, "log-volume"),
							ariaLabel: "Throughput",
						},
			),
		)
		return {
			id,
			title: "Log volume",
			skeleton: "area",
			legend: body._tag === "Chart" ? throughputChips(rows, false, context) : [],
			body,
		}
	}
	const points = overviewPoints(data, context.useRefinement)
	const rows: ReadonlyArray<FixedMetricRow> = points
	const overviewBody = (spec: () => Spec, ariaLabel: string) =>
		chart(
			bodyOf(data.overviewSeries, "Overview", (): CardBody =>
				!hasRequests(rows) || isNeverReceived(data, "traces")
					? emptyBody(data, "traces")
					: { _tag: "Chart", spec: spec(), ariaLabel },
			),
		)
	const series = data.overviewSeries
	const showSummary =
		!AsyncData.isIdle(series) &&
		!AsyncData.isLoading(series) &&
		!AsyncData.isFailure(series) &&
		!AsyncData.isStale(series)
	switch (id) {
		case "throughput": {
			const body = overviewBody(
				() => specOf("Throughput", rows, throughput, context, true, "throughput"),
				"Throughput",
			)
			const footerError = context.useRefinement
				? Option.map(AsyncData.getError(data.refinement), (failure) =>
						ErrorState(h, {
							failure,
							variant: "inline",
							title: "Couldn't load the exact request volume",
							onRetry: handlers.onRetry("Refinement"),
							className: "py-0",
						}),
					)
				: Option.none()
			const base: GridItem<M> = {
				id,
				title: "Request volume",
				skeleton: "area",
				legend: body._tag === "Chart" ? throughputChips(rows, true, context) : [],
				body,
			}
			return showSummary
				? {
						...base,
						footer: Option.match(footerError, {
							onNone: () => [
								"Total",
								" ",
								Typography(h, {
									tone: "foreground",
									weight: "medium",
									numeric: true,
								}).children(
									formatNumber(
										Arr.reduce(points, 0, (sum, point) => Num.sum(sum, point.throughput)),
									),
								),
							],
							onSome: (error) => [error],
						}),
					}
				: base
		}
		case "error-rate": {
			const total = Arr.reduce(points, 0, (sum, point) => Num.sum(sum, point.throughput))
			const errors = Arr.reduce(points, 0, (sum, point) =>
				Num.sum(sum, Num.multiply(point.throughput, point.errorRate)),
			)
			const base: GridItem<M> = {
				id,
				title: "Error rate",
				skeleton: "area",
				legend: [],
				body: overviewBody(
					() =>
						specOf(
							"ErrorRate",
							rows,
							{ errorRate: throughput.error },
							context,
							false,
							"errorRate",
						),
					"Error rate",
				),
			}
			return showSummary
				? {
						...base,
						headerValue: h.span
							.class("text-chart-error")
							.children(formatErrorRate(total > 0 ? Num.divideUnsafe(errors, total) : 0)),
					}
				: base
		}
		case "latency": {
			const body = overviewBody(
				() => specOf("Latency", rows, latencyColors(context), context, false, "latency"),
				"Latency percentiles",
			)
			return {
				id,
				title: "Latency",
				skeleton: "line",
				body,
				legend:
					body._tag === "Chart"
						? Arr.map(LATENCY_SERIES, (entry) => ({
								key: entry.key,
								label: entry.label,
								color: resolveColor(context.colors, entry.token),
							}))
						: [],
			}
		}
	}
}

/** A card under the page strip: what its blank chart means, by the strip's failure class. */
const STRIPPED_CAPTION = {
	outage: "No data while Maple reconnects",
	fixable: "No data for this request",
	access: "No access to this data",
} satisfies Record<FailureKind, string>

const CardContent = <M>(
	h: Html.H<M>,
	chart: Chart.Model,
	item: GridItem<M>,
	pageFailureKeys: string,
	handlers: MetricsHandlers<M>,
) => {
	switch (item.body._tag) {
		case "Loading":
			return ChartSkeleton(h, item.skeleton)
		case "Failed": {
			const { failure: cardFailure, retry } = item.body
			// The page strip already names this failure and retries it: the card keeps its frame and a
			// one-line caption in the strip's failure class, centred in the plot area. No axis, no data.
			if (Arr.contains(Str.split(FAILURE_KEY_SEPARATOR)(pageFailureKeys), failureKey(cardFailure)))
				return VStack(h, { className: "h-full px-4 pb-4" }).children(
					HStack(h, {
						align: "center",
						justify: "center",
						grow: true,
						as: "span",
						className: "font-prose text-xs text-foreground-subtle",
					}).children(STRIPPED_CAPTION[failureKind(cardFailure)]),
				)
			return ErrorState(h, {
				failure: cardFailure,
				title: `Couldn't load ${Str.toLowerCase(item.title)}`,
				variant: "panel",
				className: "border-0",
				onRetry: handlers.onRetry(retry),
			})
		}
		case "Empty":
			// A wider window only helps when the signal was seen; a failed presence read says nothing.
			return ChartEmpty(h, item.body.isPresent ? { hint: "Try a wider time range" } : {}, [
				"No data in this window",
			])
		case "NeverReceived":
			return ChartEmpty(h, { hint: "Fills in once Maple receives them" }, [
				`No ${item.body.signal} yet`,
			])
		case "Chart": {
			const { spec, ariaLabel } = item.body
			const id = item.id
			return h.div.class("relative h-full min-h-0 w-full").children(
				FixedMetricChart(h, {
					model: chart,
					onMessage: (message) => handlers.onChart(id, message),
					chartId: id,
					ariaLabel,
					spec,
					className: chartFrameClass("fill"),
				}),
				LinkedCursorOverlay(h, id),
			)
		}
	}
}

const EMPTY_CHART = Chart.init()

/** The grid's reads as the page holds them: the cards compare them by identity (`h.lazy`). */
export type MetricsReads = Readonly<{
	[K in keyof MetricsData]: MetricsData[K] extends AsyncData.AsyncData<infer A, LoadFailure>
		? AsyncResult.AsyncResult<A, LoadFailure>
		: never
}>

export type MetricsGridOptions<M> = Readonly<{
	reads: MetricsReads
	charts: Readonly<Record<string, Chart.Model>>
	context: GridContext
	/** One object for every render, or no card is ever reused. */
	handlers: MetricsHandlers<M>
}>

/** One card, built again only when its chart or a read it draws changes: hovering one leaves the rest. */
const MetricCard = <M>(
	h: Html.H<M>,
	id: CardId,
	chart: Chart.Model,
	overviewSeries: MetricsReads["overviewSeries"],
	logSeries: MetricsReads["logSeries"],
	refinement: MetricsReads["refinement"],
	presence: MetricsReads["presence"],
	colors: ThemeColors,
	isChartReady: boolean,
	timeZone: string,
	nowMs: number,
	useRefinement: boolean,
	pageFailureKeys: string,
	handlers: MetricsHandlers<M>,
) => {
	const data: MetricsData = {
		overviewSeries: asData(overviewSeries),
		logSeries: asData(logSeries),
		refinement: asData(refinement),
		presence: asData(presence),
	}
	const context = { colors, isChartReady, timeZone, nowMs, useRefinement, pageFailureKeys }
	const item = gridItem(h, data, context, handlers, id)
	return h.div
		.key(id)
		.attrs({ "data-linked-cursor-chart": id, class: "h-[240px] md:h-[280px]" })
		.children(
			WidgetShell(
				h,
				{
					title: item.title,
					legend: item.legend,
					headerValue: item.headerValue,
					footer: item.footer,
				},
				CardContent(h, chart, item, pageFailureKeys, handlers),
			),
		)
}

/** The four cards in a linked-cursor group: a drag across one zooms the page's window. */
export const MetricsGrid = <M>(h: Html.H<M>, { reads, charts, context, handlers }: MetricsGridOptions<M>) => {
	const isWaiting = Arr.some(
		[reads.overviewSeries, reads.logSeries],
		(read) => AsyncResult.isSuccess(read) && read.waiting,
	)
	return h.div
		.attrs({
			"data-metrics-grid": "",
			"aria-busy": isWaiting ? "true" : undefined,
			class: cn(
				"grid grid-cols-1 md:grid-cols-2 gap-3",
				refreshingClass(isWaiting),
				"mt-4",
				LINKED_ZOOM_CLASS,
			),
			style: styleText(LINKED_CURSOR_STYLE),
		})
		.onMount(MountLinkedZoom({ timeZone: context.timeZone }).pipe(Mount.map(handlers.onLinkedCursor)))
		.children(
			Arr.map(CARD_IDS, (id) =>
				h.lazy(
					MetricCard<M>,
					id,
					charts[id] ?? EMPTY_CHART,
					reads.overviewSeries,
					reads.logSeries,
					reads.refinement,
					reads.presence,
					context.colors,
					context.isChartReady,
					context.timeZone,
					context.nowMs,
					context.useRefinement,
					context.pageFailureKeys,
					handlers,
				),
			),
		)
}
