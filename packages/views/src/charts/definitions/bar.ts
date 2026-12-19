import { formatBucketLabel, formatValueByUnit } from "@maple/ui/lib/format"
import { findFirstPartialIndex, trimEmptyTrailingBuckets } from "../plot/partial-buckets"
import { bucketTimeScale, minBarLength } from "../plot/plot-scales"
import { timeseriesXAxis } from "../plot/timeseries-axis"
import { barY, type ChartValue, defineChart, group, ruleY } from "@tanstack/charts"
import { decorative } from "@tanstack/charts/mark/decorative"
import { Number as Num, DateTime, Option, Array as Arr } from "effect"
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
import {
	asFiniteNumber,
	formatShare,
	stackBases,
	stackTooltipOrder,
	stackTotals,
	type TimeseriesAxisContext,
	type TimeseriesRow,
} from "../timeseries-rows"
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
const DIMMED_SERIES_FILL_OPACITY = 0.18
const DIMMED_SERIES_PARTIAL_FILL_OPACITY = 0.12
const ZERO_BASELINE_OPACITY = 0.42
const COLUMN_WASH_OPACITY = 0.045

/** One bar: a bucket, a series, and the value where the two meet. */
interface BarCell {
	readonly row: TimeseriesRow
	readonly key: string
	readonly color: string
	/** A null cell keeps an empty bucket on the time grid without drawing a bar. */
	readonly value: number | null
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
	const times: number[] = Arr.filter(
		Arr.map(rows, (row) => row.date.getTime()),
		(time) => Number.isFinite(time),
	)
	if (rows.length < 2 || times.length === 0) return null
	const min = Num.ReducerMin.combineAll(times)
	const max = Num.ReducerMax.combineAll(times)
	const gaps = Arr.flatMap(Arr.zip(times, times.slice(1)), ([previous, time]: readonly [number, number]) =>
		time > previous ? [Num.subtract(time, previous)] : [],
	)
	const smallestGap = gaps.length === 0 ? Number.POSITIVE_INFINITY : Num.ReducerMin.combineAll(gaps)
	if (min === max) return null
	const interval =
		bucketSeconds != null && bucketSeconds > 0
			? Num.multiply(bucketSeconds, 1000)
			: Number.isFinite(smallestGap)
				? smallestGap
				: 0
	if (interval <= 0) return null
	return [
		DateTime.toDateUtc(DateTime.makeUnsafe(Num.subtract(min, Num.divideUnsafe(interval, 2)))),
		DateTime.toDateUtc(DateTime.makeUnsafe(Num.sum(max, Num.divideUnsafe(interval, 2)))),
	]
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
	Arr.flatMap(rows, (row, index): ReadonlyArray<BarCell> => {
		const partial = first !== -1 && index >= first
		const present = Arr.filter(visible, (entry) => row[entry.key] != null)
		// TanStack infers width from the x coordinates before discarding null y values.
		// Keep one coordinate per empty bucket without introducing a new series group.
		const anchor = visible[0]
		if (present.length === 0 && anchor !== undefined)
			return [{ row, key: anchor.key, color: anchor.color, value: null, base: 0, partial, top: false }]
		const topIndex = Option.getOrElse(
			Arr.findLastIndex(present, (entry) => asFiniteNumber(row[entry.key]) > 0),
			() => -1,
		)
		const bases = stacked ? stackBases(row, present) : undefined
		return Arr.map(present, (entry, entryIndex) => ({
			row,
			key: entry.key,
			color: entry.color,
			value: asFiniteNumber(row[entry.key]),
			base: bases?.[entry.key] ?? 0,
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
	const floored = (value: number) => Num.ReducerMax.combine(floor, value)
	const lift = minBarLength(yAxis.domain)
	const liftBar = (value: number) => (spec.stacked ? value : (lift(value) ?? value))
	const focusedKey =
		spec.focusedKey != null && visibleKeys.includes(spec.focusedKey) ? spec.focusedKey : null
	const focusedEntry =
		focusedKey === null
			? undefined
			: Option.getOrUndefined(Arr.findFirst(visible, (entry) => entry.key === focusedKey))
	const baselineColor = spec.chrome?.foreground ?? spec.chrome?.border
	const zeroBaseline =
		axis?.logScale !== true && yAxis.domain[0] <= 0 && yAxis.domain[1] >= 0 && baselineColor !== undefined
			? [
					decorative(
						ruleY([0], {
							id: "zero-baseline",
							y: () => 0,
							stroke: baselineColor,
							strokeOpacity: ZERO_BASELINE_OPACITY,
							strokeWidth: 1,
						}),
					),
				]
			: []
	const hoverWash =
		spec.showTooltip && spec.chrome?.foreground !== undefined && plotRows.length > 0
			? [
					decorative(
						barY(plotRows, {
							id: "hover-wash",
							x: (row: TimeseriesRow) => row.date,
							y1: () => floor,
							y2: () => yAxis.domain[1],
							fill: spec.chrome.foreground,
							fillOpacity: 0,
							maxThickness: Num.sum(MAX_BAR_THICKNESS, 10),
							radius: BAR_RADIUS,
							states: [
								{
									when: (context: { matches: (match: "x") => boolean }) =>
										context.matches("x"),
									style: { fillOpacity: COLUMN_WASH_OPACITY },
								},
							],
						}),
					),
				]
			: []

	// All lanes see every cell (non-matching cells return null), so every lane infers one bandwidth.
	const lane = (partialLane: boolean, dimmedSeries: boolean) => {
		const baseOpacity = dimmedSeries
			? partialLane
				? DIMMED_SERIES_PARTIAL_FILL_OPACITY
				: DIMMED_SERIES_FILL_OPACITY
			: partialLane
				? PARTIAL_FILL_OPACITY
				: undefined
		const unfocusedOpacity = dimmedSeries
			? DIMMED_SERIES_PARTIAL_FILL_OPACITY
			: partialLane
				? DIMMED_PARTIAL_FILL_OPACITY
				: DIMMED_FILL_OPACITY
		const matchesLane = (cell: BarCell): boolean => {
			if (cell.partial !== partialLane) return false
			if (focusedKey === null) return !dimmedSeries
			return dimmedSeries ? cell.key !== focusedKey : cell.key === focusedKey
		}
		return barY(cells, {
			id: `${partialLane ? "bars-partial" : "bars"}${dimmedSeries ? "-dimmed" : ""}`,
			x: (cell: BarCell) => cell.row.date,
			y: (cell: BarCell) => (matchesLane(cell) ? cell.value : null),
			y1: (cell: BarCell) => floored(cell.base),
			y2: (cell: BarCell) =>
				cell.value !== null && matchesLane(cell)
					? floored(Num.sum(cell.base, liftBar(cell.value)))
					: null,
			z: (cell: BarCell) => cell.key,
			fill: (cell: BarCell) => cell.color,
			...Option.match(Option.fromUndefinedOr(baseOpacity), {
				onNone: () => undefined,
				onSome: (baseOpacity) => ({ fillOpacity: baseOpacity }),
			}),
			maxThickness: MAX_BAR_THICKNESS,
			// Only the column's top is rounded: a bar stands on the baseline, a segment on the one under it.
			radius: spec.stacked ? (cell: BarCell) => (cell.top ? STACK_TOP_RADIUS : 0) : STANDALONE_RADIUS,
			...(spec.stacked ? undefined : { layout: group() }),
			states: [
				{
					when: (context: { matches: (match: "x") => boolean }) => !context.matches("x"),
					style: { fillOpacity: unfocusedOpacity },
				},
			],
		})
	}
	const barMarks =
		focusedKey === null
			? [lane(false, false), lane(true, false)]
			: [lane(false, true), lane(true, true), lane(false, false), lane(true, false)]
	const partialBuckets = new Set(
		Arr.flatMap(plotRows, (row, index) => (first !== -1 && index >= first ? [row.bucket] : [])),
	)

	const definition = defineChart({
		marks: [
			...hoverWash,
			...zeroBaseline,
			...barMarks,
			...thresholdMarks(
				axis?.thresholds ?? [],
				bucketBandDomain(plotRows, axisContext.bucketSeconds)?.[1] ?? plotRows.at(-1)?.date,
			),
		],
		scales: { x: timeseriesBandXAxis(axisContext, plotRows), y: yAxis.y },
		...Option.match(Option.fromUndefinedOr(spec.marginTop), {
			onNone: () => undefined,
			onSome: (marginTop) => ({ margin: { top: marginTop } }),
		}),
		focus: "group-x",
		maxFocusDistance: UNBOUNDED_FOCUS_DISTANCE,
		focusRing: false,
		tooltip: spec.showTooltip ? cursorTooltip<BarCell>("pointer") : false,
	})

	return {
		definition,
		focusKeyOf: (point) => point.datum.row.bucket,
		tooltipOf: (points) =>
			Option.map(Option.fromNullishOr(points[0]?.datum.row), (row) => {
				const present = Arr.filter(visible, (entry) => row[entry.key] != null)
				const ordered = spec.stacked ? stackTooltipOrder(row, present) : present
				const { total, positiveTotal } = stackTotals(row, visibleKeys)
				const showStackTotals = spec.stacked && visible.length > 1
				const isPartial = row.partial === true || partialBuckets.has(row.bucket)
				const refAvg = spec.referenceAvg
				const summary =
					refAvg != null && refAvg > 0 && total > 0
						? (() => {
								const deltaPct = Num.multiply(
									Num.divideUnsafe(Num.subtract(total, refAvg), refAvg),
									100,
								)
								const rounded = Num.round(deltaPct, 0)
								return [
									{
										label: "vs daily avg",
										value: rounded === 0 ? "0%" : `${rounded > 0 ? "+" : ""}${rounded}%`,
									},
								]
							})()
						: undefined
				return ChartTooltip.Bucket({
					heading: formatBucketLabel(row.bucket, axisContext, "tooltip"),
					...(isPartial ? { badge: spec.partialBadge ?? "so far" } : undefined),
					...Option.match(Option.fromUndefinedOr(focusedEntry), {
						onNone: () => undefined,
						onSome: (focusedEntry) => ({ highlighted: focusedEntry.label }),
					}),
					rows: Arr.map(ordered, (entry) => {
						const value = asFiniteNumber(row[entry.key])
						const share = showStackTotals ? formatShare(value, positiveTotal) : Option.none()
						return {
							label: entry.label,
							color: entry.color,
							dashed: false,
							value: formatValueByUnit(value, unit),
							...(value === 0 ? { quiet: true } : undefined),
							...Option.match(share, {
								onNone: () => undefined,
								onSome: (share) => ({ secondary: share }),
							}),
						}
					}),
					...(showStackTotals ? { total: formatValueByUnit(total, unit) } : undefined),
					...Option.match(Option.fromUndefinedOr(summary), {
						onNone: () => undefined,
						onSome: (summary) => ({ summary }),
					}),
				})
			}),
	}
}
