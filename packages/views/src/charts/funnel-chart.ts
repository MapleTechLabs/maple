import { formatNumber, formatValueByUnit } from "@maple/ui/lib/format"

// The funnel bars chart. The hovered stage is `activeKey` (its index), the hovered breakdown group
// `activeGroup`. TODO(funnel-legend): the legend's "+N" chip for chips that wrapped out of its one
// line.

export interface FunnelChartInputs {
	readonly data: ReadonlyArray<Record<string, unknown>>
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
const ROW_CHROME_H = 12 + ROW_PAD_Y + ROW_INNER_GAP
const BAR_MIN_H = 8
const BAR_MAX_H = 18
export const FUNNEL_ROW_MIN_H = ROW_CHROME_H + BAR_MIN_H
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
	const rowMinH = isGrouped ? ROW_CHROME_H + legendCount * GROUP_BAR_H : FUNNEL_ROW_MIN_H
	const legendH = isGrouped ? FUNNEL_LEGEND_H + FUNNEL_ROW_GAP : 0
	const available = height - legendH
	const allFit =
		height <= 0 || stageCount * rowMinH + Math.max(0, stageCount - 1) * FUNNEL_ROW_GAP <= available
	const truncated = !allFit
	const rowsBudget = truncated ? available - MORE_ROW_H - FUNNEL_ROW_GAP : available
	const maxRows =
		height > 0
			? Math.max(1, Math.floor((rowsBudget + FUNNEL_ROW_GAP) / (rowMinH + FUNNEL_ROW_GAP)))
			: stageCount
	const visibleCount = truncated ? Math.min(stageCount, maxRows) : stageCount
	const outerGaps = Math.max(0, visibleCount - 1) * FUNNEL_ROW_GAP
	// With room to spare the bars thicken, so a few steps fill a tall panel instead of floating in it.
	const barH =
		height > 0
			? Math.floor(
					Math.min(
						BAR_MAX_H,
						Math.max(BAR_MIN_H, (rowsBudget - outerGaps) / visibleCount - ROW_CHROME_H),
					),
				)
			: BAR_MIN_H
	return { isGrouped, truncated, visibleCount, barH, hiddenCount: stageCount - visibleCount }
}
