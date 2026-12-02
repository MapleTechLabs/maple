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

export const FUNNEL_ROW_GAP = 6
export const FUNNEL_ROW_MIN_H = 22
const ROW_FULL_H = FUNNEL_ROW_MIN_H + FUNNEL_ROW_GAP
const MORE_ROW_H = 16
const GROUP_BAR_H = 8
const BAR_MIN_H = 10
const BAR_MAX_H = 28
/** A row's label line and the gap under it, above its bar. */
const ROW_LABEL_H = 14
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
	const rowFullH = isGrouped ? FUNNEL_ROW_MIN_H + legendCount * GROUP_BAR_H + FUNNEL_ROW_GAP : ROW_FULL_H
	const chromeH = MORE_ROW_H + (isGrouped ? FUNNEL_LEGEND_H : 0)
	const maxRows = height > 0 ? Math.max(1, Math.floor((height - chromeH) / rowFullH)) : stageCount
	const truncated = stageCount > maxRows
	const visibleCount = truncated ? maxRows : stageCount
	// With room to spare the bars thicken, so a few steps fill a tall panel instead of floating in it.
	const barH =
		height > 0
			? Math.round(
					Math.min(
						BAR_MAX_H,
						Math.max(
							BAR_MIN_H,
							(height - chromeH) / visibleCount - FUNNEL_ROW_GAP - ROW_LABEL_H - 4,
						),
					),
				)
			: BAR_MIN_H
	return { isGrouped, truncated, visibleCount, barH, hiddenCount: stageCount - visibleCount }
}
