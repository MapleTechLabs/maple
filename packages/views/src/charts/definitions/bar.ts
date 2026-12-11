import { formatBucketLabel, formatValueByUnit } from "@maple/ui/lib/format"
import { findFirstPartialIndex, trimEmptyTrailingBuckets } from "../plot/partial-buckets"
import { bucketTimeScale, minBarLength } from "../plot/plot-scales"
import { timeseriesXAxis } from "../plot/timeseries-axis"
import { barY, type ChartValue, defineChart, group } from "@tanstack/charts"
import { Option, Array as Arr } from "effect"
import { thresholdMarks } from "./threshold-marks"
import { ChartTooltip, type ChartSpec } from "../chart-spec"
import {
	axisContextOf,
	bucketSecondsOf,
	normaliseRows,
	scaleRates,
	seriesDefinitionsOf,
	timeseriesYAxis,
} from "../timeseries"
import { asFiniteNumber, type TimeseriesAxisContext, type TimeseriesRow } from "../timeseries-rows"
import type { BuiltChart } from "./built-chart"
import { cursorTooltip, UNBOUNDED_FOCUS_DISTANCE } from "./plot-constants"

// The query-builder bar chart's definition: bars centred on their bucket on a time scale padded by
// half a bucket, closed and in-flight lanes, the hovered column kept bright. TODO(bar-thresholds):
// thresholds, log scale, soft bounds and the "Other" bucketing past `MAX_BAR_SERIES` are not ported.

type BarSpec = Extract<ChartSpec, { readonly _tag: "QueryBuilderBar" }>

/** Matches the Recharts `maxBarSize={48}`. */
const MAX_BAR_THICKNESS = 48
const BAR_RADIUS = 4
const STACK_TOP_RADIUS = [BAR_RADIUS, BAR_RADIUS, 0, 0] as const
const STANDALONE_RADIUS = [BAR_RADIUS, BAR_RADIUS, 1, 1] as const
const PARTIAL_FILL_OPACITY = 0.55
const DIMMED_FILL_OPACITY = 0.38
const DIMMED_PARTIAL_FILL_OPACITY = 0.25

/** One bar: a bucket, a series, and the value where the two meet. */
interface BarCell {
	readonly row: TimeseriesRow
	readonly key: string
	readonly color: string
	readonly value: number
	/** The running total beneath it in a stack; 0 otherwise. */
	readonly base: number
	readonly partial: boolean
	/** The last non-empty cell of its bucket's stack: the one whose top is the column's. */
	readonly top: boolean
}

// `bucketBandDomain` and `timeseriesBandXAxis`.
const bucketBandDomain = (
	rows: ReadonlyArray<TimeseriesRow>,
	bucketSeconds: number | undefined,
): [Date, Date] | null => {
	const times = Arr.filter(
		Arr.map(rows, (row) => row.date.getTime()),
		(time) => Number.isFinite(time),
	)
	if (rows.length < 2 || times.length === 0) return null
	const min = Math.min(...times)
	const max = Math.max(...times)
	const gaps = Arr.flatMap(Arr.zip(times, times.slice(1)), ([previous, time]) =>
		time > previous ? [time - previous] : [],
	)
	const smallestGap = gaps.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...gaps)
	if (min === max) return null
	const interval =
		bucketSeconds != null && bucketSeconds > 0
			? bucketSeconds * 1000
			: Number.isFinite(smallestGap)
				? smallestGap
				: 0
	if (interval <= 0) return null
	return [new Date(min - interval / 2), new Date(max + interval / 2)]
}

const timeseriesBandXAxis = (axisContext: TimeseriesAxisContext, rows: ReadonlyArray<TimeseriesRow>) => {
	const domain = bucketBandDomain(rows, axisContext.bucketSeconds)
	if (domain === null) return timeseriesXAxis(axisContext)
	return { ...timeseriesXAxis(axisContext), scale: bucketTimeScale(domain, axisContext.timeZone) }
}

interface Series {
	readonly key: string
	readonly label: string
	readonly color: string
}

/** The cells of every visible series per bucket, in `visible` order (the stack is bottom-up). */
export const cellsOf = (
	rows: ReadonlyArray<TimeseriesRow>,
	visible: ReadonlyArray<Series>,
	first: number,
	stacked: boolean,
): ReadonlyArray<BarCell> =>
	Arr.flatMap(rows, (row, index) => {
		const partial = first !== -1 && index >= first
		const topIndex = Option.getOrElse(
			Arr.findLastIndex(visible, (entry) => asFiniteNumber(row[entry.key]) > 0),
			() => -1,
		)
		return Arr.map(visible, (entry, entryIndex) => ({
			row,
			key: entry.key,
			color: entry.color,
			value: asFiniteNumber(row[entry.key]),
			base: stacked
				? Arr.reduce(
						visible.slice(0, entryIndex),
						0,
						(sum, below) => sum + asFiniteNumber(row[below.key]),
					)
				: 0,
			partial,
			top: topIndex === entryIndex,
		}))
	})

/** The series the plot draws: every definition the legend has not hidden, with its own colour. */
export const visibleSeries = (
	definitions: ReadonlyArray<Readonly<{ chartKey: string; rawKey: string }>>,
	colors: Readonly<Record<string, string>>,
	fallbackColor: string,
	hidden: ReadonlyArray<string> = [],
): ReadonlyArray<Series> =>
	Arr.map(
		Arr.filter(definitions, (definition) => !hidden.includes(definition.chartKey)),
		(definition) => ({
			key: definition.chartKey,
			label: definition.rawKey,
			color: colors[definition.chartKey] ?? fallbackColor,
		}),
	)

export const buildQueryBuilderBar = (spec: BarSpec): BuiltChart<BarCell, ChartValue, number> => {
	const { definitions } = seriesDefinitionsOf(spec.data)
	const unit = spec.unit ?? undefined
	const keys = Arr.map(definitions, (definition) => definition.chartKey)
	const normalised = normaliseRows(spec.data, definitions)
	const rows = scaleRates(
		normalised,
		keys,
		unit,
		bucketSecondsOf(normalised),
		spec.rateBasis ?? "per_bucket",
	)
	const visible = visibleSeries(definitions, spec.colors, spec.fallbackColor, spec.hidden)
	const visibleKeys = Arr.map(visible, (entry) => entry.key)
	const axisContext = axisContextOf(rows, spec.timeZone ?? undefined)
	const first = findFirstPartialIndex(rows, { now: spec.nowMs })
	// A trailing in-flight bucket with nothing in it is dropped: it is not a reading of zero.
	const plotRows = first === -1 ? rows : trimEmptyTrailingBuckets(rows, visibleKeys, first)
	const cells = cellsOf(plotRows, visible, first, spec.stacked)
	const axis = spec.axis
	// `fitYAxisToData` is deliberately not forwarded: a bar's value is its area from the baseline.
	const yAxis = timeseriesYAxis({
		rows: plotRows,
		visibleKeys,
		unit,
		stacked: spec.stacked,
		...Option.match(Option.fromUndefinedOr(axis), {
			onNone: () => undefined,
			onSome: (axis) => ({
				logScale: axis.logScale,
				...(axis.softMin === null ? undefined : { softMin: axis.softMin }),
				...(axis.softMax === null ? undefined : { softMax: axis.softMax }),
				...Option.match(Option.fromUndefinedOr(axis.max), {
					onNone: () => undefined,
					onSome: (max) => ({ max }),
				}),
				...Option.match(Option.fromUndefinedOr(axis.zeroLabel), {
					onNone: () => undefined,
					onSome: (zeroLabel) => ({ zeroLabel }),
				}),
				thresholds: axis.thresholds,
			}),
		}),
	})
	const floor = yAxis.domain[0]
	const floored = (value: number) => Math.max(floor, value)
	const lift = minBarLength(yAxis.domain)
	const liftBar = (value: number) => (spec.stacked ? value : (lift(value) ?? value))

	// Both lanes see every cell (the other lane's come back null), so both infer one bandwidth.
	const lane = (partialLane: boolean) =>
		barY(cells, {
			id: partialLane ? "bars-partial" : "bars",
			x: (cell: BarCell) => cell.row.date,
			y: (cell: BarCell) => (cell.partial === partialLane ? cell.value : null),
			y1: (cell: BarCell) => floored(cell.base),
			y2: (cell: BarCell) =>
				cell.partial === partialLane ? floored(cell.base + liftBar(cell.value)) : null,
			z: (cell: BarCell) => cell.key,
			fill: (cell: BarCell) => cell.color,
			...(partialLane ? { fillOpacity: PARTIAL_FILL_OPACITY } : undefined),
			maxThickness: MAX_BAR_THICKNESS,
			// Only the column's top is rounded: a bar stands on the baseline, a segment on the one under it.
			radius: spec.stacked ? (cell: BarCell) => (cell.top ? STACK_TOP_RADIUS : 0) : STANDALONE_RADIUS,
			...(spec.stacked ? undefined : { layout: group() }),
			states: [
				{
					when: (context: { matches: (match: "x") => boolean }) => !context.matches("x"),
					style: { fillOpacity: partialLane ? DIMMED_PARTIAL_FILL_OPACITY : DIMMED_FILL_OPACITY },
				},
			],
		})

	const definition = defineChart({
		marks: [
			...thresholdMarks(
				axis?.thresholds ?? [],
				bucketBandDomain(plotRows, axisContext.bucketSeconds)?.[1] ?? plotRows.at(-1)?.date,
			),
			lane(false),
			lane(true),
		],
		scales: { x: timeseriesBandXAxis(axisContext, plotRows), y: yAxis.y },
		focus: "group-x",
		maxFocusDistance: UNBOUNDED_FOCUS_DISTANCE,
		focusRing: false,
		tooltip: spec.showTooltip ? cursorTooltip<BarCell>("pointer") : false,
	})

	return {
		definition,
		focusKeyOf: (point) => point.datum.row.bucket,
		tooltipOf: (points) =>
			Option.map(Option.fromNullishOr(points[0]?.datum.row), (row) =>
				ChartTooltip.Bucket({
					heading: formatBucketLabel(row.bucket, axisContext, "tooltip"),
					rows: Arr.map(visible, (entry) => ({
						label: entry.label,
						color: entry.color,
						dashed: false,
						value: formatValueByUnit(asFiniteNumber(row[entry.key]), unit),
					})),
				}),
			),
	}
}
