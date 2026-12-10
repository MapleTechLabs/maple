import type { ChartGuideLineStyle } from "@tanstack/charts"

/**
 * Horizontal grid lines at the y axis' ticks: delicate dotted hairlines matching `DivergingBarChart`
 * (2px dots on a 6px pitch at low opacity), so every chart shares one quiet reading rhythm.
 *
 * The style lands on each RULE, not on the `.ts-chart__grid` group, which keeps the
 * theme defaults.
 */
export const Y_GRID: ChartGuideLineStyle = {
	strokeOpacity: 0.14,
	strokeDasharray: "2 4",
}
