import { TOOL_PERCENTILES } from "@maple/web-data/lib/tool-analytics"
import type { ChartSpec } from "@maple/views/charts/chart-spec"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { Array as Arr, String as Str } from "effect"
import type { ToolPercentile } from "./model"

/** The tokens a tool chart reads off the theme. */
export const TOOL_CHART_TOKENS = [
	"--primary",
	"--color-severity-error",
	"--muted-foreground",
	"--border",
	"--background",
]

type ToolSeriesSpec = Extract<ChartSpec, { readonly _tag: "ToolSeries" }>

/** What a tool plot draws: its rows, its lines and their format, at a fixed height. */
export type ToolPlotInputs = Readonly<{
	chartId: string
	ariaLabel: string
	height: number
	rows: ToolSeriesSpec["rows"]
	series: ReadonlyArray<Readonly<{ key: string; label: string; token: string }>>
	format: ToolSeriesSpec["format"]
	tickCount: number | null
	marginTop: number
	theme: ThemeColors
	timeZone: string
}>

/** The three percentiles, the picked one in the primary and p95 in the error tone. */
export const durationSeries = (percentile: ToolPercentile): ToolPlotInputs["series"] =>
	Arr.map(TOOL_PERCENTILES, (key) => ({
		key,
		label: Str.toUpperCase(key),
		token:
			key === percentile
				? "--primary"
				: key === "p95"
					? "--color-severity-error"
					: "--muted-foreground",
	}))
