import { Array as Arr, Option, Record as Rec } from "effect"
import type { Model } from "./chart"
import { type ChartHostName } from "./chart-mounts"
import {
	focusedChartKey,
	hiddenChartKeys,
	type SeriesMark,
	type TimeseriesLegendInputs,
} from "./timeseries-legend"
import { bucketTimeseries, MAX_BAR_SERIES } from "./series/bucket-series"
import { ChartSpec, rowsCache, specCache, type TimeseriesAxisSpec } from "./chart-spec"
import { muteColor } from "./oklch"
import { resolveColor, type ThemeColors } from "./theme-colors"
import {
	hoistedSeries,
	type RateBasis,
	SERIES_FALLBACK_COLOR,
	seriesColorTokens,
	seriesDefinitionsOf,
} from "./timeseries"

// The query-builder bar chart: the long tail folded into "Other", and its
// legend; the definition is `definitions/bar.ts`.

/** The tokens the bar series can resolve to; a page reads them with `ResolveThemeColors`. */
export const BAR_CHART_TOKENS = [
	"var(--chart-1)",
	"var(--chart-2)",
	"var(--chart-3)",
	"var(--chart-4)",
	"var(--chart-5)",
	"var(--severity-trace)",
	"var(--severity-debug)",
	"var(--severity-info)",
	"var(--severity-warn)",
	"var(--severity-error)",
	"var(--severity-fatal)",
	"var(--muted-foreground)",
	"--card",
	"--border",
	"--background",
	"--foreground",
]

export interface BarChartInputs {
	readonly chartId: string
	readonly data: ReadonlyArray<Readonly<Record<string, string | number | boolean>>>
	readonly theme: ThemeColors
	readonly unit?: string | undefined
	/** `per_second` for PromQL, whose rates are already per second; absent is the query builder's per bucket. */
	readonly rateBasis?: RateBasis | undefined
	readonly timeZone?: string | undefined
	/** The clock the in-flight tail is judged against. */
	readonly nowMs: number
	readonly stacked?: boolean | undefined
	readonly className?: string | undefined
	readonly showTooltip?: boolean | undefined
	readonly axis?: TimeseriesAxisSpec | undefined
	readonly legend?: "hidden" | "visible" | "right" | "top" | undefined
	readonly legendClickAction?: "hide" | "isolate" | undefined
	readonly seriesStats?: boolean | undefined
	/** Report the plot's geometry (`Chart.Model.plot`) for an overlay the page draws beside the chart. */
	readonly reportPlot?: boolean | undefined
	/** Room above the plot for marker labels (`ChartSpec.QueryBuilderBar.marginTop`). */
	readonly marginTop?: number | undefined
	/** A mark beside each series' name in the compact legend, by the series' label. */
	readonly seriesMarks?: Readonly<Record<string, SeriesMark>> | undefined
	/** Optional compact secondary text beside each series' name (e.g. share "%"). */
	readonly seriesSecondary?: Readonly<Record<string, string>> | undefined
	/** Label shown in the tooltip heading for partial/in-flight buckets (defaults to "so far"). */
	readonly partialBadge?: string | undefined
	/** Optional benchmark value shown as a delta line in the tooltip summary (e.g. daily average). */
	readonly referenceAvg?: number | undefined
	/** A named chart host that draws only this chart (`"bar"`); the full host when absent. */
	readonly host?: ChartHostName | undefined
}

type Row = Readonly<Record<string, string | number | boolean>>

/** Past `MAX_BAR_SERIES`, the last key is the generated aggregate in both legends. */
const barData = rowsCache((data: ReadonlyArray<Row>) => {
	const seriesKeys = [
		...new Set(
			Arr.flatMap(data, (row) =>
				Arr.filter(Rec.keys(row), (key) => key !== "bucket" && key !== "partial"),
			),
		),
	]
	if (seriesKeys.length <= MAX_BAR_SERIES) return { rows: data, otherKey: undefined }
	const { rows, keys } = bucketTimeseries(data, seriesKeys, MAX_BAR_SERIES)
	return {
		rows: Arr.map(rows, (row, index) =>
			data[index]?.partial === true ? { ...row, partial: true } : row,
		),
		otherKey: keys.at(-1),
	}
})

export const bucketBarSeries = (data: ReadonlyArray<Row>): ReadonlyArray<Row> => barData(data).rows

export const hoistedBarSeries = (data: ReadonlyArray<Row>, theme: ThemeColors) => {
	const { rows, otherKey } = barData(data)
	return Arr.map(hoistedSeries(rows, theme), (item) =>
		item.label === otherKey ? { ...item, color: resolveColor(theme, "--muted-foreground") } : item,
	)
}

const barSpec = specCache(
	(data: ReadonlyArray<Row>, rest: Omit<Parameters<typeof ChartSpec.QueryBuilderBar>[0], "data">) =>
		ChartSpec.QueryBuilderBar({ data, ...rest }),
)

/** The series, legend inputs and spec the inputs draw; shared with the Effect UI port. */
export const barChartParts = (model: Model, inputs: BarChartInputs) => {
	const { rows: data, otherKey } = barData(inputs.data)
	const { definitions } = seriesDefinitionsOf(data)
	const tokens = seriesColorTokens(definitions)
	const otherColor = muteColor(
		resolveColor(inputs.theme, "--muted-foreground"),
		resolveColor(inputs.theme, "--card"),
		0.52,
	)
	const colors = Rec.fromEntries(
		Arr.map(definitions, (definition) => [
			definition.chartKey,
			definition.rawKey === otherKey
				? otherColor
				: resolveColor(
						inputs.theme,
						tokens.get(definition.chartKey) ?? SERIES_FALLBACK_COLOR,
						SERIES_FALLBACK_COLOR,
					),
		]),
	)
	const series = Arr.map(definitions, (definition) => ({
		key: definition.chartKey,
		label: definition.rawKey,
		color: colors[definition.chartKey] ?? SERIES_FALLBACK_COLOR,
		mark: inputs.seriesMarks?.[definition.rawKey],
		secondary: inputs.seriesSecondary?.[definition.rawKey],
	}))
	const hidden = hiddenChartKeys(model.hiddenKeys, definitions)
	const focusedKey = focusedChartKey(model, definitions)
	const foreground = resolveColor(inputs.theme, "--foreground", "")
	const border = resolveColor(inputs.theme, "--border", "")
	const background = resolveColor(inputs.theme, "--background", "")
	const hasChrome = foreground !== "" || border !== "" || background !== ""
	const spec = barSpec(data, {
		colors,
		fallbackColor: SERIES_FALLBACK_COLOR,
		...(hasChrome
			? {
					chrome: {
						border: border || SERIES_FALLBACK_COLOR,
						background: background || SERIES_FALLBACK_COLOR,
						...(foreground === "" ? undefined : { foreground }),
					},
				}
			: undefined),
		...(focusedKey === null ? undefined : { focusedKey }),
		...Option.match(Option.fromUndefinedOr(inputs.partialBadge), {
			onNone: () => undefined,
			onSome: (partialBadge) => ({ partialBadge }),
		}),
		...Option.match(Option.fromUndefinedOr(inputs.referenceAvg), {
			onNone: () => undefined,
			onSome: (referenceAvg) => ({ referenceAvg }),
		}),
		unit: inputs.unit ?? null,
		...Option.match(Option.fromUndefinedOr(inputs.rateBasis), {
			onNone: () => undefined,
			onSome: (rateBasis) => ({ rateBasis }),
		}),
		timeZone: inputs.timeZone ?? null,
		nowMs: inputs.nowMs,
		stacked: inputs.stacked ?? false,
		showTooltip: inputs.showTooltip ?? true,
		...(hidden.length === 0 ? undefined : { hidden }),
		...Option.match(Option.fromUndefinedOr(inputs.axis), {
			onNone: () => undefined,
			onSome: (axis) => ({ axis }),
		}),
		...Option.match(Option.fromUndefinedOr(inputs.marginTop), {
			onNone: () => undefined,
			onSome: (marginTop) => ({ marginTop }),
		}),
	})
	const legend: TimeseriesLegendInputs = {
		series,
		data,
		definitions,
		unit: inputs.unit,
		rateBasis: inputs.rateBasis ?? "per_bucket",
		nowMs: inputs.nowMs,
		legend: inputs.legend,
		seriesStats: inputs.seriesStats === true,
		clickAction: inputs.legendClickAction,
	}
	return { legend, spec }
}
