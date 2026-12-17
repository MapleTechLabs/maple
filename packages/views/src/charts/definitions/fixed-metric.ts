import { areaY, d3Curve, defineChart, dot, lineY, type ChartPoint, type ChartValue } from "@tanstack/charts"
import { curveMonotoneX } from "d3-shape"
import { focusCrosshair, focusDot } from "../plot/plot-focus"
import { findFirstPartialIndex, splitAtFirstPartial } from "../plot/partial-buckets"
import { seriesRuns, silenceBridges } from "../plot/series-gaps"
import { formatBucketLabel, formatErrorRate, formatLatency, formatThroughput } from "@maple/ui/lib/format"
import { Number as Num, Option, Array as Arr } from "effect"
import { ChartTooltip, type ChartSpec } from "../chart-spec"
import {
	ERROR_KEY,
	type FixedMetricModel,
	fixedMetricModel,
	LATENCY_SERIES,
	THROUGHPUT_KEY,
	throughputPlot,
	TRACED_KEY,
} from "../fixed-metric-series"
import { pinnedTimeXAxis } from "../plot/bucket-axis"
import { timeseriesXAxis } from "../plot/timeseries-axis"
import { timeseriesYAxis } from "../timeseries"
import { asFiniteNumber, type TimeseriesRow } from "../timeseries-rows"
import type { BuiltChart } from "./built-chart"
import {
	AREA_FILL_END,
	AREA_FILL_PARTIAL,
	roundCapDasharray,
	SERIES_STROKE_WIDTH,
	verticalGradient,
} from "./fixed-metric-axes"
import { cursorTooltip, tooltipFocusCapture } from "./plot-constants"
import { gradientId, gradientUrl, type GradientId } from "./gradient-id"

// The definitions of the throughput, error rate and latency charts.

type FixedMetricSpec = Extract<ChartSpec, { readonly _tag: "FixedMetric" }>
type Point = ChartPoint<TimeseriesRow, ChartValue, number>

/** One tooltip row reader. */
interface TooltipSeries {
	readonly label: string
	readonly color: string
	readonly dashed?: boolean
	readonly value: (row: TimeseriesRow) => number | null
	readonly format: (value: number) => string
}

const STROKE_WIDTH = SERIES_STROKE_WIDTH
/** Monotone like every other time-series chart: it smooths without overshooting a bucket. */
const curve = d3Curve(curveMonotoneX)
const at = (row: TimeseriesRow) => row.date
const valueOf = (key: string) => (row: TimeseriesRow) => asFiniteNumber(row[key])
/** A missing value stays null, so the line bridges or breaks on it and the focus dot skips it. */
const gapValueOf = (key: string) => (row: TimeseriesRow) =>
	row[key] == null ? null : asFiniteNumber(row[key])
const read = (key: string) => (row: TimeseriesRow) => {
	const value = row[key]
	return typeof value === "number" ? value : null
}

const colorOf = (spec: FixedMetricSpec, key: string): string => spec.colors[key] ?? ""
/** `{ margin }` with the spec's left and right locks, or nothing when it sets neither. */
const marginOf = (spec: FixedMetricSpec) =>
	spec.marginLeft === undefined && spec.marginRight === undefined
		? undefined
		: {
				margin: {
					...Option.match(Option.fromUndefinedOr(spec.marginLeft), {
						onNone: () => undefined,
						onSome: (marginLeft) => ({ left: marginLeft }),
					}),
					...Option.match(Option.fromUndefinedOr(spec.marginRight), {
						onNone: () => undefined,
						onSome: (marginRight) => ({ right: marginRight }),
					}),
				},
			}
/** The x axis: pinned to the spec's window when it sets one, else over the drawn rows. */
const xAxisOf = (spec: FixedMetricSpec, model: FixedMetricModel) =>
	spec.xDomainMs === undefined
		? timeseriesXAxis(model.axisContext)
		: pinnedTimeXAxis(model.axisContext, spec.xDomainMs)
const chromeOf = (spec: FixedMetricSpec) => ({
	border: colorOf(spec, "border"),
	background: colorOf(spec, "background"),
})

/** The tooltip body as data: rows off `points[0].datum`, nulls skipped. */
const bucketTooltip =
	(
		model: FixedMetricModel,
		series: ReadonlyArray<TooltipSeries>,
		focus: ReturnType<typeof tooltipFocusCapture>,
	) =>
	(points: ReadonlyArray<Point>): Option.Option<ChartTooltip> =>
		Option.map(Option.fromNullishOr(points[0]), ({ datum }) => {
			// The series nearest the cursor is emphasised.
			const highlighted = focus.highlight(
				Arr.map(series, (entry) => [entry.label, entry.value(datum)] as const),
			)
			const base = {
				heading: formatBucketLabel(datum.bucket, model.axisContext, "tooltip"),
				rows: Arr.flatMap(series, (entry) => {
					const value = entry.value(datum)
					return value == null
						? []
						: [
								{
									label: entry.label,
									color: entry.color,
									dashed: entry.dashed ?? false,
									value: entry.format(value),
								},
							]
				}),
			}
			return highlighted === undefined
				? ChartTooltip.Bucket(base)
				: ChartTooltip.Bucket({ ...base, highlighted })
		})

const throughputChart = (spec: FixedMetricSpec): BuiltChart<TimeseriesRow, ChartValue, number> => {
	const model = fixedMetricModel(spec.rows, spec.timeZone, spec.nowMs)
	const focus = tooltipFocusCapture()
	const plot = throughputPlot(model, spec.perSecond)
	const { rows, rateLabel, hasSampling, hasErrors, hasTraced } = plot
	const throughputColor = colorOf(spec, "throughput")
	const errorColor = colorOf(spec, "error")
	const chrome = chromeOf(spec)
	const { solid, dashed } = splitAtFirstPartial(rows, [THROUGHPUT_KEY], model.trimOptions)
	const hasDashed = dashed.length > 0
	const fillId = gradientId(spec.gradientPrefix, "fill")
	const fadedFillId = gradientId(spec.gradientPrefix, "fill", "partial")
	const partialDash = roundCapDasharray(4, 4, STROKE_WIDTH)
	const errorDash = roundCapDasharray(3, 3, 1.5)
	const tracedDash = roundCapDasharray(4, 4, 1)

	const band = (slice: ReadonlyArray<TimeseriesRow>, fill: GradientId, partial: boolean) =>
		areaY(slice, {
			id: partial ? "throughput-area-partial" : "throughput-area",
			x: at,
			y: valueOf(THROUGHPUT_KEY),
			y1: () => 0,
			fill: gradientUrl(fill),
			fillOpacity: 1,
			curve,
			stroke: "none",
		})
	const edge = (slice: ReadonlyArray<TimeseriesRow>, partial: boolean) =>
		lineY(slice, {
			curve,
			id: partial ? "throughput-partial" : "throughput",
			x: at,
			y: valueOf(THROUGHPUT_KEY),
			stroke: throughputColor,
			strokeWidth: STROKE_WIDTH,
			...(partial ? { strokeDasharray: partialDash } : undefined),
		})
	const errorLine = (slice: ReadonlyArray<TimeseriesRow>, partial: boolean) =>
		lineY(slice, {
			curve,
			id: partial ? "error-throughput-partial" : "error-throughput",
			x: at,
			y: valueOf(ERROR_KEY),
			stroke: errorColor,
			strokeWidth: 1.5,
			strokeDasharray: errorDash,
			...(partial ? { strokeOpacity: 0.5 } : undefined),
		})
	const tracedLine = lineY(rows, {
		curve,
		id: "traced-throughput",
		x: at,
		y: valueOf(TRACED_KEY),
		stroke: throughputColor,
		strokeWidth: 1,
		strokeDasharray: tracedDash,
		strokeOpacity: 0.5,
	})

	const definition = defineChart({
		...marginOf(spec),
		gradients: [
			verticalGradient(fillId, throughputColor),
			...(hasDashed
				? [verticalGradient(fadedFillId, throughputColor, AREA_FILL_PARTIAL, AREA_FILL_END)]
				: []),
		],
		marks: [
			band(solid, fillId, false),
			...(hasDashed ? [band(dashed, fadedFillId, true)] : []),
			edge(solid, false),
			...(hasDashed ? [edge(dashed, true)] : []),
			...(hasErrors ? [errorLine(solid, false)] : []),
			...(hasErrors && hasDashed ? [errorLine(dashed, true)] : []),
			...(hasTraced ? [tracedLine] : []),
			focusDot(rows, at, valueOf(THROUGHPUT_KEY), throughputColor, chrome),
			...(hasErrors ? [focusDot(rows, at, valueOf(ERROR_KEY), errorColor, chrome)] : []),
			focusCrosshair(chrome),
		],
		scales: {
			x: xAxisOf(spec, model),
			y: timeseriesYAxis({
				rows,
				visibleKeys: [THROUGHPUT_KEY, ERROR_KEY, TRACED_KEY],
				format: (tick: number) => formatThroughput(tick, rateLabel),
			}).y,
		},
		focus: "group-x",
		focusRing: false,
		tooltip: spec.showTooltip ? cursorTooltip<TimeseriesRow>(focus.anchor) : false,
	})

	const withSuffix = (value: number) => formatThroughput(value, rateLabel)
	const tooltipSeries: ReadonlyArray<TooltipSeries> = [
		{
			label: hasSampling ? "Estimated" : "Throughput",
			color: throughputColor,
			value: read(THROUGHPUT_KEY),
			format: (value) => `${hasSampling ? "~" : ""}${withSuffix(value)}`,
		},
		...(hasErrors
			? [
					{
						label: "Errors",
						color: errorColor,
						dashed: true,
						value: (row: TimeseriesRow) => {
							const value = row[ERROR_KEY]
							return typeof value === "number" && value > 0 ? value : null
						},
						format: withSuffix,
					},
				]
			: []),
		...(hasTraced
			? [
					{
						label: "Traced",
						color: throughputColor,
						dashed: true,
						value: read(TRACED_KEY),
						format: withSuffix,
					},
				]
			: []),
	]
	return {
		definition,
		focusKeyOf: (point) => point.datum.bucket,
		tooltipOf: bucketTooltip(model, tooltipSeries, focus),
	}
}

/** `errorRateCeiling`: the worst bucket plus 20% headroom, never below 1% nor above 100%. */
const errorRateCeiling = (rows: ReadonlyArray<Record<string, unknown>>): number => {
	const dataMax = Arr.reduce(rows, 0, (max, row) => {
		const value = row.errorRate
		return typeof value === "number" && Number.isFinite(value) && value > max ? value : max
	})
	return Num.ReducerMin.combine(1, Num.ReducerMax.combine(Num.multiply(dataMax, 1.2), 0.01))
}

const errorRateChart = (spec: FixedMetricSpec): BuiltChart<TimeseriesRow, ChartValue, number> => {
	const model = fixedMetricModel(spec.rows, spec.timeZone, spec.nowMs)
	const focus = tooltipFocusCapture()
	const { plotRows } = model
	const color = colorOf(spec, "errorRate")
	const chrome = chromeOf(spec)
	const { solid, dashed } = splitAtFirstPartial(plotRows, ["errorRate"], model.trimOptions)
	const partialDash = roundCapDasharray(4, 4, STROKE_WIDTH)
	const fillId = gradientId(spec.gradientPrefix, "fill")
	const fadedFillId = gradientId(spec.gradientPrefix, "fill", "partial")
	const value = valueOf("errorRate")
	const band = (slice: ReadonlyArray<TimeseriesRow>, fill: GradientId) =>
		areaY(slice, {
			id: fill === fillId ? "error-rate-area" : "error-rate-area-partial",
			x: at,
			y: value,
			y1: () => 0,
			fill: gradientUrl(fill),
			fillOpacity: 1,
			curve,
			stroke: "none",
		})
	const edge = (slice: ReadonlyArray<TimeseriesRow>, partial: boolean) =>
		lineY(slice, {
			curve,
			id: partial ? "error-rate-partial" : "error-rate",
			x: at,
			y: value,
			stroke: color,
			strokeWidth: STROKE_WIDTH,
			...(partial ? { strokeDasharray: partialDash } : undefined),
		})
	const hasDashed = dashed.length > 0
	const definition = defineChart({
		...marginOf(spec),
		gradients: [
			verticalGradient(fillId, color),
			...(hasDashed ? [verticalGradient(fadedFillId, color, AREA_FILL_PARTIAL, AREA_FILL_END)] : []),
		],
		marks: [
			band(solid, fillId),
			...(hasDashed ? [band(dashed, fadedFillId)] : []),
			edge(solid, false),
			...(hasDashed ? [edge(dashed, true)] : []),
			focusDot(plotRows, at, value, color, chrome),
			focusCrosshair(chrome),
		],
		scales: {
			x: xAxisOf(spec, model),
			y: timeseriesYAxis({
				rows: plotRows,
				visibleKeys: ["errorRate"],
				softMin: 0,
				softMax: errorRateCeiling(plotRows),
				unit: "percent",
			}).y,
		},
		focus: "group-x",
		focusRing: false,
		tooltip: spec.showTooltip ? cursorTooltip<TimeseriesRow>(focus.anchor) : false,
	})
	const series = [{ label: "Error rate", color, value: read("errorRate"), format: formatErrorRate }]
	return {
		definition,
		focusKeyOf: (point) => point.datum.bucket,
		tooltipOf: bucketTooltip(model, series, focus),
	}
}

/**
 * A run split at the first in-flight bucket. Like `splitAtFirstPartial`, the last closed reading
 * belongs to both halves, so the dashed tail starts where the solid line ends.
 */
const splitRunAt = (run: ReadonlyArray<TimeseriesRow>, partialFromMs: number | null) => {
	const first =
		partialFromMs === null
			? Option.none()
			: Arr.findFirstIndex(run, (row) => row.date.getTime() >= partialFromMs)
	return Option.match(first, {
		onNone: () => ({ solid: run, dashed: [] }),
		onSome: (index) => ({
			solid: run.slice(0, index),
			dashed: run.slice(Num.ReducerMax.combine(0, Num.decrement(index))),
		}),
	})
}

const latencyChart = (spec: FixedMetricSpec): BuiltChart<TimeseriesRow, ChartValue, number> => {
	const model = fixedMetricModel(spec.rows, spec.timeZone, spec.nowMs)
	const focus = tooltipFocusCapture()
	const { plotRows } = model
	const chrome = chromeOf(spec)
	const series = Arr.map(spec.latencySeries ?? LATENCY_SERIES, (entry) => ({
		...entry,
		color: colorOf(spec, entry.key),
	}))
	const keys = Arr.map(series, (entry) => entry.key)
	const partialDash = roundCapDasharray(4, 4, STROKE_WIDTH)
	const line = (
		slice: ReadonlyArray<TimeseriesRow>,
		entry: (typeof series)[number],
		dash: boolean,
		run: number,
	) =>
		lineY(slice, {
			curve,
			id: dash ? `${entry.key}-partial:${run}` : `${entry.key}:${run}`,
			x: at,
			y: gapValueOf(entry.key),
			stroke: entry.color,
			strokeWidth: STROKE_WIDTH,
			...(dash ? { strokeDasharray: partialDash } : undefined),
		})
	const runs = Arr.map(series, (entry) => ({ entry, ...seriesRuns(plotRows, gapValueOf(entry.key), at) }))
	// The in-flight boundary comes from the whole window: a run's own readings can sit buckets apart,
	// which would read as a wider bucket and mark closed readings in flight.
	const partialFromMs = plotRows[findFirstPartialIndex(plotRows, model.trimOptions)]?.date.getTime() ?? null
	const lines = Arr.flatMap(runs, ({ entry, runs: entryRuns }) =>
		Arr.flatMap(entryRuns, (run, index) => {
			const { solid, dashed } = splitRunAt(run, partialFromMs)
			return [
				line(solid, entry, false, index),
				...(dashed.length > 0 ? [line(dashed, entry, true, index)] : []),
			]
		}),
	)
	const definition = defineChart({
		...marginOf(spec),
		marks: [
			...Arr.map(runs, ({ entry, silences }) =>
				silenceBridges(`${entry.key}-silence`, silences, at, gapValueOf(entry.key), entry.color),
			),
			...lines,
			...Arr.map(runs, ({ entry, lone }) =>
				dot(lone, {
					x: at,
					y: gapValueOf(entry.key),
					r: Num.increment(STROKE_WIDTH),
					fill: entry.color,
				}),
			),
			...Arr.map(series, (entry) => focusDot(plotRows, at, gapValueOf(entry.key), entry.color, chrome)),
			focusCrosshair(chrome),
		],
		scales: {
			x: xAxisOf(spec, model),
			y: timeseriesYAxis({ rows: plotRows, visibleKeys: keys, unit: "duration_ms" }).y,
		},
		focus: "group-x",
		focusRing: false,
		tooltip: spec.showTooltip ? cursorTooltip<TimeseriesRow>(focus.anchor) : false,
	})
	const tooltipSeries = Arr.map(series, (entry) => ({
		label: entry.label,
		color: entry.color,
		value: read(entry.key),
		format: formatLatency,
	}))
	return {
		definition,
		focusKeyOf: (point) => point.datum.bucket,
		tooltipOf: bucketTooltip(model, tooltipSeries, focus),
	}
}

/**
 * The apdex axis floor: a tenth below the lowest score, rounded down to a tenth. A dip from 0.99
 * to 0.91 then reads on a 0.8 to 1 axis instead of a sliver at the top; a collapse still shows 0.
 */
export const apdexAxisFloor = (rows: ReadonlyArray<TimeseriesRow>): number => {
	const scores = Arr.filter(
		Arr.map(rows, (row) => row.apdexScore),
		(score): score is number => typeof score === "number" && Number.isFinite(score),
	)
	if (scores.length === 0) return 0
	return Num.ReducerMax.combine(
		0,
		Num.divideUnsafe(
			Math.floor(
				Num.divideUnsafe(
					Num.round(Num.multiply(Num.subtract(Num.ReducerMin.combineAll(scores), 0.1), 1000), 0),
					100,
				),
			),
			10,
		),
	)
}

/** The apdex chart: the band and its top edge on an axis zoomed to the scores, the in-flight tail dashed. */
const apdexChart = (spec: FixedMetricSpec): BuiltChart<TimeseriesRow, ChartValue, number> => {
	const model = fixedMetricModel(spec.rows, spec.timeZone, spec.nowMs)
	const focus = tooltipFocusCapture()
	const { plotRows } = model
	const color = colorOf(spec, "apdexScore")
	const chrome = chromeOf(spec)
	const { solid, dashed } = splitAtFirstPartial(plotRows, ["apdexScore"], model.trimOptions)
	const partialDash = roundCapDasharray(4, 4, STROKE_WIDTH)
	const fillId = gradientId(spec.gradientPrefix, "fill")
	const fadedFillId = gradientId(spec.gradientPrefix, "fill", "partial")
	const value = valueOf("apdexScore")
	const floor = apdexAxisFloor(plotRows)
	const band = (slice: ReadonlyArray<TimeseriesRow>, fill: GradientId) =>
		areaY(slice, {
			id: fill === fillId ? "apdex-area" : "apdex-area-partial",
			x: at,
			y: value,
			y1: () => floor,
			fill: gradientUrl(fill),
			fillOpacity: 1,
			curve,
			stroke: "none",
		})
	const edge = (slice: ReadonlyArray<TimeseriesRow>, partial: boolean) =>
		lineY(slice, {
			curve,
			id: partial ? "apdex-partial" : "apdex",
			x: at,
			y: value,
			stroke: color,
			strokeWidth: STROKE_WIDTH,
			...(partial ? { strokeDasharray: partialDash } : undefined),
		})
	const hasDashed = dashed.length > 0
	const definition = defineChart({
		...marginOf(spec),
		gradients: [
			verticalGradient(fillId, color),
			...(hasDashed ? [verticalGradient(fadedFillId, color, AREA_FILL_PARTIAL, AREA_FILL_END)] : []),
		],
		marks: [
			band(solid, fillId),
			...(hasDashed ? [band(dashed, fadedFillId)] : []),
			edge(solid, false),
			...(hasDashed ? [edge(dashed, true)] : []),
			focusDot(plotRows, at, value, color, chrome),
			focusCrosshair(chrome),
		],
		scales: {
			x: xAxisOf(spec, model),
			y: timeseriesYAxis({ rows: plotRows, visibleKeys: ["apdexScore"], softMin: floor, softMax: 1 }).y,
		},
		focus: "group-x",
		focusRing: false,
		tooltip: spec.showTooltip ? cursorTooltip<TimeseriesRow>(focus.anchor) : false,
	})
	const format = (score: number) => score.toFixed(2)
	const series = [{ label: "Apdex", color, value: read("apdexScore"), format }]
	return {
		definition,
		focusKeyOf: (point) => point.datum.bucket,
		tooltipOf: bucketTooltip(model, series, focus),
	}
}

export const buildFixedMetric = (spec: FixedMetricSpec): BuiltChart<TimeseriesRow, ChartValue, number> => {
	switch (spec.chart) {
		case "Apdex":
			return apdexChart(spec)
		case "Throughput":
			return throughputChart(spec)
		case "ErrorRate":
			return errorRateChart(spec)
		case "Latency":
			return latencyChart(spec)
	}
}
