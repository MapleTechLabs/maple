import { Array as Arr, Record as Rec, Option } from "effect"
import { type Model } from "./chart"
import { ChartSpec, specCache, type TimeseriesAxisSpec } from "./chart-spec"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { type RateBasis, SERIES_FALLBACK_COLOR, seriesColorTokens, seriesDefinitionsOf } from "./timeseries"
import { hiddenChartKeys, type TimeseriesLegendInputs } from "./timeseries-legend"

// The query-builder area chart with a hidden, bottom or right legend.
// TODO(legend): the hoisted header legend is not ported.

/** The tokens a chart's series and chrome can resolve to; a page reads them with `ResolveThemeColors`. */
export const AREA_CHART_TOKENS = [
	"--border",
	"--background",
	"var(--chart-1)",
	"var(--chart-p50)",
	"var(--chart-p95)",
	"var(--chart-p99)",
	"var(--severity-trace)",
	"var(--severity-debug)",
	"var(--severity-info)",
	"var(--severity-warn)",
	"var(--severity-error)",
	"var(--severity-fatal)",
	"var(--muted-foreground)",
]

export interface AreaChartInputs {
	readonly chartId: string
	readonly data: ReadonlyArray<Readonly<Record<string, string | number | boolean>>>
	readonly theme: ThemeColors
	readonly unit?: string | undefined
	/** `per_second` for PromQL, whose rates are already per second; absent is the query builder's per bucket. */
	readonly rateBasis?: RateBasis | undefined
	readonly timeZone?: string | undefined
	/** The clock the in-flight tail is judged against. */
	readonly nowMs: number
	readonly className?: string
	readonly showTooltip?: boolean
	/** `visible` under the plot, `right` beside it; otherwise the legend hoists (nothing here). */
	readonly legend?: "hidden" | "visible" | "right"
	/** Lines instead of bands. */
	readonly mark?: "area" | "line"
	readonly stacked?: boolean
	readonly curveType?: "linear" | "monotone"
	readonly showPoints?: boolean
	/** `seriesStats`: the visible legend is the Min/Max/Mean/Last table. */
	readonly seriesStats?: boolean
	/** Thresholds, log scale and soft bounds. */
	readonly axis?: TimeseriesAxisSpec | undefined
	/** Tooltip and legend names by series key; the colour and what a series hides by still follow the key. */
	readonly seriesLabels?: Readonly<Record<string, string>> | undefined
	/** Report the plot's geometry (`Chart.Model.plot`) for an overlay the page draws beside the chart. */
	readonly reportPlot?: boolean
}

const areaSpec = specCache(
	(data: AreaChartInputs["data"], rest: Omit<Parameters<typeof ChartSpec.QueryBuilderArea>[0], "data">) =>
		ChartSpec.QueryBuilderArea({ data, ...rest }),
)

/** The series, legend inputs and spec the inputs draw; shared with the Effect UI port. */
export const areaChartParts = (model: Model, inputs: AreaChartInputs) => {
	const { definitions } = seriesDefinitionsOf(inputs.data)
	const tokens = seriesColorTokens(definitions)
	const colors = Rec.fromEntries(
		Arr.map(definitions, (definition) => [
			definition.chartKey,
			resolveColor(
				inputs.theme,
				tokens.get(definition.chartKey) ?? SERIES_FALLBACK_COLOR,
				SERIES_FALLBACK_COLOR,
			),
		]),
	)
	const series = Arr.map(definitions, (definition) => ({
		key: definition.chartKey,
		label: definition.rawKey,
		name: inputs.seriesLabels?.[definition.rawKey],
		color: colors[definition.chartKey] ?? SERIES_FALLBACK_COLOR,
	}))
	const legend: TimeseriesLegendInputs = {
		series,
		data: inputs.data,
		definitions,
		unit: inputs.unit,
		rateBasis: inputs.rateBasis ?? "per_bucket",
		nowMs: inputs.nowMs,
		legend: inputs.legend,
		seriesStats: inputs.seriesStats === true,
	}
	const spec = areaSpec(inputs.data, {
		colors,
		hidden: hiddenChartKeys(model.hiddenKeys, definitions),
		fallbackColor: SERIES_FALLBACK_COLOR,
		chrome: {
			border: resolveColor(inputs.theme, "--border"),
			background: resolveColor(inputs.theme, "--background"),
		},
		unit: inputs.unit ?? null,
		...Option.match(Option.fromUndefinedOr(inputs.rateBasis), {
			onNone: () => undefined,
			onSome: (rateBasis) => ({ rateBasis }),
		}),
		timeZone: inputs.timeZone ?? null,
		nowMs: inputs.nowMs,
		containerWidth: model.containerWidth,
		gradientPrefix: `qbArea-${inputs.chartId}`,
		showTooltip: inputs.showTooltip ?? true,
		...Option.match(Option.fromUndefinedOr(inputs.mark), {
			onNone: () => undefined,
			onSome: (mark) => ({ mark }),
		}),
		...Option.match(Option.fromUndefinedOr(inputs.stacked), {
			onNone: () => undefined,
			onSome: (stacked) => ({ stacked }),
		}),
		...Option.match(Option.fromUndefinedOr(inputs.curveType), {
			onNone: () => undefined,
			onSome: (curveType) => ({ curve: curveType }),
		}),
		...Option.match(Option.fromUndefinedOr(inputs.showPoints), {
			onNone: () => undefined,
			onSome: (showPoints) => ({ showPoints }),
		}),
		...Option.match(Option.fromUndefinedOr(inputs.axis), {
			onNone: () => undefined,
			onSome: (axis) => ({ axis }),
		}),
		...Option.match(Option.fromUndefinedOr(inputs.seriesLabels), {
			onNone: () => undefined,
			onSome: (seriesLabels) => ({ seriesLabels }),
		}),
	})
	return { legend, spec }
}
