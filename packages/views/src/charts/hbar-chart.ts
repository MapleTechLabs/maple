import { type BreakdownRowKind, pickValueField, toBreakdownRows } from "./series/breakdown-rows"
import { formatNumber, formatValueByUnit } from "@maple/ui/lib/format"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { Number as Num, Array as Arr } from "effect"

// The query-builder horizontal bar chart: ranked DOM bars sized from the measured card. The hovered
// row is the chart Model's `activeKey`.

export interface HbarChartInputs {
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly rowKind?: BreakdownRowKind | undefined
	readonly className?: string | undefined
	readonly unit?: string | undefined
}

export const fmtValue = (value: number, unit?: string): string =>
	unit !== undefined && unit !== "" ? formatValueByUnit(value, unit) : formatNumber(value)

export const PCT_FLOOR = { floor: 0.001 }
const ROW_GAP = 8
const ROW_MIN_H = 20
const ROW_FULL_H = Num.sum(ROW_MIN_H, ROW_GAP)
const ROW_MAX_H = 48
const BAR_MIN_THICKNESS = 8
const BAR_MAX_THICKNESS = 14
const BAR_MIN_PCT = 0.02
const MORE_ROW_H = 16

export const hbarBars = (source: ReadonlyArray<Record<string, unknown>>, rowKind?: BreakdownRowKind) => {
	const rows = Arr.filter(
		toBreakdownRows(source, pickValueField(source), rowKind),
		(row) => row.value > 0,
	).sort((a, b) => Num.subtract(b.value, a.value))
	const max = rows[0]?.value ?? 0
	const total = Arr.reduce(rows, 0, (acc, row) => Num.sum(acc, row.value))
	if (max <= 0) return []
	const colors = resolveSeriesColors(Arr.map(rows, (row) => row.name))
	return Arr.map(rows, (row) => ({
		...row,
		color: colors.get(row.name) ?? "",
		widthPct: Num.ReducerMax.combine(BAR_MIN_PCT, Num.divideUnsafe(row.value, max)),
		pctOfTotal: total > 0 ? Num.divideUnsafe(row.value, total) : 0,
	}))
}

/** How many rows fit the measured height, how many are cut, and the row and bar heights. */
export const hbarLayout = (count: number, height: number) => {
	const maxRows =
		height > 0
			? Num.ReducerMax.combine(
					1,
					Math.floor(Num.divideUnsafe(Num.subtract(height, MORE_ROW_H), ROW_FULL_H)),
				)
			: count
	const truncated = count > maxRows
	// TODO(hbar-scroll): the "+N more" count does not follow the inner scroll position.
	const hiddenCount = truncated
		? Num.ReducerMax.combine(
				0,
				Num.subtract(
					count,
					Math.floor(
						Num.divideUnsafe(Num.sum(Num.subtract(height, MORE_ROW_H), ROW_GAP), ROW_FULL_H),
					),
				),
			)
		: 0
	const rowH =
		height > 0 && !truncated
			? Num.ReducerMin.combine(
					ROW_MAX_H,
					Num.ReducerMax.combine(
						ROW_MIN_H,
						Num.divideUnsafe(
							Num.subtract(height, Num.multiply(ROW_GAP, Num.decrement(count))),
							count,
						),
					),
				)
			: ROW_MIN_H
	const barH = Num.round(
		Num.sum(
			BAR_MIN_THICKNESS,
			Num.divideUnsafe(
				Num.multiply(
					Num.subtract(BAR_MAX_THICKNESS, BAR_MIN_THICKNESS),
					Num.subtract(rowH, ROW_MIN_H),
				),
				Num.subtract(ROW_MAX_H, ROW_MIN_H),
			),
		),
		0,
	)
	return { truncated, hiddenCount, rowH, barH }
}

/** A bar's value label: the unit's format, else a plain number. */
export const hbarValueLabel = (value: number, unit?: string): string => fmtValue(value, unit)

export const HBAR_ROW_GAP = ROW_GAP
export const HBAR_MORE_ROW_H = MORE_ROW_H
