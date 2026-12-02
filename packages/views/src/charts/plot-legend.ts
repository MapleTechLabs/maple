import { Option } from "effect"

// The plot legend and its stats variant. Hover and click are Chart Messages; `active` and
// `highlighted` come from the chart Model.

export interface PlotLegendSeries {
	readonly key: string
	readonly label: string
	readonly color: string
	readonly dashed?: boolean
	readonly value?: string | undefined
	readonly secondary?: string | undefined
}

export interface PlotLegendState {
	readonly series: ReadonlyArray<PlotLegendSeries>
	readonly highlighted: Option.Option<string>
	readonly active: Option.Option<string>
	readonly label: string
}
