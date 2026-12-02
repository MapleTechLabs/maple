import { pickValueField, toBreakdownRows } from "./series/breakdown-rows"
import { formatNumber, formatValueByUnit } from "@maple/ui/lib/format"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { Array as Arr } from "effect"

// The query-builder horizontal bar chart: ranked DOM bars sized from the measured card. The hovered
// row is the chart Model's `activeKey`.

export interface HbarChartInputs {
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly className?: string | undefined
	readonly unit?: string | undefined
}

export const fmtValue = (value: number, unit?: string): string =>
	unit !== undefined && unit !== "" ? formatValueByUnit(value, unit) : formatNumber(value)

export const PCT_FLOOR = { floor: 0.001 }
const ROW_GAP = 6
const ROW_MIN_H = 18
const ROW_FULL_H = ROW_MIN_H + ROW_GAP
const ROW_MAX_H = 56
const BAR_MIN_THICKNESS = 10
const BAR_MAX_THICKNESS = 20
const BAR_MIN_PCT = 0.02
const MORE_ROW_H = 16

export const hbarBars = (source: ReadonlyArray<Record<string, unknown>>) => {
	const rows = Arr.filter(toBreakdownRows(source, pickValueField(source)), (row) => row.value > 0).sort(
		(a, b) => b.value - a.value,
	)
	const max = rows[0]?.value ?? 0
	const total = Arr.reduce(rows, 0, (acc, row) => acc + row.value)
	if (max <= 0) return []
	const colors = resolveSeriesColors(Arr.map(rows, (row) => row.name))
	return Arr.map(rows, (row) => ({
		...row,
		color: colors.get(row.name) ?? "",
		widthPct: Math.max(BAR_MIN_PCT, row.value / max),
		pctOfTotal: total > 0 ? row.value / total : 0,
	}))
}

/** How many rows fit the measured height, how many are cut, and the row and bar heights. */
export const hbarLayout = (count: number, height: number) => {
	const maxRows = height > 0 ? Math.max(1, Math.floor((height - MORE_ROW_H) / ROW_FULL_H)) : count
	const truncated = count > maxRows
	// TODO(hbar-scroll): the "+N more" count does not follow the inner scroll position.
	const hiddenCount = truncated
		? Math.max(0, count - Math.floor((height - MORE_ROW_H + ROW_GAP) / ROW_FULL_H))
		: 0
	const rowH =
		height > 0 && !truncated
			? Math.min(ROW_MAX_H, Math.max(ROW_MIN_H, (height - ROW_GAP * (count - 1)) / count))
			: ROW_MIN_H
	const barH = Math.round(
		BAR_MIN_THICKNESS +
			((BAR_MAX_THICKNESS - BAR_MIN_THICKNESS) * (rowH - ROW_MIN_H)) / (ROW_MAX_H - ROW_MIN_H),
	)
	return { truncated, hiddenCount, rowH, barH }
}

/** A bar's value label: the unit's format, else a plain number. */
export const hbarValueLabel = (value: number, unit?: string): string => fmtValue(value, unit)

export const HBAR_ROW_GAP = ROW_GAP
export const HBAR_MORE_ROW_H = MORE_ROW_H
export const HBAR_PCT_FLOOR = PCT_FLOOR
