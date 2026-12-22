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

/**
 * One rate as a band and its top edge, the in-flight tail dashed. A bucket without requests has no
 * rate, so the band breaks there and a faint dashed line crosses it, as in the latency chart.
 */
const rateChart = (
	spec: FixedMetricSpec,
	model: FixedMetricModel,
	rate: Readonly<{
		key: string
		/** The marks' ids. */
		id: string
		label: string
		format: (value: number) => string
		/** Where the band stands. */
		floor: number
		y: ReturnType<typeof timeseriesYAxis>["y"]
	}>,
): BuiltChart<TimeseriesRow, ChartValue, number> => {
	const focus = tooltipFocusCapture()
	const { plotRows } = model
	const color = colorOf(spec, rate.key)
	const chrome = chromeOf(spec)
	const partialDash = roundCapDasharray(4, 4, STROKE_WIDTH)
	const fillId = gradientId(spec.gradientPrefix, "fill")
	const fadedFillId = gradientId(spec.gradientPrefix, "fill", "partial")
	const value = gapValueOf(rate.key)
	const { runs, lone, silences } = seriesRuns(plotRows, value, at)
	const partialFromMs = plotRows[findFirstPartialIndex(plotRows, model.trimOptions)]?.date.getTime() ?? null
	const parts = Arr.map(runs, (run) => splitRunAt(run, partialFromMs))
	const band = (slice: ReadonlyArray<TimeseriesRow>, partial: boolean, run: number) =>
		areaY(slice, {
			id: `${rate.id}-area${partial ? "-partial" : ""}:${run}`,
			x: at,
			y: value,
			y1: () => rate.floor,
			fill: gradientUrl(partial ? fadedFillId : fillId),
			fillOpacity: 1,
			curve,
			stroke: "none",
		})
	const edge = (slice: ReadonlyArray<TimeseriesRow>, partial: boolean, run: number) =>
		lineY(slice, {
			curve,
			id: `${rate.id}${partial ? "-partial" : ""}:${run}`,
			x: at,
			y: value,
			stroke: color,
			strokeWidth: STROKE_WIDTH,
			...(partial ? { strokeDasharray: partialDash } : undefined),
		})
	const drawn = (mark: typeof band | typeof edge) =>
		Arr.flatMap(parts, ({ solid, dashed }, run) => [
			mark(solid, false, run),
			...(dashed.length > 0 ? [mark(dashed, true, run)] : []),
		])
	const hasDashed = Arr.some(parts, ({ dashed }) => dashed.length > 0)
	const definition = defineChart({
		...marginOf(spec),
		gradients: [
			verticalGradient(fillId, color),
			...(hasDashed ? [verticalGradient(fadedFillId, color, AREA_FILL_PARTIAL, AREA_FILL_END)] : []),
		],
		marks: [
			...drawn(band),
			silenceBridges(`${rate.id}-silence`, silences, at, value, color),
			...drawn(edge),
			dot(lone, { x: at, y: value, r: Num.increment(STROKE_WIDTH), fill: color }),
			focusDot(plotRows, at, value, color, chrome),
			focusCrosshair(chrome),
		],
		scales: { x: xAxisOf(spec, model), y: rate.y },
		focus: "group-x",
		focusRing: false,
		tooltip: spec.showTooltip ? cursorTooltip<TimeseriesRow>(focus.anchor) : false,
	})
	const series = [{ label: rate.label, color, value: read(rate.key), format: rate.format }]
	return {
		definition,
		focusKeyOf: (point) => point.datum.bucket,
		tooltipOf: bucketTooltip(model, series, focus),
	}
}

const errorRateChart = (spec: FixedMetricSpec) => {
	const model = fixedMetricModel(spec.rows, spec.timeZone, spec.nowMs)
	return rateChart(spec, model, {
		key: "errorRate",
		id: "error-rate",
		label: "Error rate",
		format: formatErrorRate,
		floor: 0,
		y: timeseriesYAxis({
			rows: model.plotRows,
			visibleKeys: ["errorRate"],
			softMin: 0,
			softMax: errorRateCeiling(model.plotRows),
			unit: "percent",
		}).y,
	})
}

/** On an axis zoomed to the scores. */
const apdexChart = (spec: FixedMetricSpec) => {
	const model = fixedMetricModel(spec.rows, spec.timeZone, spec.nowMs)
	const floor = apdexAxisFloor(model.plotRows)
	return rateChart(spec, model, {
		key: "apdexScore",
		id: "apdex",
		label: "Apdex",
		format: (score) => score.toFixed(2),
		floor,
		y: timeseriesYAxis({ rows: model.plotRows, visibleKeys: ["apdexScore"], softMin: floor, softMax: 1 })
			.y,
	})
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
