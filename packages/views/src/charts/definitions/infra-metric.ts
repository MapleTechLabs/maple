import {
	type ChartUnit,
	formatSeriesValue,
	formatValueWithUnit,
	type TransformedPoint,
	transformRows,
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
import { axisTickFormatter, axisTickValues, formatBytes } from "@maple/ui/lib/format"
import { curveMonotoneX } from "d3-shape"
import { Array as Arr, Option, Order, String as Str } from "effect"
import { ChartTooltip, type ChartSpec } from "../chart-spec"
import type { BuiltChart } from "./built-chart"
import { SERIES_STROKE_WIDTH, verticalGradient } from "./fixed-metric-axes"
import { chartEventMarkerMarks, placeMarkersInWindow } from "./event-markers"
import { cursorTooltip, tooltipFocusCapture } from "./plot-constants"
import { gradientId, gradientUrl } from "./gradient-id"

// The infra metric chart's definition. Colours arrive resolved in the spec.

type InfraMetricSpec = Extract<ChartSpec, { readonly _tag: "InfraMetric" }>
type InfraPoint = TransformedPoint

interface InfraCell {
	readonly point: InfraPoint
	readonly name: string
	readonly bottom: number | null
	readonly top: number | null
}

type InfraDatum = InfraPoint | InfraCell

const isCell = (datum: InfraDatum): datum is InfraCell => typeof datum.point === "object"
const rowOf = (datum: InfraDatum): InfraPoint => (isCell(datum) ? datum.point : datum)

const STROKE_WIDTH = SERIES_STROKE_WIDTH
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
	const transformed = transformRows(spec.rows, () => "")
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

/** Ticks on a short card: few enough that the axis never thins them. */
const Y_TICK_COUNT = 3

/** Latency and percent axes share one unit and precision across ticks; the rest format per value. */
const tickFormatter = (unit: InfraMetricSpec["unit"], domain: readonly [number, number]) =>
	unit === "milliseconds"
		? axisTickFormatter("duration_ms", domain, Y_TICK_COUNT, { max: Y_TICK_COUNT })
		: unit === "percent"
			? axisTickFormatter("percent", domain, Y_TICK_COUNT, { max: Y_TICK_COUNT })
			: valueTickFormatter(unit)

/** Explicit ticks where the precision comes from the step, so a 1s step reads "1s", not "1.0s". */
const tickValues = (unit: InfraMetricSpec["unit"], domain: readonly [number, number]) =>
	unit === "milliseconds" || unit === "percent"
		? { values: axisTickValues(domain, Y_TICK_COUNT, { max: Y_TICK_COUNT }) }
		: undefined

/** Cores and load axes read "0.5, 1, 2"; the zero tick reads "0" on every unit. */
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
					? formatBytes(value)
					: formatValueWithUnit(value, unit)

export const buildInfraMetric = (spec: InfraMetricSpec): BuiltChart<InfraDatum, ChartValue, number> => {
	const { data, series } = infraPoints(spec)
	const axis = makeBucketAxis(spec.xDomain ?? Arr.map(data, (point) => point.bucket), spec.timeZone)
	const thresholds = spec.showThreshold && spec.unit === "percent" ? [{ value: THRESHOLD_FRACTION }] : []
	const niceDomain = niceLinearDomain(
		linearYDomain({ rows: data, keys: series, stacked: spec.stacked, thresholds }),
	)
	// A percent axis past 50% runs to 100%, so it draws "0, 50%, 100%" around the 80% line.
	// Stacked shares never pass 100%: a bucket whose parts sum higher is scaled down to fit.
	const isShare = spec.stacked && spec.unit === "percent"
	const yDomain: readonly [number, number] =
		isShare && niceDomain[1] > 1
			? [niceDomain[0], 1]
			: spec.unit === "percent" && niceDomain[1] > 0.5 && niceDomain[1] < 1
				? [niceDomain[0], 1]
				: niceDomain
	const chrome = spec.chrome
	const colorOf = (name: string) => spec.colors[name] ?? chrome.border
	const at = (point: InfraPoint) => point.date
	const valueOf = (name: string) => (point: InfraPoint) => {
		const value = point[name]
		return typeof value === "number" ? value : null
	}
	const gradientFor = (name: string) => gradientId(spec.gradientPrefix, name)
	const curve = d3Curve(curveMonotoneX)
	const shareScale = (point: InfraPoint) => {
		const sum = Arr.reduce(series, 0, (total, name) => total + (valueOf(name)(point) ?? 0))
		return isShare && sum > 1 ? 1 / sum : 1
	}
	// Dots read the same scaled values the stacked bands draw.
	const plottedOf = (name: string) => (point: InfraPoint) => {
		const value = valueOf(name)(point)
		return value === null || !spec.stacked ? value : value * shareScale(point)
	}
	const cells: ReadonlyArray<InfraCell> = spec.stacked
		? Arr.flatMap(data, (point) => {
				const scale = shareScale(point)
				const hasAny = Arr.some(series, (name) => valueOf(name)(point) !== null)
				if (!hasAny) {
					return Arr.map(series, (name): InfraCell => ({ point, name, bottom: null, top: null }))
				}
				return Arr.reduce(series, [], (stacked: ReadonlyArray<InfraCell>, name) => {
					const bottom = stacked.at(-1)?.top ?? 0
					const raw = valueOf(name)(point)
					const delta = raw === null ? 0 : raw * scale
					return [...stacked, { point, name, bottom, top: bottom + delta }]
				})
			})
		: []
	const stackedTops = spec.stacked
		? new Map(Arr.map(cells, (cell) => [`${cell.point.bucket}\u0000${cell.name}`, cell.top] as const))
		: null
	const dotYOf = (name: string) => (point: InfraPoint) =>
		stackedTops !== null
			? valueOf(name)(point) === null
				? null
				: (stackedTops.get(`${point.bucket}\u0000${name}`) ?? null)
			: plottedOf(name)(point)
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
	const bands = spec.stacked
		? [
				// Fills without an outline: a stroked area also draws its vertical sides and its floor.
				areaY(cells, {
					x: (cell: InfraCell) => cell.point.date,
					y: (cell: InfraCell) => cell.top,
					y1: (cell: InfraCell) => cell.bottom,
					z: (cell: InfraCell) => cell.name,
					fill: (cell: InfraCell) => gradientUrl(gradientFor(cell.name)),
					stroke: "none",
					curve,
				}),
				// Each band's top edge, top band first: a zero band leaves the edge under it visible.
				...Arr.map(Arr.reverse(series), (name) => {
					const edge = Arr.filter(cells, (cell) => cell.name === name)
					return lineY(edge, {
						id: `edge-${name}`,
						x: (cell: InfraCell) => cell.point.date,
						y: (cell: InfraCell) => cell.top,
						stroke: colorOf(name),
						strokeWidth: 1.25,
						curve,
					})
				}),
			]
		: spec.gaps
			? Arr.map(series, (name) =>
					lineY(data, {
						id: name,
						x: at,
						y: valueOf(name),
						stroke: colorOf(name),
						strokeWidth: STROKE_WIDTH,
						curve,
					}),
				)
			: Arr.flatMap(series, (name) =>
					Arr.map(runsOf.get(name)?.runs ?? [], (run, index) =>
						lineY(run, {
							id: `${name}:${index}`,
							x: at,
							y: valueOf(name),
							stroke: colorOf(name),
							strokeWidth: STROKE_WIDTH,
							curve,
						}),
					),
				)
	const silent = (value: (point: InfraPoint) => number | null) => (point: InfraPoint | undefined) =>
		point === undefined || value(point) === null
	const lone = bridged
		? Arr.map(series, (name) =>
				dot(runsOf.get(name)?.lone ?? [], {
					x: at,
					y: valueOf(name),
					r: STROKE_WIDTH + 1,
					fill: colorOf(name),
				}),
			)
		: spec.gaps
			? Arr.map(series, (name) => {
					const value = plottedOf(name)
					const isolated = Arr.filter(
						data,
						(point, index) =>
							value(point) !== null &&
							silent(value)(data[index - 1]) &&
							silent(value)(data[index + 1]),
					)
					return dot(isolated, { x: at, y: value, r: STROKE_WIDTH + 1, fill: colorOf(name) })
				})
			: []
	const thresholdColor = spec.thresholdColor
	const labelX = axis.domainMs ? new Date(axis.domainMs[1]) : undefined
	const thresholdMarks =
		thresholds.length === 0
			? []
			: [
					ruleY(thresholds, {
						y: (threshold: { value: number }) => threshold.value,
						stroke: thresholdColor,
						strokeOpacity: 1,
						strokeWidth: 1.5,
						strokeDasharray: "4 4",
					}),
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
	const focusDots = Arr.map(series, (name) => focusDot(data, at, dotYOf(name), colorOf(name), chrome))
	const definition = defineChart({
		gradients: spec.stacked
			? Arr.map(series, (name) => verticalGradient(gradientFor(name), colorOf(name), 0.34, 0.03))
			: [],
		marks: [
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
						...tickValues(spec.unit, yDomain),
						format: tickFormatter(spec.unit, yDomain),
					},
				},
			},
		},
		margin: { top: 12, right: 12, left: 56 },
		focus: "group-x",
		focusRing: false,
		tooltip: cursorTooltip<InfraDatum>(focus.anchor),
	})
	const label = labelFor(spec.seriesLabel)
	const tooltipOf = (points: ReadonlyArray<ChartPoint<InfraDatum, ChartValue, number>>) =>
		Option.map(Option.fromNullishOr(points[0]), ({ datum }) => {
			const row = rowOf(datum)
			// The raw value, stacked or not: the cursor series carry no stacked position.
			const highlighted = focus.highlight(
				Arr.map(series, (name): readonly [string, number | null] => [
					label(name),
					valueOf(name)(row),
				]),
			)
			const base = {
				heading: axis.heading(row.bucket),
				rows: Arr.flatMap(series, (name) => {
					const value = row[name]
					return typeof value === "number"
						? [
								{
									label: label(name),
									color: colorOf(name),
									dashed: false,
									value: formatSeriesValue(value, spec.unit, name, spec.absolute),
								},
							]
						: []
				}),
			}
			return highlighted === undefined
				? ChartTooltip.Bucket(base)
				: ChartTooltip.Bucket({ ...base, highlighted })
		})
	return { definition, focusKeyOf: (point) => rowOf(point.datum).bucket, tooltipOf }
}
