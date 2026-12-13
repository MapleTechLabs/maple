import * as Num from "effect/Number"
import { floor } from "@maple/math"
import type { FunnelChartInputs } from "./funnel-chart"
import { type Step } from "./funnel-dropoff-steps"

// `FunnelDropoffChart`. The hovered column is the chart Model's `activeKey` (its index).

const STEP_MIN_W = 76
export const DROPOFF_TIP_W = 264
export const DROPOFF_LOST_CLASS = "border border-dashed border-border bg-foreground/[0.025]"
export const DROPOFF_STEP_GAP = 14
const PILL_TIME_MIN_W = 150
const PILL_LOSS_MIN_W = 104

export type ColumnContext = Readonly<{
	steps: ReadonlyArray<Step>
	visible: ReadonlyArray<Step>
	hover: number | null
	isGrouped: boolean
	showPercent: boolean
	pillTime: boolean
	pillLoss: boolean
	unit: string | undefined
}>

/** The steps that fit the measured width, the hovered pair and the tooltip's left edge. */
export const dropoffLayout = (
	steps: ReadonlyArray<Step>,
	isGrouped: boolean,
	width: number,
	hover: number | null,
	inputs: Pick<FunnelChartInputs, "showStepPercent" | "unit">,
) => {
	const showPercent = inputs.showStepPercent !== false
	const maxSteps =
		width > 0
			? Num.ReducerMax.combine(
					1,
					floor(
						Num.divideUnsafe(
							Num.sum(width, DROPOFF_STEP_GAP),
							Num.sum(STEP_MIN_W, DROPOFF_STEP_GAP),
						),
					),
				)
			: steps.length
	const visible = steps.slice(0, maxSteps)
	const hovered = hover !== null && hover > 0 ? visible[hover] : undefined
	const hoveredPrev = hover !== null && hover > 0 ? visible[Num.decrement(hover)] : undefined
	const columnW =
		width > 0
			? Num.divideUnsafe(
					Num.subtract(width, Num.multiply(DROPOFF_STEP_GAP, Num.decrement(visible.length))),
					visible.length,
				)
			: 0
	const hoverLeft = hover === null ? 0 : Num.multiply(hover, Num.sum(columnW, DROPOFF_STEP_GAP))
	const tipLeft =
		hover === null
			? 0
			: Num.sum(Num.sum(Num.sum(hoverLeft, columnW), 8), DROPOFF_TIP_W) <= width
				? Num.sum(Num.sum(hoverLeft, columnW), 8)
				: Num.ReducerMax.combine(0, Num.subtract(Num.subtract(hoverLeft, DROPOFF_TIP_W), 8))
	const ctx: ColumnContext = {
		steps,
		visible,
		hover,
		isGrouped,
		showPercent,
		pillTime: columnW === 0 || columnW >= PILL_TIME_MIN_W,
		pillLoss: columnW === 0 || columnW >= PILL_LOSS_MIN_W,
		unit: inputs.unit,
	}
	return { visible, hidden: Num.subtract(steps.length, visible.length), hovered, hoveredPrev, tipLeft, ctx }
}
