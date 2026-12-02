import type { SequentialScaleType } from "./sequential-domain"

// The heatmap legend: five stepped swatches with values read back through the ramp, a marker at the
// hovered value, and insets that line the bar up with the plot's columns.

export type HeatmapLegendInputs = Readonly<{
	domain: readonly [number, number]
	span: number
	scaleType: SequentialScaleType
	colorAt: (value: number) => string
	unit: string | undefined
	hovered: number | null
	insetLeft: number
	insetRight: number
}>
