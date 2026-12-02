import type { ChartSpec } from "./chart-spec"

// The inputs of the throughput, error rate and latency charts; `kit/charts/FixedMetricChart`
// draws them, with the legend and overlay as its own slots.

export interface FixedMetricChartInputs {
	readonly chartId: string
	readonly ariaLabel: string
	readonly spec: Extract<ChartSpec, { readonly _tag: "FixedMetric" }>
	readonly className?: string
	readonly reportPlot?: boolean
}
