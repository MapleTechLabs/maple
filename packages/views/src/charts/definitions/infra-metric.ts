import {
	ANY_SERIES,
	type ChartUnit,
	formatSeriesValue,
	formatValueWithUnit,
	type TransformedPoint,
	UNNAMED_SERIES_KEY,
} from "../../lib/infra-chart-units"
import {
	areaY,
	d3Curve,
	defineChart,
	dot,
	lineY,
	ruleY,
	text,
	type ChartPoint,
	type ChartValue,
} from "@tanstack/charts"
import { decorative } from "@tanstack/charts/mark/decorative"
import { scaleLinear } from "@tanstack/charts-scales/linear"
import { bucketDate, makeBucketAxis } from "../plot/bucket-axis"
import { focusCrosshair, focusDot } from "../plot/plot-focus"
import { Y_GRID } from "../plot/plot-grid"
import { type SeriesRuns, seriesRuns, silenceBridges } from "../plot/series-gaps"
import { linearYDomain, niceLinearDomain } from "../plot/plot-scales"
import { axisTickFormatter, axisTickValues, formatBytesPerSecond } from "@maple/ui/lib/format"
import { curveMonotoneX } from "d3-shape"
import { Number as Num, DateTime, Array as Arr, Option, Order, String as Str } from "effect"
import { hiddenNamesIn } from "../chart"
import { ChartTooltip, type ChartSpec } from "../chart-spec"
import { transformRows } from "../infra-metric-series"
import type { BuiltChart } from "./built-chart"
import { AREA_FILL_END, AREA_FILL_START, SERIES_STROKE_WIDTH, verticalGradient } from "./fixed-metric-axes"
import { chartEventMarkerMarks, placeMarkersInWindow } from "./event-markers"
import { cursorTooltip, tooltipFocusCapture, UNBOUNDED_FOCUS_DISTANCE } from "./plot-constants"
import { gradientId, gradientUrl } from "./gradient-id"

// The infra metric chart's definition. Colours arrive resolved in the spec.
// Every mark shares `InfraPoint` datums so `whenFocused` lights up focus dots across stacked
// bands and unstacked lines alike, and `UNBOUNDED_FOCUS_DISTANCE` removes hover dead zones.

type InfraMetricSpec = Extract<ChartSpec, { readonly _tag: "InfraMetric" }>
type InfraPoint = TransformedPoint

interface BandPosition {
	readonly bottom: number | null
	readonly top: number | null
}

const STROKE_WIDTH = SERIES_STROKE_WIDTH
const STACKED_STROKE_WIDTH = 1.25
/** Even translucent fill across stacked bands so the bottom band stays just as readable as the top. */
const STACKED_FILL_OPACITY = 0.26
const DIMMED_STROKE_OPACITY = 0.18
const DIMMED_FILL_MULTIPLIER = 0.22
const ZERO_BASELINE_OPACITY = 0.35
const THRESHOLD_FRACTION = 0.8
const UNITS: ReadonlyArray<ChartUnit> = [
	"percent",
	"cores",
	"seconds",
	"load",
	"bytes_per_second",
	"bytes",
	"milliseconds",
	"rate",
	"count",
]
export const asChartUnit = (unit: string): ChartUnit =>
	Option.getOrElse(
		Arr.findFirst(UNITS, (known) => known === unit),
		(): ChartUnit => "count",
	)

const byBucket: Order.Order<InfraPoint> = (a, b) => Str.localeCompare(b.bucket)(a.bucket)

/** The pivoted rows, with silent buckets of a shared domain added when the chart shows gaps. */
export const infraPoints = (spec: Pick<InfraMetricSpec, "rows" | "gaps" | "xDomain">) => {
	const transformed = transformRows(spec.rows)
	if (!spec.gaps || spec.xDomain === null) return transformed
	const reported = new Set(Arr.map(transformed.data, (point) => point.bucket))
	const silent = Arr.map(
		Arr.filter(spec.xDomain, (bucket) => !reported.has(bucket)),
		(bucket): InfraPoint => ({ bucket, time: "", date: bucketDate(bucket) }),
	)
	return {
		series: transformed.series,
		data: Arr.sort([...transformed.data, ...silent], byBucket),
	}
}

export const labelFor = (seriesLabel: string | null) => (name: string) =>
	name === UNNAMED_SERIES_KEY ? (seriesLabel ?? name) : name

/** Latency and percent axes share one unit and precision across ticks; the rest format per value. */
const tickFormatter = (unit: InfraMetricSpec["unit"], domain: readonly [number, number], tickCount: number) =>
	unit === "milliseconds"
		? axisTickFormatter("duration_ms", domain, tickCount, { max: tickCount })
		: unit === "percent"
			? axisTickFormatter("percent", domain, tickCount, { max: tickCount })
			: valueTickFormatter(unit)

/** Explicit ticks where the precision comes from the step, so a 1s step reads "1s", not "1.0s". */
const tickValues = (unit: InfraMetricSpec["unit"], domain: readonly [number, number], tickCount: number) =>
	unit === "milliseconds" || unit === "percent"
		? { values: axisTickValues(domain, tickCount, { max: tickCount }) }
		: undefined

/** Cores and load axes read "0.5, 1, 2"; bytes/s keeps `/s`; the zero tick reads "0" on every unit. */
const valueTickFormatter =
	(unit: InfraMetricSpec["unit"]) =>
	(value: number): string =>
		value === 0
			? "0"
			: unit === "cores" || unit === "load"
				? value.toLocaleString(
						undefined,
						Math.abs(value) < 0.1
							? { maximumSignificantDigits: 2 }
							: { maximumFractionDigits: 2 },
					)
				: unit === "bytes_per_second"
					? formatBytesPerSecond(value)
					: formatValueWithUnit(value, unit)

export const buildInfraMetric = (spec: InfraMetricSpec): BuiltChart<InfraPoint, ChartValue, number> => {
	const { data, series: allSeries } = infraPoints(spec)
	const hidden = hiddenNamesIn(spec.hidden ?? [], allSeries)
	const series = Arr.filter(allSeries, (name) => !hidden.includes(name))
	const focusedKey = spec.focusedKey != null && series.includes(spec.focusedKey) ? spec.focusedKey : null
	const isDimmed = (name: string): boolean => focusedKey !== null && name !== focusedKey
	const isFocused = (name: string): boolean => focusedKey !== null && name === focusedKey

	const axis = makeBucketAxis(spec.xDomain ?? Arr.map(data, (point) => point.bucket), spec.timeZone)
	const thresholds = spec.showThreshold && spec.unit === "percent" ? [{ value: THRESHOLD_FRACTION }] : []
	const niceDomain = niceLinearDomain(
		linearYDomain({ rows: data, keys: series, stacked: spec.stacked, thresholds }),
	)
	// A percent axis past 50% runs to 100%, so it draws clean steps around the 80% warning line.
	// Stacked shares never pass 100%: a bucket whose parts sum higher is scaled down to fit.
	const isShare = spec.stacked && spec.unit === "percent"
	const yDomain: readonly [number, number] =
		isShare && niceDomain[1] > 1
			? [niceDomain[0], 1]
			: spec.unit === "percent" && niceDomain[1] > 0.5 && niceDomain[1] < 1
				? [niceDomain[0], 1]
				: niceDomain
	const yTickCount = spec.compact === true ? 3 : 4
	const chrome = spec.chrome
	const colorOf = (name: string) => spec.colors[name] ?? chrome.border
	const at = (point: InfraPoint) => point.date
	const valueOf = (name: string) => (point: InfraPoint) => {
		const value = point[name]
		return typeof value === "number" && Number.isFinite(value) ? value : null
	}
	const gradientFor = (name: string) => gradientId(spec.gradientPrefix, name)
	const curve = d3Curve(curveMonotoneX)
	const shareScale = (point: InfraPoint) => {
		const sum = Arr.reduce(series, 0, (total, name) => Num.sum(total, valueOf(name)(point) ?? 0))
		return isShare && sum > 1 ? Num.divideUnsafe(1, sum) : 1
	}

	// Precompute stacked band coordinates per `InfraPoint` so every mark (`areaY`, `lineY`,
	// `focusDot`) uses the exact same `InfraPoint` datum object and `whenFocused` matches every dot.
	const stackBounds = spec.stacked
		? new Map(
				Arr.map(data, (point) => {
					const scale = shareScale(point)
					const bands: Record<string, BandPosition> = {}
					let running = 0
					for (const name of series) {
						const raw = valueOf(name)(point)
						if (raw === null) {
							bands[name] = { bottom: null, top: null }
						} else {
							const top = Num.sum(running, Num.multiply(raw, scale))
							bands[name] = { bottom: running, top }
							running = top
						}
					}
					return [point, bands] as const
				}),
			)
		: null

	const bandBottomOf = (name: string) => (point: InfraPoint) =>
		stackBounds?.get(point)?.[name]?.bottom ?? null
	const bandTopOf = (name: string) => (point: InfraPoint) => stackBounds?.get(point)?.[name]?.top ?? null
	const dotYOf = (name: string) => (point: InfraPoint) =>
		stackBounds !== null ? bandTopOf(name)(point) : valueOf(name)(point)

	// Lines bridge a short silence and dash a long one. A gaps chart exists to show every silence,
	// so its lines break at each silent bucket instead.
	const bridged = !spec.stacked && !spec.gaps
	const runsOf = new Map(
		bridged
			? Arr.map(series, (name): readonly [string, SeriesRuns<InfraPoint>] => [
					name,
					seriesRuns(data, valueOf(name), at),
				])
			: [],
	)
	// A single unstacked series gets a soft vertical area wash matching `FixedMetricChart`.
	const singleAreaWash = !spec.stacked && !spec.gaps && series.length === 1
	const singleSeriesName = singleAreaWash ? series[0] : undefined
	const yFloor = yDomain[0]

	const bands = spec.stacked
		? [
				// Flat translucent fills (no vertical gradient fading out the bottom band) without
				// stroke outlines, matching `QueryBuilderArea`.
				...Arr.map(series, (name) =>
					areaY(data, {
						id: `band-${name}`,
						x: at,
						y: bandTopOf(name),
						y1: bandBottomOf(name),
						fill: colorOf(name),
						fillOpacity: isDimmed(name)
							? Num.multiply(STACKED_FILL_OPACITY, DIMMED_FILL_MULTIPLIER)
							: STACKED_FILL_OPACITY,
						stroke: "none",
						curve,
					}),
				),
				// Each band's top edge, top band first: a zero band leaves the edge under it visible.
				...Arr.map(Arr.reverse(series), (name) =>
					lineY(data, {
						id: `edge-${name}`,
						x: at,
						y: bandTopOf(name),
						stroke: colorOf(name),
						strokeWidth: isFocused(name)
							? Num.sum(STACKED_STROKE_WIDTH, 0.5)
							: STACKED_STROKE_WIDTH,
						...(isDimmed(name) ? { strokeOpacity: DIMMED_STROKE_OPACITY } : undefined),
						curve,
					}),
				),
			]
		: spec.gaps
			? Arr.map(series, (name) =>
					lineY(data, {
						id: name,
						x: at,
						y: valueOf(name),
						stroke: colorOf(name),
						strokeWidth: isFocused(name) ? Num.sum(STROKE_WIDTH, 0.5) : STROKE_WIDTH,
						...(isDimmed(name) ? { strokeOpacity: DIMMED_STROKE_OPACITY } : undefined),
						curve,
					}),
				)
			: [
					...(singleSeriesName !== undefined
						? Arr.flatMap(runsOf.get(singleSeriesName)?.runs ?? [], (run, index) =>
								run.length < 2
									? []
									: [
											areaY(run, {
												id: `${singleSeriesName}-wash:${index}`,
												x: at,
												y: valueOf(singleSeriesName),
												y1: () => yFloor,
												fill: gradientUrl(gradientFor(singleSeriesName)),
												fillOpacity: 1,
												stroke: "none",
												curve,
											}),
										],
							)
						: []),
					...Arr.flatMap(series, (name) =>
						Arr.map(runsOf.get(name)?.runs ?? [], (run, index) =>
							lineY(run, {
								id: `${name}:${index}`,
								x: at,
								y: valueOf(name),
								stroke: colorOf(name),
								strokeWidth: isFocused(name) ? Num.sum(STROKE_WIDTH, 0.5) : STROKE_WIDTH,
								...(isDimmed(name) ? { strokeOpacity: DIMMED_STROKE_OPACITY } : undefined),
								curve,
							}),
						),
					),
				]

	const silent = (value: (point: InfraPoint) => number | null) => (point: InfraPoint | undefined) =>
		point === undefined || value(point) === null
	const lone = bridged
		? Arr.map(series, (name) =>
				dot(runsOf.get(name)?.lone ?? [], {
					x: at,
					y: valueOf(name),
					r: Num.increment(STROKE_WIDTH),
					fill: colorOf(name),
					...(isDimmed(name) ? { fillOpacity: DIMMED_STROKE_OPACITY } : undefined),
				}),
			)
		: spec.gaps
			? Arr.map(series, (name) => {
					const value = valueOf(name)
					const isolated = Arr.filter(
						data,
						(point, index) =>
							value(point) !== null &&
							silent(value)(data[Num.decrement(index)]) &&
							silent(value)(data[Num.increment(index)]),
					)
					return dot(isolated, {
						x: at,
						y: value,
						r: Num.increment(STROKE_WIDTH),
						fill: colorOf(name),
						...(isDimmed(name) ? { fillOpacity: DIMMED_STROKE_OPACITY } : undefined),
					})
				})
			: []

	const baselineColor = chrome.foreground ?? chrome.border
	const zeroBaseline =
		yDomain[0] <= 0 && yDomain[1] >= 0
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

	const thresholdColor = spec.thresholdColor
	const labelX = axis.domainMs ? DateTime.toDateUtc(DateTime.makeUnsafe(axis.domainMs[1])) : undefined
	const thresholdMarks =
		thresholds.length === 0
			? []
			: [
					decorative(
						ruleY(thresholds, {
							y: (threshold: { value: number }) => threshold.value,
							stroke: thresholdColor,
							strokeOpacity: 0.8,
							strokeWidth: 1,
							strokeDasharray: "4 4",
						}),
					),
					...(labelX === undefined
						? []
						: [
								decorative(
									text(thresholds, {
										x: () => labelX,
										y: (threshold: { value: number }) => threshold.value,
										text: () => "80%",
										fill: thresholdColor,
										anchor: "end",
										dx: -4,
										dy: -6,
										fontSize: 10,
									}),
								),
							]),
				]

	const placed = placeMarkersInWindow(spec.markers, spec.xDomain ?? Arr.map(data, (point) => point.bucket))
	const focus = tooltipFocusCapture()
	const focusDots = Arr.flatMap(series, (name) =>
		isDimmed(name) ? [] : [focusDot(data, at, dotYOf(name), colorOf(name), chrome)],
	)
	const definition = defineChart({
		gradients:
			singleSeriesName !== undefined
				? [
						verticalGradient(
							gradientFor(singleSeriesName),
							colorOf(singleSeriesName),
							AREA_FILL_START,
							AREA_FILL_END,
						),
					]
				: [],
		marks: [
			...zeroBaseline,
			...chartEventMarkerMarks(placed, yDomain, spec.markerColors),
			...thresholdMarks,
			...(bridged
				? Arr.map(series, (name) =>
						silenceBridges(
							`${name}-silence`,
							runsOf.get(name)?.silences ?? [],
							at,
							valueOf(name),
							colorOf(name),
						),
					)
				: []),
			...bands,
			...lone,
			...focusDots,
			focusCrosshair(chrome),
		],
		scales: {
			x: axis.x,
			y: {
				grid: Y_GRID,
				scale: scaleLinear().domain(yDomain),
				axis: {
					line: false,
					ticks: {
						size: 0,
						padding: 8,
						...tickValues(spec.unit, yDomain, yTickCount),
						format: tickFormatter(spec.unit, yDomain, yTickCount),
					},
				},
			},
		},
		margin: { top: 12, right: 14, left: 60 },
		focus: "group-x",
		maxFocusDistance: UNBOUNDED_FOCUS_DISTANCE,
		focusRing: false,
		tooltip: cursorTooltip<InfraPoint>(focus.anchor),
	})

	const label = labelFor(spec.seriesLabel)
	const tooltipSeries = spec.stacked ? Arr.reverse(series) : series
	const tooltipOf = (points: ReadonlyArray<ChartPoint<InfraPoint, ChartValue, number>>) =>
		Option.map(Option.fromNullishOr(points[0]), ({ datum: row }) => {
			// On stacked charts, compare pointer Y against each band's visual midpoint (so hovering the
			// top band highlights the top band instead of whatever series happens to share its raw height).
			const highlighted =
				focusedKey !== null
					? label(focusedKey)
					: focus.highlight(
							Arr.map(tooltipSeries, (name): readonly [string, number | null] => {
								if (stackBounds !== null) {
									const band = stackBounds.get(row)?.[name]
									if (band == null || band.bottom === null || band.top === null)
										return [label(name), null]
									return [label(name), Num.divideUnsafe(Num.sum(band.bottom, band.top), 2)]
								}
								return [label(name), valueOf(name)(row)]
							}),
						)
			const rows = Arr.flatMap(tooltipSeries, (name) => {
				const value = valueOf(name)(row)
				return value !== null
					? [
							{
								label: label(name),
								color: colorOf(name),
								dashed: false,
								value: formatSeriesValue(value, spec.unit, name, spec.absolute),
								...(value === 0 ? { quiet: true } : undefined),
							},
						]
					: []
			})
			const showTotal = spec.stacked && rows.length > 1
			const rawTotal = showTotal
				? Arr.reduce(tooltipSeries, 0, (sum, name) => Num.sum(sum, valueOf(name)(row) ?? 0))
				: 0
			const totalValue = isShare ? Num.ReducerMin.combine(1, rawTotal) : rawTotal
			const base = {
				heading: axis.heading(row.bucket),
				rows,
				...(showTotal
					? { total: formatSeriesValue(totalValue, spec.unit, ANY_SERIES, spec.absolute) }
					: undefined),
			}
			return highlighted === undefined
				? ChartTooltip.Bucket(base)
				: ChartTooltip.Bucket({ ...base, highlighted })
		})
	return { definition, focusKeyOf: (point) => point.datum.bucket, tooltipOf }
}
