import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr, Record as Rec } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html } from "foldkit/html"
import type { Message, Model } from "./chart"
import { type ChartHostName, MeasureChartContainer } from "./chart-mounts"
import {
	hiddenChartKeys,
	type SeriesMark,
	type TimeseriesLegendInputs,
	timeseriesLegend,
} from "./timeseries-legend"
import { bucketTimeseries, MAX_BAR_SERIES, OTHER_LABEL } from "./series/bucket-series"
import { ChartSpec, ChartTooltip, rowsCache, specCache, type TimeseriesAxisSpec } from "./chart-spec"
import { bucketTooltipBody } from "./bucket-tooltip"
import { plotFrame } from "./plot-frame"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { type RateBasis, SERIES_FALLBACK_COLOR, seriesColorTokens, seriesDefinitionsOf } from "./timeseries"

// The query-builder bar chart: the long tail folded into "Other", and its
// legend; the definition is `definitions/bar.ts`.

/** The tokens the bar series can resolve to; a page reads them with `ResolveThemeColors`. */
export const BAR_CHART_TOKENS = [
	"var(--chart-1)",
	"var(--chart-2)",
	"var(--chart-3)",
	"var(--chart-4)",
	"var(--chart-5)",
	"var(--muted-foreground)",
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
	readonly legend?: "hidden" | "visible" | "right" | undefined
	readonly seriesStats?: boolean | undefined
	/** A mark beside each series' name in the compact legend, by the series' label. */
	readonly seriesMarks?: Readonly<Record<string, SeriesMark>> | undefined
	/** A named chart host that draws only this chart (`"bar"`); the full host when absent. */
	readonly host?: ChartHostName | undefined
}

type Row = Readonly<Record<string, string | number | boolean>>

/** `bucketBarSeries`: past `MAX_BAR_SERIES` the long tail folds into one "Other" series. */
export const bucketBarSeries = rowsCache((data: ReadonlyArray<Row>): ReadonlyArray<Row> => {
	const seriesKeys = [
		...new Set(
			Arr.flatMap(data, (row) =>
				Arr.filter(Rec.keys(row), (key) => key !== "bucket" && key !== "partial"),
			),
		),
	]
	if (seriesKeys.length <= MAX_BAR_SERIES) return data
	const { rows } = bucketTimeseries(data, seriesKeys, MAX_BAR_SERIES)
	return Arr.map(rows, (row, index) => (data[index]?.partial === true ? { ...row, partial: true } : row))
})

const barSpec = specCache(
	(data: ReadonlyArray<Row>, rest: Omit<Parameters<typeof ChartSpec.QueryBuilderBar>[0], "data">) =>
		ChartSpec.QueryBuilderBar({ data, ...rest }),
)

/** The series, legend inputs and spec the inputs draw; shared with the Effect UI port. */
export const barChartParts = (model: Model, inputs: BarChartInputs) => {
	const data = bucketBarSeries(inputs.data)
	const { definitions } = seriesDefinitionsOf(data)
	const tokens = seriesColorTokens(definitions)
	const otherColor = resolveColor(inputs.theme, "--muted-foreground")
	const colors = Rec.fromEntries(
		Arr.map(definitions, (definition) => [
			definition.chartKey,
			definition.rawKey === OTHER_LABEL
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
	}))
	const hidden = hiddenChartKeys(model.hiddenKeys, definitions)
	const spec = barSpec(data, {
		colors,
		fallbackColor: SERIES_FALLBACK_COLOR,
		unit: inputs.unit ?? null,
		...(inputs.rateBasis === undefined ? undefined : { rateBasis: inputs.rateBasis }),
		timeZone: inputs.timeZone ?? null,
		nowMs: inputs.nowMs,
		stacked: inputs.stacked ?? false,
		showTooltip: inputs.showTooltip ?? true,
		...(hidden.length === 0 ? undefined : { hidden }),
		...(inputs.axis === undefined ? undefined : { axis: inputs.axis }),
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
	}
	return { legend, spec }
}

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, BarChartInputs>(
	(model, inputs, h) => {
		const parts = barChartParts(model, inputs)
		const tooltipBody = (portal: Attribute<Message>): Option.Option<Html> =>
			Option.flatMap(model.tooltip, (tooltip) =>
				ChartTooltip.match(tooltip, {
					Bucket: (bucket) => Option.some(bucketTooltipBody(h, bucket, portal)),
					PieSlice: () => Option.none(),
					NumericBin: () => Option.none(),
					CategoricalBin: () => Option.none(),
					HeatmapSlot: () => Option.none(),
				}),
			)
		return h.div(
			[h.Class(cn("h-full w-full", inputs.className)), h.OnMount(MeasureChartContainer())],
			[
				plotFrame(h, {
					chartId: inputs.chartId,
					className: "h-full w-full",
					ariaLabel: "Time series",
					...(inputs.host === undefined ? undefined : { host: inputs.host }),
					spec: parts.spec,
					legend: timeseriesLegend(h, model, parts.legend),
					legendPlacement: inputs.legend === "right" ? "right" : "bottom",
					tooltipBody,
				}),
			],
		)
	},
)
