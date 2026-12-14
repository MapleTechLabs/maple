import { Schema } from "effect"
import { ChartRuntime } from "./chart-runtime"
import { ThemeColors } from "./theme-colors"

// What a page with charts keeps beside its data: the chart library's load state and the theme
// colours its canvases draw with. A page spreads these fields into its Model.

/** The Model fields: `chartRuntime` starts `Loading`, `themeColors` starts `null`. */
export const ChartEnvFields = {
	chartRuntime: ChartRuntime,
	themeColors: Schema.NullOr(ThemeColors),
}
