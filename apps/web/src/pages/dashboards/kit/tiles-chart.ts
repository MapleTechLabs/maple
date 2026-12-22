// BOUNDARY: chart tiles render whatever their endpoint answered; rows are untyped query results.
import { AreaChart } from "@maple/views/kit/charts/AreaChart"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import { hiddenChartKeys } from "@maple/views/charts/timeseries-legend"
import { bucketBarSeries, hoistedBarSeries } from "@maple/views/charts/bar-chart"
import * as Chart from "@maple/views/charts/chart"
import { type ChartRuntime, isChartRuntimeReady } from "@maple/views/charts/chart-runtime"
import { FunnelChart } from "@maple/views/kit/charts/FunnelChart"
import { FunnelDropoffChart } from "@maple/views/kit/charts/FunnelDropoffChart"
import { HbarChart } from "@maple/views/kit/charts/HbarChart"
import { HeatmapChart } from "@maple/views/kit/charts/HeatmapChart"
import { HistogramChart } from "@maple/views/kit/charts/HistogramChart"
import { PathsChart } from "@maple/views/kit/charts/PathsChart"
import { PieChart } from "@maple/views/kit/charts/PieChart"
import {
	bucketSecondsOf,
	hoistedSeries,
	normaliseRows,
	type RateBasis,
	scaleRates,
	seriesDefinitionsOf,
} from "@maple/views/charts/timeseries"
import { asFiniteNumber } from "@maple/views/charts/timeseries-rows"
import { findFirstPartialIndex } from "@maple/views/charts/plot/partial-buckets"
import { formatValueByUnit } from "@maple/ui/lib/format"
import type { TimeseriesAxisSpec } from "@maple/views/charts/chart-spec"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { validateCssColor } from "@maple/ui/lib/sanitizers"
import { type ChartSkeletonVariant } from "@maple/views/kit/chart-skeleton.helpers"
import { type ChartCategory, chartCategoryOf } from "../model/kit/chart-registry"
import { chartRuntimeFailedState, headerLegendState, widgetEmptyState, widgetFrame } from "./tile-shell"
import type { TileContext, TileWidget } from "./tiles"
import { PlotLayers } from "../../../kit/ServiceMetricsGrid"
import { type PlottedOverlays, plottedOverlays } from "./tile-overlay-view"
import { frame, titleOf } from "./tiles-frame"
import { isServiceChart, serviceChart, serviceLegend } from "./tiles-service"
import { Number as Num, Array as Arr, Option, Predicate, Record as Rec } from "effect"
import {
	dataSourceEndpoint,
	dataSourceQuerySet,
	dataSourceTransform,
	PRODUCT_EVENTS_FUNNEL_ENDPOINT,
} from "@maple/widgets/dashboard"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { chartFrameClass } from "@maple/views/kit/ChartFrame"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { LinkedChartSlot } from "@maple/views/kit/charts/LinkedCursor"

// Each chart branch hands its chart only the settings it declares.
// TODO(chart-axes): line/area/bar thresholds, log scale and soft bounds are not drawn yet.

type Widget = TileWidget
type Rows = ReadonlyArray<Record<string, unknown>>
type Primitive = Readonly<Record<string, string | number | boolean>>

export type ChartWidgetOptions = Readonly<{
	defaultChartId: string
	defaultLegend?: "visible" | "hidden" | "right" | undefined
	className?: string | undefined
}>

const CHART_WIDGET: ChartWidgetOptions = { defaultChartId: "query-builder-line", defaultLegend: "hidden" }

export const CHART_WIDGETS = {
	chart: CHART_WIDGET,
	pie: { defaultChartId: "query-builder-pie", defaultLegend: "right" },
	histogram: { defaultChartId: "query-builder-histogram" },
	heatmap: { defaultChartId: "query-builder-heatmap", className: "h-full w-full" },
	funnel: { defaultChartId: "query-builder-funnel" },
	paths: { defaultChartId: "query-builder-paths", className: "h-full w-full" },
	hbar: { defaultChartId: "query-builder-hbar" },
} satisfies Readonly<Record<string, ChartWidgetOptions>>

/** Converted rows by source rows, so a chart re-rendered over the same answer gets the same array. */
const primitiveCache = new WeakMap<Rows, ReadonlyArray<Primitive>>()

export const primitiveRows = (rows: Rows): ReadonlyArray<Primitive> => {
	const cached = primitiveCache.get(rows)
	if (cached !== undefined) return cached
	const converted = toPrimitiveRows(rows)
	primitiveCache.set(rows, converted)
	return converted
}

const toPrimitiveRows = (rows: Rows): ReadonlyArray<Primitive> =>
	Arr.map(rows, (row) =>
		Rec.fromEntries(
			Arr.flatMap(
				Rec.toEntries(row),
				([key, value]): ReadonlyArray<readonly [string, string | number | boolean]> =>
					// Keep the bucket but omit missing readings so chart gaps survive.
					typeof value === "string" ||
					typeof value === "boolean" ||
					(typeof value === "number" && Number.isFinite(value))
						? [[key, value] as const]
						: [],
			),
		),
	)

/**
 * The funnel's bars are ordered steps of one population, not categories: it reads the product-event
 * funnel route. A share strips the endpoint, so there any route-fed funnel counts.
 */
const isStepFunnel = (dataSource: unknown): boolean => {
	const endpoint = dataSourceEndpoint(dataSource)
	return endpoint === null
		? Predicate.hasProperty(dataSource, "kind") && dataSource.kind === "route"
		: endpoint === PRODUCT_EVENTS_FUNNEL_ENDPOINT
}

/** PromQL answers rates per second already; every other source's rates are counts per bucket. */
export const rateBasisOf = (dataSource: unknown): RateBasis =>
	Predicate.hasProperty(dataSource, "kind") && dataSource.kind === "promql" ? "per_second" : "per_bucket"

const skeletonOf = (category: ChartCategory, widget: Widget): ChartSkeletonVariant =>
	category === "funnel" && widget.display.funnel?.variant === "dropoff" ? "funnel-dropoff" : category

/** Charts drawn on the canvas need the theme and the chart runtime; the DOM ones do not. */
const isCanvas = (category: ChartCategory) =>
	category === "line" ||
	category === "area" ||
	category === "bar" ||
	category === "pie" ||
	category === "histogram" ||
	category === "heatmap"

type Render = Readonly<{
	category: ChartCategory
	data: Rows
	className: string
	legend: "visible" | "hidden" | "right" | undefined
}>

/** A validated colour resolved to a literal, else `--destructive`. */
const thresholdColor = (theme: ThemeColors, color: string | undefined): string => {
	const fallback = resolveColor(theme, "--destructive")
	const validated = validateCssColor(color)
	if (validated === null || validated === undefined) return fallback
	const resolved = resolveColor(theme, validated, fallback)
	return /var\(|currentcolor/i.test(resolved) ? fallback : resolved
}

/** The cartesian block every line, area and bar chart reads. */
const axisSpecOf = (widget: Widget, theme: ThemeColors): TimeseriesAxisSpec => ({
	thresholds: Arr.map(widget.display.thresholds ?? [], (threshold) => ({
		value: threshold.value,
		color: thresholdColor(theme, threshold.color),
		label: threshold.label ?? null,
	})),
	logScale: widget.display.yAxis?.logScale === true,
	softMin: widget.display.yAxis?.softMin ?? null,
	softMax: widget.display.yAxis?.softMax ?? null,
	fitYAxisToData: widget.display.yAxis?.fitYAxisToData === true,
})

/** What the surface's overlays reserve and draw on this tile's plot; none on a tile that carries none. */
const plottedOf = <M>(
	h: Html.H<M>,
	ctx: TileContext<M>,
	widget: Widget,
	data: Rows,
	nowMs: number,
): Option.Option<PlottedOverlays<M>> =>
	Option.map(Option.fromUndefinedOr(ctx.overlays), (overlays) =>
		plottedOverlays(h, {
			overlays,
			rows: primitiveRows(data),
			scope: widget.id,
			unit: widget.display.unit,
			timeZone: ctx.timeZone,
			nowMs,
		}),
	)

/** Exemplars stretch the y axis's soft top; a soft top the widget set itself is never lowered. */
export const stretchedAxis = (axis: TimeseriesAxisSpec, softMax: number | undefined): TimeseriesAxisSpec =>
	softMax === undefined
		? axis
		: { ...axis, softMax: Num.ReducerMax.combine(softMax, axis.softMax ?? softMax) }

const softMaxOf = <M>(plotted: Option.Option<PlottedOverlays<M>>): number | undefined =>
	Option.getOrUndefined(Option.flatMapNullishOr(plotted, (drawn) => drawn.softMax))

const marginTopOf = <M>(plotted: Option.Option<PlottedOverlays<M>>): number | undefined =>
	Option.getOrUndefined(Option.flatMapNullishOr(plotted, (drawn) => drawn.marginTop))

/**
 * The layers sit beside the chart, in a box the chart fills, so the plot geometry lines up as is.
 * A tile that reads overlays has the box from its first render: a late answer never remounts the chart.
 */
const withOverlays = <M>(
	h: Html.H<M>,
	ctx: TileContext<M>,
	plotted: Option.Option<PlottedOverlays<M>>,
	chart: View.Content<M>,
): View.Content<M> =>
	Option.match(plotted, {
		onNone: () => chart,
		onSome: (drawn) => PlotLayers(h, chart, drawn.layers(ctx.chart)),
	})

export const breakdownRowKindOf = (source: unknown) => {
	// The renderer sees the transformed rows. Both transforms supply category names.
	const transform = dataSourceTransform(source)
	if (transform?.fieldMap?.name !== undefined || transform?.flattenSeries !== undefined) return "breakdown"
	const kind = dataSourceQuerySet(source)?.resultShape
	return kind === "timeseries" || kind === "breakdown" ? kind : undefined
}

const chartView = <M>(h: Html.H<M>, ctx: TileContext<M>, widget: Widget, render: Render) => {
	const display = widget.display
	const presentation = display.chartPresentation
	const tooltip = presentation?.tooltip
	const common = { model: ctx.chart, onMessage: ctx.onChart }
	const theme = ctx.themeColors
	const { data, className } = render
	if (isCanvas(render.category) && ctx.chartRuntime._tag === "Failed")
		return chartRuntimeFailedState(h, ctx.reloadPage ?? null)
	if (isCanvas(render.category) && (theme === null || !isChartRuntimeReady(ctx.chartRuntime)))
		return ChartSkeleton(h, skeletonOf(render.category, widget))
	switch (render.category) {
		case "line":
		case "area": {
			if (theme === null || ctx.nowMs === null) return ChartSkeleton(h, render.category)
			const plotted = plottedOf(h, ctx, widget, data, ctx.nowMs)
			return withOverlays(
				h,
				ctx,
				plotted,
				AreaChart(h, {
					...common,
					chartId: widget.id,
					data: primitiveRows(data),
					theme,
					unit: display.unit,
					rateBasis: rateBasisOf(widget.dataSource),
					timeZone: ctx.timeZone,
					nowMs: ctx.nowMs,
					className,
					showTooltip: tooltip !== "hidden",
					ariaLabel: titleOf(ctx, display.title, "Untitled"),
					legend: render.legend ?? "hidden",
					mark: render.category,
					...(render.category === "area" ? { stacked: display.stacked === true } : undefined),
					curveType: display.curveType === "monotone" ? "monotone" : "linear",
					...Option.match(Option.fromUndefinedOr(presentation?.showPoints), {
						onNone: () => undefined,
						onSome: (showPoints) => ({ showPoints }),
					}),
					seriesStats: presentation?.seriesStats === true,
					axis: stretchedAxis(axisSpecOf(widget, theme), softMaxOf(plotted)),
					reportPlot: ctx.overlays !== undefined,
					marginTop: marginTopOf(plotted),
				}),
			)
		}
		case "bar": {
			if (theme === null || ctx.nowMs === null) return ChartSkeleton(h, "bar")
			const plotted = plottedOf(h, ctx, widget, data, ctx.nowMs)
			return withOverlays(
				h,
				ctx,
				plotted,
				BarChart(h, {
					...common,
					chartId: widget.id,
					data: primitiveRows(data),
					theme,
					unit: display.unit,
					rateBasis: rateBasisOf(widget.dataSource),
					timeZone: ctx.timeZone,
					nowMs: ctx.nowMs,
					stacked: display.stacked === true,
					className,
					showTooltip: tooltip !== "hidden",
					ariaLabel: titleOf(ctx, display.title, "Untitled"),
					legend: render.legend ?? "hidden",
					seriesStats: presentation?.seriesStats === true,
					axis: stretchedAxis(axisSpecOf(widget, theme), softMaxOf(plotted)),
					reportPlot: ctx.overlays !== undefined,
					marginTop: marginTopOf(plotted),
				}),
			)
		}
		case "pie":
			return theme === null
				? ChartSkeleton(h, "pie")
				: PieChart(h, {
						...common,
						chartId: widget.id,
						data,
						theme,
						className,
						...Option.match(Option.fromUndefinedOr(render.legend), {
							onNone: () => undefined,
							onSome: (legend) => ({ legend }),
						}),
						...Option.match(Option.fromUndefinedOr(tooltip), {
							onNone: () => undefined,
							onSome: (tooltip) => ({ tooltip }),
						}),
						...Option.match(Option.fromUndefinedOr(display.unit), {
							onNone: () => undefined,
							onSome: (unit) => ({ unit }),
						}),
						...Option.match(Option.fromUndefinedOr(display.pie?.donut), {
							onNone: () => undefined,
							onSome: (donut) => ({ donut }),
						}),
						...Option.match(Option.fromUndefinedOr(display.pie?.innerRadius), {
							onNone: () => undefined,
							onSome: (innerRadius) => ({ innerRadius }),
						}),
						...Option.match(Option.fromUndefinedOr(display.pie?.showLabels), {
							onNone: () => undefined,
							onSome: (showLabels) => ({ showLabels }),
						}),
						...Option.match(Option.fromUndefinedOr(display.pie?.showPercent), {
							onNone: () => undefined,
							onSome: (showPercent) => ({ showPercent }),
						}),
					})

		case "histogram":
			return theme === null
				? ChartSkeleton(h, "histogram")
				: HistogramChart(h, {
						...common,
						chartId: widget.id,
						data,
						theme,
						className,
						...Option.match(Option.fromUndefinedOr(tooltip), {
							onNone: () => undefined,
							onSome: (tooltip) => ({ tooltip }),
						}),
						...Option.match(Option.fromUndefinedOr(display.unit), {
							onNone: () => undefined,
							onSome: (unit) => ({ unit }),
						}),
						...Option.match(Option.fromUndefinedOr(display.yAxis?.logScale), {
							onNone: () => undefined,
							onSome: (logScale) => ({ logScale }),
						}),
						...Option.match(Option.fromUndefinedOr(display.histogram?.bucketCount), {
							onNone: () => undefined,
							onSome: (bucketCount) => ({ bucketCount }),
						}),
						...Option.match(Option.fromUndefinedOr(display.histogram?.bucketWidth), {
							onNone: () => undefined,
							onSome: (bucketWidth) => ({ bucketWidth }),
						}),
						...Option.match(Option.fromUndefinedOr(display.histogram?.logScaleY), {
							onNone: () => undefined,
							onSome: (logScaleY) => ({ logScaleY }),
						}),
					})

		case "heatmap":
			return theme === null
				? ChartSkeleton(h, "heatmap")
				: HeatmapChart(h, {
						...common,
						chartId: widget.id,
						data,
						theme,
						className,
						tooltip,
						unit: display.unit,
						colorScale: display.heatmap?.colorScale,
						scaleType: display.heatmap?.scaleType,
					})

		case "funnel": {
			const inputs = {
				data,
				className,
				unit: display.unit,
				showStepPercent: display.funnel?.showStepPercent,
				isSingleHue: isStepFunnel(widget.dataSource),
				rowKind: breakdownRowKindOf(widget.dataSource),
			}
			return display.funnel?.variant === "dropoff"
				? FunnelDropoffChart(h, { ...common, ...inputs })
				: FunnelChart(h, { ...common, ...inputs })
		}
		case "paths":
			return PathsChart(h, { ...common, data, className, direction: display.paths?.direction })

		case "hbar":
			return HbarChart(h, {
				...common,
				data,
				className,
				unit: display.unit,
				rowKind: breakdownRowKindOf(widget.dataSource),
			})
	}
}

export type RegistryChartInputs<M> = Readonly<{
	slot: string
	chart: Chart.Model
	onChart: (message: Chart.Message) => M
	theme: ThemeColors | null
	chartRuntime: ChartRuntime
	nowMs: number | null
	timeZone: string
	chartId: string
	data: Rows
	className: string
}>

/**
 * A registry chart with only `data` and `className` set (the picker and gallery thumbnails): every
 * other setting at the chart's own default.
 */
export const registryChartView = <M>(h: Html.H<M>, inputs: RegistryChartInputs<M>) => {
	const category = chartCategoryOf(inputs.chartId) ?? "line"
	const widget: Widget = {
		id: inputs.slot,
		visualization: "chart",
		dataSource: null,
		display: { chartId: inputs.chartId },
	}
	const ctx: TileContext<M> = {
		h,
		state: { _tag: "Loading" },
		isEdit: false,
		menu: null,
		isMenuOpen: false,
		hasGrip: false,
		configure: null,
		chart: inputs.chart,
		themeColors: inputs.theme,
		chartRuntime: inputs.chartRuntime,
		nowMs: inputs.nowMs,
		timeZone: inputs.timeZone,
		tableSort: { key: null, dir: "desc" },
		onChart: inputs.onChart,
		onSort: () => inputs.onChart(Chart.Message.LeftChart()),
	}
	return chartView(h, ctx, widget, {
		category,
		data: inputs.data,
		className: inputs.className,
		legend: undefined,
	})
}

/** Latest closed-bucket figure for single-series or stacked chart tiles (never sums unstacked lines). */
const headerReadoutOf = (
	data: Rows | undefined,
	category: ChartCategory | undefined,
	widget: Widget,
	nowMs: number | null,
	hiddenKeys: ReadonlyArray<string>,
): string | undefined => {
	if (data === undefined || data.length === 0 || nowMs === null) return undefined
	if (category !== "line" && category !== "area" && category !== "bar") return undefined
	const prim = category === "bar" ? bucketBarSeries(primitiveRows(data)) : primitiveRows(data)
	const { definitions } = seriesDefinitionsOf(prim)
	if (definitions.length === 0) return undefined
	const isStacked = category !== "line" && widget.display.stacked === true
	if (definitions.length > 1 && !isStacked) return undefined
	const hidden = hiddenChartKeys(hiddenKeys, definitions)
	const keys = Arr.flatMap(definitions, ({ chartKey }) => (hidden.includes(chartKey) ? [] : [chartKey]))
	const normalised = normaliseRows(prim, definitions)
	const interval = bucketSecondsOf(normalised)
	if (interval === undefined) return undefined
	const scaled = scaleRates(normalised, keys, widget.display.unit, interval, rateBasisOf(widget.dataSource))
	const firstPartial = findFirstPartialIndex(scaled, { now: nowMs })
	const closedCount = firstPartial === -1 ? scaled.length : firstPartial
	const row = scaled[Num.decrement(closedCount)]
	if (row === undefined || !Arr.some(keys, (key) => row[key] != null)) return undefined
	const total = Arr.reduce(keys, 0, (sum, key) => Num.sum(sum, asFiniteNumber(row[key])))
	return formatValueByUnit(total, widget.display.unit)
}

/** One chart widget: the frame, the empty state when nothing is chartable, else the chart. */
export const chartWidgetTile = <M>(
	h: Html.H<M>,
	ctx: TileContext<M>,
	widget: Widget,
	options: ChartWidgetOptions,
) => {
	const chartId = widget.display.chartId ?? options.defaultChartId
	const category = chartCategoryOf(chartId)
	const skeleton = ChartSkeleton(h, category === undefined ? "line" : skeletonOf(category, widget))
	const state = ctx.state
	const data: Rows | undefined =
		state._tag === "Ready" && state.data !== null && state.data._tag === "Rows"
			? state.data.rows
			: undefined
	const legend = widget.display.chartPresentation?.legend ?? options.defaultLegend
	const isTimeseries = category === "line" || category === "area" || category === "bar"
	const hoists = isTimeseries && legend !== "visible" && legend !== "right"
	const theme = ctx.themeColors
	const rawLegendItems =
		!hoists || data === undefined || data.length === 0 || theme === null
			? undefined
			: isServiceChart(chartId)
				? ctx.nowMs === null
					? undefined
					: serviceLegend(chartId, data, theme, ctx.timeZone, ctx.nowMs)
				: category === "bar"
					? hoistedBarSeries(primitiveRows(data), theme)
					: hoistedSeries(primitiveRows(data), theme)
	const legendItems =
		rawLegendItems !== undefined && category !== "line" && widget.display.stacked === true
			? Arr.reverse(rawLegendItems)
			: rawLegendItems
	const header =
		legendItems !== undefined && !isServiceChart(chartId)
			? headerLegendState(legendItems, ctx.chart)
			: null
	const legendInteractive =
		header === null
			? undefined
			: {
					visible: header.visible,
					focusedKey: header.focusedKey,
					pinnedKey: ctx.chart.highlightedKey,
					onMessage: ctx.onChart,
				}
	const headerReadout =
		category !== undefined && !isServiceChart(chartId)
			? headerReadoutOf(data, category, widget, ctx.nowMs, ctx.chart.hiddenKeys)
			: undefined
	// A tile that needs the chart runtime says it failed even while its data is still loading.
	const runtimeFailed =
		category !== undefined &&
		(isCanvas(category) || isServiceChart(chartId)) &&
		ctx.chartRuntime._tag === "Failed"
	const options_ = frame(ctx, widget, {
		loadingSkeleton: runtimeFailed ? chartRuntimeFailedState(h, ctx.reloadPage ?? null) : skeleton,
		legendItems,
		legendInteractive,
		headerReadout,
	})
	const linkable =
		ctx.isLinkedCursor === true &&
		widget.timeRange === undefined &&
		(isTimeseries || (category !== undefined && isServiceChart(chartId)))
	const wrapLinked = (content: View.Content<M>): View.Content<M> =>
		linkable ? LinkedChartSlot(h, widget.id, content) : content
	return widgetFrame(h, options_, () => {
		if (category === undefined) return []
		if (runtimeFailed) return [chartRuntimeFailedState(h, ctx.reloadPage ?? null)]
		if (data === undefined || data.length === 0) return [widgetEmptyState(h)]
		if (isServiceChart(chartId))
			return theme === null || ctx.nowMs === null || !isChartRuntimeReady(ctx.chartRuntime)
				? [skeleton]
				: [
						wrapLinked(
							serviceChart(
								h,
								ctx,
								widget,
								chartId,
								data,
								theme,
								ctx.nowMs,
								options.className ?? chartFrameClass("fill"),
							),
						),
					]
		return [
			wrapLinked(
				chartView(h, header === null ? ctx : { ...ctx, chart: header.chart }, widget, {
					category,
					data,
					className: options.className ?? chartFrameClass("fill"),
					legend,
				}),
			),
		]
	})
}
