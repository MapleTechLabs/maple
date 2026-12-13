import { ceil, floor } from "@maple/math"
import { type ChartWindow, chartWindow, parseClickHouseDateTime, type TimeBounds } from "../../lib/time"
import { isCounter } from "../../lib/units"
import type { MetricEntry } from "./catalog"
import type { SparklineGroup, SparklinePoint } from "./fetch"
import { Number as Num, Schema, Array as Arr, String as Str } from "effect"

// Pure parts of the Metrics page.

/** `sparklineWindow`: the range clipped to when the oldest listed metric started. */
export const sparklineWindow = (
	entries: ReadonlyArray<MetricEntry>,
	bounds: TimeBounds,
	nowMs: number,
): ChartWindow => {
	const firstSeen = Arr.reduce(entries, null, (earliest: number | null, entry) => {
		const ms = parseClickHouseDateTime(entry.firstSeen)
		return ms !== null && (earliest === null || ms < earliest) ? ms : earliest
	})
	return chartWindow(bounds, firstSeen, nowMs)
}

/** The sparkline groups: metric names by type, types sorted. */
export const sparklineGroups = (entries: ReadonlyArray<MetricEntry>): ReadonlyArray<SparklineGroup> => {
	const byType = new Map<string, Array<string>>()
	Arr.forEach(entries, (entry) => {
		const names = byType.get(entry.metricType)
		if (names) names.push(entry.metricName)
		else byType.set(entry.metricType, [entry.metricName])
	})
	return [...byType.entries()].sort(([a], [b]) => Str.localeCompare(b)(a))
}

/**
 * `previewValues`: counters preview their rise per bucket (clamped at resets), the rate's shape;
 * everything else its average.
 */
export const previewValues = (
	entry: Pick<MetricEntry, "metricType" | "isMonotonic">,
	points: ReadonlyArray<SparklinePoint>,
): ReadonlyArray<number> => {
	if (!isCounter(entry)) return Arr.map(points, (point) => point.avgValue)
	return Arr.map(points.slice(1), (point, index) =>
		Num.ReducerMax.combine(0, Num.subtract(point.avgValue, points[index]?.avgValue ?? 0)),
	)
}

/** Sparkline values: non-finite readings draw as 0. */
export const sparklineValues = (values: ReadonlyArray<number>): ReadonlyArray<number> =>
	Arr.map(values, (value) => (Number.isFinite(value) ? value : 0))

/** `columnsFor`: the grid's columns for the scroll container's measured width. */
export const columnsFor = (width: number): number => {
	if (width >= 1000) return 3
	if (width >= 560) return 2
	return 1
}

/** Card height plus the grid gap, the virtualizer's row estimate. */
export const CARD_ROW_HEIGHT = Num.sum(124, 12)
const ROW_OVERSCAN = 4

export const GridViewport = Schema.Struct({
	width: Schema.Number,
	height: Schema.Number,
	scrollTop: Schema.Number,
})
export type GridViewport = typeof GridViewport.Type

/** Fixed rows, overscan 4: the row indexes to draw. Unmeasured, the first rows. */
export const visibleRows = (rowCount: number, viewport: GridViewport): ReadonlyArray<number> => {
	if (rowCount === 0) return []
	const lastIndex = Num.decrement(rowCount)
	const start = Num.ReducerMin.combine(
		lastIndex,
		floor(Num.divideUnsafe(viewport.scrollTop, CARD_ROW_HEIGHT)),
	)
	const end = Num.ReducerMin.combine(
		lastIndex,
		Num.ReducerMax.combine(
			start,
			Num.decrement(
				ceil(Num.divideUnsafe(Num.sum(viewport.scrollTop, viewport.height), CARD_ROW_HEIGHT)),
			),
		),
	)
	const from = Num.ReducerMax.combine(Num.subtract(start, ROW_OVERSCAN), 0)
	const to = Num.ReducerMin.combine(Num.sum(end, ROW_OVERSCAN), lastIndex)
	return Array.from({ length: Num.increment(Num.subtract(to, from)) }, (_, offset) => Num.sum(from, offset))
}
