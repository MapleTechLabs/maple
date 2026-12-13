import { bucketDate, makeBucketAxis } from "../plot/bucket-axis"
import type { TimeseriesAxisContext } from "../plot/timeseries-axis"
import { Y_GRID } from "../plot/plot-grid"
import { linearYDomain, niceLinearDomain } from "../plot/plot-scales"
import { formatBucketLabel, formatNumber } from "@maple/ui/lib/format"
import { barY, defineChart, rect, stack } from "@tanstack/charts"
import { decorative } from "@tanstack/charts/mark/decorative"
import { scaleLinear } from "@tanstack/charts-scales/linear"
import { Number as Num, Option, Array as Arr, String as Str } from "effect"
import { ChartTooltip, type ChartSpec } from "../chart-spec"
import type { BuiltChart } from "./built-chart"
import { cursorTooltip } from "./plot-constants"

// The logs volume chart's definition.

type VolumeSpec = Extract<ChartSpec, { readonly _tag: "LogsVolume" }>
type Row = Readonly<Record<string, unknown>> & { readonly bucket: string }

/** One severity's slice of one bucket: `stack()` groups these on `z`. */
interface SeverityCell {
	readonly row: Row
	readonly bucket: string
	readonly date: Date
	readonly severity: string
	readonly value: number | null
	/** The column's highest non-empty slice: only it gets the rounded top. */
	readonly isTop: boolean
}

const TOP_RADIUS = [4, 4, 0, 0] as const
/** The columns away from the cursor fade, so the hovered bucket reads at a glance. */
const DIMMED_FILL_OPACITY = 0.38
/** A window with few buckets keeps columns, not slabs. */
const MAX_BAR_THICKNESS = 24

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

const numberOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null)

/**
 * On a window of a day or more the shared tick repeats the date on every label. Here only the
 * midnight tick names the day ("9 PM, Nov 30, 3 AM"); the tooltip heading keeps the full date.
 */
export const volumeTickLabel = (axisContext: TimeseriesAxisContext & { readonly locale?: string }) => {
	const clockContext = {
		...axisContext,
		rangeMs: Num.ReducerMin.combine(axisContext.rangeMs, Num.decrement(DAY_MS)),
	}
	return (value: Date): string => {
		const iso = value.toISOString()
		const dated = formatBucketLabel(iso, axisContext, "tick")
		const clock = formatBucketLabel(iso, clockContext, "tick")
		// A midnight tick, or a daily bucket, is the date alone and stays as it is.
		return dated !== clock && Str.endsWith(clock)(dated) ? clock : dated
	}
}

export const buildLogsVolume = (spec: VolumeSpec): BuiltChart<SeverityCell, Date, number> => {
	const { seriesKeys, selection } = spec
	const chartData: ReadonlyArray<Row> = Arr.map(spec.buckets, (bucket) => ({
		bucket: bucket.bucket,
		...bucket.counts,
	}))
	const color = (key: string) => spec.colors[key] ?? spec.border
	const axis = makeBucketAxis(
		Arr.map(chartData, (row) => row.bucket),
		spec.timeZone,
	)
	const dataDomain = linearYDomain({ rows: chartData, keys: [...seriesKeys], stacked: true })
	// A window with no logs keeps the frame: the time axis and a lone zero line.
	const isEmpty = seriesKeys.length === 0 || dataDomain[1] <= 0
	const yDomain = isEmpty ? ([0, 1] as const) : niceLinearDomain(dataDomain)
	const xAxis = axis.xBand.axis
	const cells: Array<SeverityCell> = Arr.flatMap(chartData, (row) => {
		// `stack()` piles the slices in `seriesKeys` order, so the last non-empty one is the top.
		const top = Arr.findLast(seriesKeys, (severity) => (numberOrNull(row[severity]) ?? 0) > 0)
		return Arr.map(seriesKeys, (severity) => ({
			row,
			bucket: row.bucket,
			date: bucketDate(row.bucket),
			severity,
			value: numberOrNull(row[severity]),
			isTop: Option.contains(top, severity),
		}))
	})
	return {
		definition: defineChart({
			marks: [
				barY(cells, {
					x: (cell: SeverityCell) => cell.date,
					y: (cell: SeverityCell) => cell.value,
					z: (cell: SeverityCell) => cell.severity,
					fill: (cell: SeverityCell) => color(cell.severity),
					radius: (cell: SeverityCell) => (cell.isTop ? TOP_RADIUS : 0),
					inset: 1.5,
					maxThickness: MAX_BAR_THICKNESS,
					layout: stack({ order: [...seriesKeys] }),
					states: spec.isSelecting
						? []
						: [
								{
									when: (context: { matches: (match: "x") => boolean }) =>
										!context.matches("x"),
									style: { fillOpacity: DIMMED_FILL_OPACITY },
								},
							],
				}),
				...(selection
					? [
							decorative(
								rect([selection], {
									x1: (s: { left: string; right: string }) => bucketDate(s.left),
									x2: (s: { left: string; right: string }) => bucketDate(s.right),
									y1: () => yDomain[0],
									y2: () => yDomain[1],
									fill: spec.border,
									fillOpacity: 0.25,
									// The edges mark where the new window starts and ends.
									stroke: spec.border,
									strokeWidth: 1,
								}),
							),
						]
					: []),
			],
			scales: {
				x: {
					...axis.xBand,
					axis: { ...xAxis, ticks: { ...xAxis.ticks, format: volumeTickLabel(axis.context) } },
				},
				y: {
					grid: Y_GRID,
					scale: scaleLinear().domain(yDomain),
					axis: {
						line: false,
						ticks: {
							size: 0,
							padding: 4,
							...(isEmpty ? { values: [0] } : undefined),
							format: (value: number) => formatNumber(value),
						},
					},
				},
			},
			// Room above the highest tick, so its label is not cut by the strip's top edge.
			margin: { top: 10, right: 0, left: 40 },
			focus: "group-x",
			focusRing: false,
			tooltip: spec.isSelecting ? false : cursorTooltip("pointer"),
		}),
		focusKeyOf: (point) => point.datum.bucket,
		tooltipOf: (points) =>
			Option.map(Option.fromNullishOr(points[0]?.datum), (cell) => {
				const counts = Arr.flatMap(seriesKeys, (key) => {
					const value = numberOrNull(cell.row[key])
					return value === null ? [] : [{ key, value }]
				})
				const heading = axis.heading(cell.bucket)
				// Top slice first, so the rows read down the column as it is drawn.
				const rows = Arr.map(Arr.reverse(counts), ({ key, value }) => ({
					label: Str.toUpperCase(key),
					color: color(key),
					dashed: false,
					value: formatNumber(value),
				}))
				// One severity is its own total.
				if (counts.length < 2) return ChartTooltip.Bucket({ heading, rows })
				const total = formatNumber(Arr.reduce(counts, 0, (sum, count) => Num.sum(sum, count.value)))
				return ChartTooltip.Bucket({ heading, rows, total })
			}),
	}
}
