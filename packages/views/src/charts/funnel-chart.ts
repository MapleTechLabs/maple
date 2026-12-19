import type { BreakdownRowKind } from "./series/breakdown-rows"
import * as Num from "effect/Number"
import { formatNumber, formatValueByUnit } from "@maple/ui/lib/format"

// The funnel bars chart. The hovered stage is `activeKey` (its index), the hovered breakdown group
// `activeGroup`. TODO(funnel-legend): the legend's "+N" chip for chips that wrapped out of its one
// line.

export interface FunnelChartInputs {
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly rowKind?: BreakdownRowKind | undefined
	readonly className?: string | undefined
	readonly unit?: string | undefined
	readonly showStepPercent?: boolean | undefined
	/** Ordered steps of one funnel draw in one hue; categories drawn as a funnel keep their own. */
	readonly isSingleHue?: boolean | undefined
}

export const fmtValue = (value: number, unit?: string): string =>
	unit !== undefined && unit !== "" ? formatValueByUnit(value, unit) : formatNumber(value)

export const FUNNEL_ROW_GAP = 4
const ROW_PAD_Y = 4
const ROW_INNER_GAP = 4
/** A row's label line, its vertical padding, and the gap above its bar. */
const ROW_CHROME_H = Num.sum(Num.sum(12, ROW_PAD_Y), ROW_INNER_GAP)
const BAR_MIN_H = 8
const BAR_MAX_H = 18
export const FUNNEL_ROW_MIN_H = Num.sum(ROW_CHROME_H, BAR_MIN_H)
const MORE_ROW_H = 16
const GROUP_BAR_H = 8
export const PERCENT_FLOOR = { floor: 0.0005 }
export const FUNNEL_LEGEND_H = 18

export type FunnelFlags = Readonly<{
	unit: string | undefined
	showShareOfFirst: boolean
	showStepConversion: boolean
}>

/** How many stages fit the measured height, and how thick their bars are. */
export const funnelLayout = (stageCount: number, legendCount: number, height: number) => {
	const isGrouped = legendCount > 0
	const rowMinH = isGrouped
		? Num.sum(ROW_CHROME_H, Num.multiply(legendCount, GROUP_BAR_H))
		: FUNNEL_ROW_MIN_H
	const legendH = isGrouped ? Num.sum(FUNNEL_LEGEND_H, FUNNEL_ROW_GAP) : 0
	const available = Num.subtract(height, legendH)
	const allFit =
		height <= 0 ||
		Num.sum(
			Num.multiply(stageCount, rowMinH),
			Num.multiply(Num.ReducerMax.combine(0, Num.decrement(stageCount)), FUNNEL_ROW_GAP),
		) <= available
	const truncated = !allFit
	const rowsBudget = truncated
		? Num.subtract(Num.subtract(available, MORE_ROW_H), FUNNEL_ROW_GAP)
		: available
	const maxRows =
		height > 0
			? Num.ReducerMax.combine(
					1,
					Math.floor(
						Num.divideUnsafe(
							Num.sum(rowsBudget, FUNNEL_ROW_GAP),
							Num.sum(rowMinH, FUNNEL_ROW_GAP),
						),
					),
				)
			: stageCount
	const visibleCount = truncated ? Num.ReducerMin.combine(stageCount, maxRows) : stageCount
	const outerGaps = Num.multiply(Num.ReducerMax.combine(0, Num.decrement(visibleCount)), FUNNEL_ROW_GAP)
	// With room to spare the bars thicken, so a few steps fill a tall panel instead of floating in it.
	const barH =
		height > 0
			? Math.floor(
					Num.ReducerMin.combine(
						BAR_MAX_H,
						Num.ReducerMax.combine(
							BAR_MIN_H,
							Num.subtract(
								Num.divideUnsafe(Num.subtract(rowsBudget, outerGaps), visibleCount),
								ROW_CHROME_H,
							),
						),
					),
				)
			: BAR_MIN_H
	return { isGrouped, truncated, visibleCount, barH, hiddenCount: Num.subtract(stageCount, visibleCount) }
}
