import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr, Record as Rec } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { Message, type Model } from "./chart"
import { MeasureChartContainer } from "./chart-mounts"
import { ChartSpec, ChartTooltip, specCache, type TimeseriesAxisSpec } from "./chart-spec"
import { bucketTooltipBody } from "./bucket-tooltip"
import { plotFrame } from "./plot-frame"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { type RateBasis, SERIES_FALLBACK_COLOR, seriesColorTokens, seriesDefinitionsOf } from "./timeseries"
import { hiddenChartKeys, type TimeseriesLegendInputs, timeseriesLegend } from "./timeseries-legend"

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
	"var(--severity-info)",
	"var(--severity-error)",
	"var(--severity-warn)",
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
	/** Tooltip names by series key; the colour and legend still follow the key. */
	readonly seriesLabels?: Readonly<Record<string, string>> | undefined
	/** Report the plot's geometry (`Chart.Model.plot`) for an overlay the page draws beside the chart. */
	readonly reportPlot?: boolean
}

const tooltipBody = (
	h: HtmlBuilder<Message>,
	tooltip: ChartTooltip,
	portal: Attribute<Message>,
): Option.Option<Html> =>
	ChartTooltip.match(tooltip, {
		Bucket: (bucket) => Option.some(bucketTooltipBody(h, bucket, portal)),
		PieSlice: () => Option.none(),
		NumericBin: () => Option.none(),
		CategoricalBin: () => Option.none(),
		HeatmapSlot: () => Option.none(),
	})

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
		...(inputs.rateBasis === undefined ? undefined : { rateBasis: inputs.rateBasis }),
		timeZone: inputs.timeZone ?? null,
		nowMs: inputs.nowMs,
		containerWidth: model.containerWidth,
		gradientPrefix: `qbArea-${inputs.chartId}`,
		showTooltip: inputs.showTooltip ?? true,
		...(inputs.mark === undefined ? undefined : { mark: inputs.mark }),
		...(inputs.stacked === undefined ? undefined : { stacked: inputs.stacked }),
		...(inputs.curveType === undefined ? undefined : { curve: inputs.curveType }),
		...(inputs.showPoints === undefined ? undefined : { showPoints: inputs.showPoints }),
		...(inputs.axis === undefined ? undefined : { axis: inputs.axis }),
		...(inputs.seriesLabels === undefined ? undefined : { seriesLabels: inputs.seriesLabels }),
	})
	return { legend, spec }
}

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, AreaChartInputs>(
	(model, inputs, h) => {
		const parts = areaChartParts(model, inputs)
		const legend = timeseriesLegend(h, model, parts.legend)
		return h.div(
			[h.Class(cn("h-full w-full", inputs.className)), h.OnMount(MeasureChartContainer())],
			[
				plotFrame(h, {
					chartId: inputs.chartId,
					className: "h-full w-full",
					ariaLabel: "Time series",
					spec: parts.spec,
					reportPlot: inputs.reportPlot,
					// A hoisted legend renders nothing here, but the plot frame still gets an element.
					legend,
					legendPlacement: inputs.legend === "right" ? "right" : "bottom",
					tooltipBody: (portal) =>
						Option.flatMap(model.tooltip, (tooltip) => tooltipBody(h, tooltip, portal)),
				}),
			],
		)
	},
)
