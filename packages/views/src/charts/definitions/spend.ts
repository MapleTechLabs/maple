import { formatCurrency } from "@maple/domain/format"
import { makeBucketAxis } from "../plot/bucket-axis"
import { focusCrosshair } from "../plot/plot-focus"
import { Y_GRID } from "../plot/plot-grid"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { areaY, d3Curve, defineChart, dot, lineY, ruleX } from "@tanstack/charts"
import { decorative } from "@tanstack/charts/mark/decorative"
import { scaleLinear } from "@tanstack/charts-scales/linear"
import { curveMonotoneX } from "d3-shape"
import { DateTime, Number as Num, Option, Array as Arr } from "effect"
import { ChartTooltip, type ChartSpec } from "../chart-spec"
import type { BuiltChart } from "./built-chart"
import { cursorTooltip } from "./plot-constants"

// The spend chart's definition.

type SpendSpec = Extract<ChartSpec, { readonly _tag: "SpendCumulative" }>
type Point = SpendSpec["points"][number]

/** One stacked band segment: a day, its band, and its cumulative bounds. */
interface SpendCell {
	readonly point: Point
	readonly band: string
	readonly bottom: number | null
	readonly top: number | null
}

/** A band segment when the stack is hovered, or a bare day from the projection line. */
type SpendDatum = Point | SpendCell

const dayOf = (datum: SpendDatum): Point => ("point" in datum ? datum.point : datum)

/** Spend days are UTC calendar days: label them on that clock whatever the viewer's zone. */
const SPEND_TIME_ZONE = "UTC"

const dateLabel = (value: string) =>
	formatDateInTimezone(`${value}T00:00:00Z`, {
		timeZone: SPEND_TIME_ZONE,
		withYear: false,
	})

export const buildSpendCumulative = (spec: SpendSpec): BuiltChart<SpendDatum, Date, number> => {
	const points = spec.points
	const at = (point: Point) => DateTime.toDateUtc(DateTime.makeUnsafe(point.dayMs))
	const keys = Arr.map(spec.bands, (band) => band.key)
	// Reversed so the first band with a key wins, as a scan would; built once, read per cell.
	const bandColors = new Map(
		Arr.map(Arr.reverse(spec.bands), (band): [string, string] => [band.key, band.color]),
	)
	const colorOf = (key: string) => bandColors.get(key) ?? spec.chrome.border
	const todayPoint = Option.getOrUndefined(Arr.findLast(points, (point) => !point.future))
	const lastPoint = points[Num.decrement(points.length)]
	const hasFuture = lastPoint !== undefined && lastPoint.future
	const axis = makeBucketAxis(
		Arr.map(points, (point) => point.date),
		SPEND_TIME_ZONE,
	)
	const cells: ReadonlyArray<SpendCell> = Arr.flatMap(
		points,
		(point) =>
			Arr.mapAccum(keys, 0, (running, band): readonly [number, SpendCell] => {
				const value = point.bands[band]
				if (value == null) return [running, { point, band, bottom: null, top: null }]
				const top = Num.sum(running, value)
				return [top, { point, band, bottom: running, top }]
			})[1],
	)
	// The series anchors the projection at today and the cycle's end only; every day between gets its
	// point on that straight line so hovering a day to come reads its projected total.
	const projectionOf = (point: Point): number | null => {
		if (
			!hasFuture ||
			todayPoint === undefined ||
			lastPoint === undefined ||
			point.dayMs < todayPoint.dayMs
		)
			return null
		const start = todayPoint.projected ?? 0
		const span = Num.subtract(lastPoint.dayMs, todayPoint.dayMs)
		return span <= 0
			? spec.projected
			: Num.sum(
					start,
					Num.divideUnsafe(
						Num.multiply(
							Num.subtract(spec.projected, start),
							Num.subtract(point.dayMs, todayPoint.dayMs),
						),
						span,
					),
				)
	}
	const projectedPoints = Arr.filter(points, (point) => projectionOf(point) !== null)

	const curve = d3Curve(curveMonotoneX)
	const definition = defineChart({
		marks: [
			// Fills without an outline: a stroked area also draws its vertical sides and its floor.
			areaY(cells, {
				x: (cell: SpendCell) => at(cell.point),
				y: (cell: SpendCell) => cell.top,
				y1: (cell: SpendCell) => cell.bottom,
				z: (cell: SpendCell) => cell.band,
				fill: (cell: SpendCell) => colorOf(cell.band),
				fillOpacity: 0.28,
				stroke: "none",
				curve,
			}),
			...Arr.map(Arr.reverse(keys), (band) => {
				const edge = Arr.filter(cells, (cell) => cell.band === band)
				return lineY(edge, {
					id: `edge-${band}`,
					x: (cell: SpendCell) => at(cell.point),
					y: (cell: SpendCell) => cell.top,
					stroke: colorOf(band),
					strokeWidth: 1.25,
					curve,
				})
			}),
			// The projection: today's actual total joined to where the cycle lands, dashed.
			...(hasFuture
				? [
						lineY(projectedPoints, {
							id: "projected",
							x: at,
							y: projectionOf,
							stroke: spec.primary,
							strokeWidth: 1.5,
							strokeDasharray: "4 4",
						}),
					]
				: []),
			...(hasFuture && lastPoint !== undefined
				? [decorative(dot([lastPoint], { x: at, y: () => spec.projected, r: 3, fill: spec.primary }))]
				: []),
			// "Today": a vertical rule.
			...(todayPoint === undefined
				? []
				: [
						decorative(
							ruleX([todayPoint], {
								x: at,
								stroke: spec.chrome.border,
								strokeOpacity: 1,
								strokeWidth: 1,
							}),
						),
					]),
			focusCrosshair(spec.chrome),
		],
		scales: {
			x: axis.x,
			y: {
				grid: Y_GRID,
				scale: scaleLinear().domain([0, spec.yMax]),
				axis: {
					line: false,
					ticks: { size: 0, padding: 8, format: (value: number) => `$${Num.round(value, 0)}` },
				},
			},
		},
		margin: { top: 8, right: 56, left: 52 },
		focus: "group-x",
		focusRing: false,
		tooltip: cursorTooltip<SpendDatum>("pointer"),
	})

	return {
		definition,
		focusKeyOf: (point) => dayOf(point.datum).date,
		tooltipOf: (focused) =>
			Option.map(Option.fromNullishOr(focused[0]?.datum), (datum) => {
				const day = dayOf(datum)
				const money = (value: number) => formatCurrency(value, spec.currency)
				const actual = Arr.flatMap(spec.bands, (band) => {
					const value = day.bands[band.key]
					return value === null || value === undefined || (value === 0 && band.key !== "base")
						? []
						: [{ label: band.label, color: band.color, dashed: false, value: money(value) }]
				})
				const spent =
					actual.length === 0
						? null
						: Arr.reduce(spec.bands, 0, (sum, band) => Num.sum(sum, day.bands[band.key] ?? 0))
				const projection = day.future ? projectionOf(day) : null
				return ChartTooltip.Bucket({
					heading: day.future ? `${dateLabel(day.date)} · projected` : dateLabel(day.date),
					rows: [
						...actual,
						...(projection === null
							? []
							: [
									{
										label: "Projected",
										color: spec.primary,
										dashed: true,
										value: money(projection),
									},
								]),
					],
					...(spent !== null && actual.length > 1 && { total: money(spent) }),
				})
			}),
	}
}
