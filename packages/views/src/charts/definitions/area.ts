import { formatBucketLabel, formatValueByUnit } from "@maple/ui/lib/format"
import { isolatedPointIndexes, pointsFit } from "../series/sparse-series"
import { findFirstPartialIndex, splitAtFirstPartial, trimEmptyTrailingBuckets } from "../plot/partial-buckets"
import { focusCrosshair, focusDot } from "../plot/plot-focus"
import { areaY, d3Curve, defineChart, dot, lineY, ruleY, type ChartValue } from "@tanstack/charts"
import { decorative } from "@tanstack/charts/mark/decorative"
import { curveMonotoneX } from "d3-shape"
import { Option, Array as Arr, Record as Rec } from "effect"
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
import { asFiniteNumber, type TimeseriesRow } from "../timeseries-rows"
import { timeseriesXAxis } from "../plot/timeseries-axis"
import type { BuiltChart } from "./built-chart"
import {
	AREA_FILL_END,
	AREA_FILL_PARTIAL,
	roundCapDasharray,
	SERIES_STROKE_WIDTH,
	verticalGradient,
} from "./fixed-metric-axes"
import { cursorTooltip, UNBOUNDED_FOCUS_DISTANCE } from "./plot-constants"
import { gradientId, gradientUrl } from "./gradient-id"

// The area and line chart definitions: bands or lines, stacked or not, linear or monotone.
// TODO(thresholds): threshold rules, log scale and fitted or soft y bounds are not ported.

type AreaSpec = Extract<ChartSpec, { readonly _tag: "QueryBuilderArea" }>

const STROKE_WIDTH = SERIES_STROKE_WIDTH
/** A band's top edge: thinner than a lone line, since a stack draws one per series. */
const STACKED_STROKE_WIDTH = 1.25
/** Light enough that the edges carry the shape and the grid reads through the stack. */
const STACKED_FILL_OPACITY = 0.3
const PARTIAL_STACKED_FILL_OPACITY = 0.12
const PARTIAL_FILL_GRADIENT = [AREA_FILL_PARTIAL, AREA_FILL_END] as const
const DIMMED_STROKE_OPACITY = 0.18
const DIMMED_FILL_MULTIPLIER = 0.22
const ZERO_BASELINE_OPACITY = 0.42

const formatShare = (value: number, total: number): string | undefined => {
	if (value <= 0 || total <= 0) return undefined
	const pct = (value / total) * 100
	return pct < 1 ? "<1%" : `${Math.round(pct)}%`
}

interface Series {
	readonly key: string
	readonly label: string
	readonly color: string
}

/** Per row object, where each visible band starts. */
const stackBases = (
	rows: ReadonlyArray<TimeseriesRow>,
	visible: ReadonlyArray<Series>,
): ReadonlyMap<TimeseriesRow, Readonly<Record<string, number>>> =>
	new Map(
		Arr.map(rows, (row) => {
			const perKey = Rec.fromEntries(
				Arr.map(visible, (entry, index) => [
					entry.key,
					Arr.reduce(
						visible.slice(0, index),
						0,
						(total, below) => total + asFiniteNumber(row[below.key]),
					),
				]),
			)
			return [row, perKey]
		}),
	)

export const buildQueryBuilderArea = (spec: AreaSpec): BuiltChart<TimeseriesRow, ChartValue, number> => {
	const isLine = spec.mark === "line"
	const isStacked = !isLine && spec.stacked === true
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
	const visible: ReadonlyArray<Series> = Arr.map(
		Arr.filter(definitions, (definition) => !spec.hidden.includes(definition.chartKey)),
		(definition) => ({
			key: definition.chartKey,
			label: spec.seriesLabels?.[definition.rawKey] ?? definition.rawKey,
			color: spec.colors[definition.chartKey] ?? spec.fallbackColor,
		}),
	)
	const visibleKeys = Arr.map(visible, (entry) => entry.key)
	const axisContext = axisContextOf(rows, spec.timeZone ?? undefined)
	const chrome = spec.chrome

	const first = findFirstPartialIndex(rows, { now: spec.nowMs })
	const plotRows = first === -1 ? rows : trimEmptyTrailingBuckets(rows, visibleKeys, first)
	const axis = spec.axis
	const yAxis = timeseriesYAxis({
		rows: plotRows,
		visibleKeys,
		unit,
		stacked: isStacked,
		...Option.match(Option.fromUndefinedOr(axis), {
			onNone: () => undefined,
			onSome: (axis) => ({
				logScale: axis.logScale,
				fitYAxisToData: axis.fitYAxisToData,
				...(axis.softMin === null ? undefined : { softMin: axis.softMin }),
				...(axis.softMax === null ? undefined : { softMax: axis.softMax }),
				...(axis.max === undefined ? undefined : { max: axis.max }),
				...(axis.zeroLabel === undefined ? undefined : { zeroLabel: axis.zeroLabel }),
				thresholds: axis.thresholds,
			}),
		}),
	})
	const yDomainFloor = yAxis.domain[0]
	const bases = isStacked ? stackBases(plotRows, visible) : null
	const baseOf = (row: TimeseriesRow, key: string) => Math.max(yDomainFloor, bases?.get(row)?.[key] ?? 0)
	const topOf = (row: TimeseriesRow, key: string) =>
		isLine
			? asFiniteNumber(row[key])
			: Math.max(yDomainFloor, (bases?.get(row)?.[key] ?? 0) + asFiniteNumber(row[key]))

	const dotIndexes: ReadonlyMap<string, ReadonlySet<number>> = spec.showPoints === false
		? new Map()
		: spec.showPoints === true || pointsFit(spec.containerWidth, plotRows.length)
			? new Map(Arr.map(visibleKeys, (key) => [key, new Set(Arr.map(plotRows, (_, index) => index))]))
			: isolatedPointIndexes(plotRows, visibleKeys)

	const { solid, dashed } = splitAtFirstPartial(plotRows, visibleKeys, { now: spec.nowMs })
	const curve = spec.curve === "monotone" ? d3Curve(curveMonotoneX) : undefined
	const partialDash = roundCapDasharray(4, 4, isStacked ? STACKED_STROKE_WIDTH : STROKE_WIDTH)
	const gradientIdFor = (key: string, partial: boolean) =>
		partial ? gradientId(spec.gradientPrefix, key, "partial") : gradientId(spec.gradientPrefix, key)
	const hasDashed = dashed.length > 0
	const focusedKey =
		spec.focusedKey != null && visibleKeys.includes(spec.focusedKey) ? spec.focusedKey : null
	const focusedEntry =
		focusedKey === null
			? undefined
			: Option.getOrUndefined(Arr.findFirst(visible, (entry) => entry.key === focusedKey))
	const isSeriesDimmed = (key: string): boolean => focusedKey !== null && key !== focusedKey
	const isSeriesFocused = (key: string): boolean => focusedKey !== null && key === focusedKey
	const fillOpacityFor = (key: string, partial: boolean) => {
		const base = isStacked ? (partial ? PARTIAL_STACKED_FILL_OPACITY : STACKED_FILL_OPACITY) : 1
		return isSeriesDimmed(key) ? base * DIMMED_FILL_MULTIPLIER : base
	}

	const band = (rowSlice: ReadonlyArray<TimeseriesRow>, entry: Series, partial: boolean) =>
		areaY(rowSlice, {
			id: partial ? `${entry.key}-partial-area` : `${entry.key}-area`,
			x: (row: TimeseriesRow) => row.date,
			y: (row: TimeseriesRow) => topOf(row, entry.key),
			y1: (row: TimeseriesRow) => baseOf(row, entry.key),
			fill: isStacked ? entry.color : gradientUrl(gradientIdFor(entry.key, partial)),
			fillOpacity: fillOpacityFor(entry.key, partial),
			stroke: "none",
			...Option.match(Option.fromUndefinedOr(curve), {
				onNone: () => undefined,
				onSome: (curve) => ({ curve }),
			}),
		})

	const edge = (rowSlice: ReadonlyArray<TimeseriesRow>, entry: Series, partial: boolean) => {
		const baseWidth = isStacked ? STACKED_STROKE_WIDTH : STROKE_WIDTH
		const dimmed = isSeriesDimmed(entry.key)
		return lineY(rowSlice, {
			id: partial ? `${entry.key}-partial` : entry.key,
			x: (row: TimeseriesRow) => row.date,
			y: (row: TimeseriesRow) => topOf(row, entry.key),
			stroke: entry.color,
			strokeWidth: isSeriesFocused(entry.key) ? baseWidth + 0.5 : baseWidth,
			...(dimmed ? { strokeOpacity: DIMMED_STROKE_OPACITY } : undefined),
			...Option.match(Option.fromUndefinedOr(curve), {
				onNone: () => undefined,
				onSome: (curve) => ({ curve }),
			}),
			...(partial ? { strokeDasharray: partialDash } : undefined),
		})
	}

	const gradients =
		isLine || isStacked
			? []
			: [
					...Arr.map(visible, (entry) =>
						verticalGradient(gradientIdFor(entry.key, false), entry.color),
					),
					...(hasDashed
						? Arr.map(visible, (entry) =>
								verticalGradient(
									gradientIdFor(entry.key, true),
									entry.color,
									...PARTIAL_FILL_GRADIENT,
								),
							)
						: []),
				]

	// A stack's edges paint top band first: a band at 0 leaves the edge of the one under it visible.
	const edgeOrder = isStacked ? Arr.reverse(visible) : visible
	const paths = isLine
		? [
				...Arr.map(visible, (entry) => edge(solid, entry, false)),
				...(hasDashed ? Arr.map(visible, (entry) => edge(dashed, entry, true)) : []),
			]
		: [
				...Arr.map(visible, (entry) => band(solid, entry, false)),
				...(hasDashed ? Arr.map(visible, (entry) => band(dashed, entry, true)) : []),
				...Arr.map(edgeOrder, (entry) => edge(solid, entry, false)),
				...(hasDashed ? Arr.map(edgeOrder, (entry) => edge(dashed, entry, true)) : []),
			]

	const baselineColor = chrome.foreground ?? chrome.border
	const zeroBaseline =
		axis?.logScale !== true && yAxis.domain[0] <= 0 && yAxis.domain[1] >= 0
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
	const partialBuckets = new Set(
		Arr.flatMap(plotRows, (row, index) => (first !== -1 && index >= first ? [row.bucket] : [])),
	)

	const definition = defineChart({
		gradients,
		marks: [
			...zeroBaseline,
			...thresholdMarks(axis?.thresholds ?? [], plotRows.at(-1)?.date),
			...paths,
			...Arr.flatMap(visible, (entry) => {
				if (isSeriesDimmed(entry.key)) return []
				const indexes = dotIndexes.get(entry.key)
				if (!indexes || indexes.size === 0) return []
				const points = Arr.filter(solid, (_, index) => indexes.has(index))
				return [
					dot(points, {
						x: (row: TimeseriesRow) => row.date,
						y: (row: TimeseriesRow) => topOf(row, entry.key),
						r: 2.5,
						fill: entry.color,
					}),
				]
			}),
			...Arr.flatMap(visible, (entry) =>
				isSeriesDimmed(entry.key)
					? []
					: [
							focusDot(
								plotRows,
								(row: TimeseriesRow) => row.date,
								(row: TimeseriesRow) => topOf(row, entry.key),
								entry.color,
								chrome,
							),
						],
			),
			focusCrosshair(chrome),
		],
		scales: { x: timeseriesXAxis(axisContext), y: yAxis.y },
		focus: "group-x",
		...(isLine ? undefined : { maxFocusDistance: UNBOUNDED_FOCUS_DISTANCE }),
		focusRing: false,
		tooltip: spec.showTooltip ? cursorTooltip<TimeseriesRow>("pointer") : false,
	})

	return {
		definition,
		focusKeyOf: (point) => point.datum.bucket,
		tooltipOf: (points) =>
			Option.map(Option.fromNullishOr(points[0]?.datum), (datum) => {
				const ordered = isStacked ? Arr.reverse(visible) : visible
				const total = Arr.reduce(visible, 0, (sum, entry) => sum + asFiniteNumber(datum[entry.key]))
				const showStackTotals = isStacked && visible.length > 1
				const isPartial = datum.partial === true || partialBuckets.has(datum.bucket)
				return ChartTooltip.Bucket({
					heading: formatBucketLabel(datum.bucket, axisContext, "tooltip"),
					...(isPartial ? { badge: spec.partialBadge ?? "so far" } : undefined),
					...Option.match(Option.fromUndefinedOr(focusedEntry), {
						onNone: () => undefined,
						onSome: (focusedEntry) => ({ highlighted: focusedEntry.label }),
					}),
					rows: Arr.map(ordered, (entry) => {
						const value = asFiniteNumber(datum[entry.key])
						const share = showStackTotals ? formatShare(value, total) : undefined
						return {
							label: entry.label,
							color: entry.color,
							dashed: false,
							value: formatValueByUnit(value, unit),
							...(value === 0 ? { quiet: true } : undefined),
							...Option.match(Option.fromUndefinedOr(share), {
								onNone: () => undefined,
								onSome: (share) => ({ secondary: share }),
							}),
						}
					}),
					...(showStackTotals ? { total: formatValueByUnit(total, unit) } : undefined),
				})
			}),
	}
}
