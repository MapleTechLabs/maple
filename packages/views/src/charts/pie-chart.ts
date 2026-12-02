import {
	bucketCategorical,
	MAX_CATEGORICAL,
	OTHER_COLOR,
	OTHER_LABEL,
	type CategoricalRow,
} from "./series/bucket-series"
import { cellText } from "./series/breakdown-rows"
import { EMPTY_VALUE, formatNumber, formatPercent, formatValueByUnit } from "@maple/ui/lib/format"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import type { Message, Model } from "./chart"
import { ChartSpec, ChartTooltip, type PieSliceRow } from "./chart-spec"
import { MeasureChartContainer } from "./foldkit/chart-mounts"
import { plotFrame } from "./foldkit/plot-frame"
import { type PlotLegendSeries } from "./plot-legend"
import { statsLegend } from "./foldkit/plot-legend"
import { legendRow } from "./foldkit/plot-legend"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { typography } from "../ui/typography"
import { chartNoData } from "../ui/chart-frame"
import { hstack, vstack } from "../ui/stack"

// The query-builder pie chart's view. The definition is `buildPie` in ./definitions/pie.ts.

export interface PieChartInputs {
	readonly chartId: string
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly theme: ThemeColors
	readonly className?: string
	readonly legend?: "visible" | "hidden" | "right"
	readonly tooltip?: "visible" | "hidden"
	readonly unit?: string
	readonly donut?: boolean
	readonly innerRadius?: number
	readonly showLabels?: boolean
	readonly showPercent?: boolean
}

const TABLE_LEGEND_RATIO = 0.45
const TABLE_FIXED_W = 116
const TABLE_LEGEND_MIN_W = TABLE_FIXED_W + 52
const TABLE_LEGEND_MAX_W = 240
const TABLE_MIN_PIE_W = 120
const CHIP_STRIP_CLASS = "max-h-[50px] justify-center overflow-hidden"
const SLICE_FALLBACK = "#a1a1aa"
const LEGEND_LABEL = "Share by category"

const asFiniteNumber = (value: unknown): number => {
	const parsed = typeof value === "number" ? value : Number(value)
	return Number.isFinite(parsed) ? parsed : 0
}

const pickValueField = (rows: ReadonlyArray<Record<string, unknown>>): string => {
	const first = rows[0]
	if (first === undefined) return "value"
	return Option.getOrElse(
		Arr.findFirst(Rec.keys(first), (key) => key !== "name" && typeof first[key] === "number"),
		() => "value",
	)
}

const fmtValue = (value: number, unit: string | undefined): string =>
	unit ? formatValueByUnit(value, unit) : formatNumber(value)

const clamp = (value: number, lo: number, hi: number): number =>
	Number.isFinite(value) ? Math.max(lo, Math.min(hi, value)) : lo

/** The `rows`/`colorTokens`/`total` memo: parsed, positive, long tail bucketed into "Other". */
const pieRowsOf = (source: ReadonlyArray<Record<string, unknown>>) => {
	const valueField = pickValueField(source)
	const parsed: CategoricalRow[] = Arr.filter(
		Arr.map(source, (row) => {
			const raw = Str.trim(cellText(row.name))
			return { name: raw === "" ? "(no value)" : raw, value: asFiniteNumber(row[valueField]) }
		}),
		(row) => row.value > 0,
	)
	const rows = bucketCategorical(parsed, MAX_CATEGORICAL)
	const total = Arr.reduce(rows, 0, (sum, row) => sum + row.value)
	const byName = resolveSeriesColors(
		Arr.filter(
			Arr.map(rows, (row) => row.name),
			(name) => name !== OTHER_LABEL,
		),
	)
	const colorTokens = new Map(
		Arr.map(rows, (row) => [
			row.name,
			row.name === OTHER_LABEL ? OTHER_COLOR : (byName.get(row.name) ?? OTHER_COLOR),
		]),
	)
	return { rows, colorTokens, total }
}

/** Every token the pie reads, for `ResolveThemeColors`. */
export const pieChartTokens = (data: ReadonlyArray<Record<string, unknown>>): ReadonlyArray<string> => [
	"--background",
	...pieRowsOf(data).colorTokens.values(),
]

const tooltipBody = (
	h: HtmlBuilder<Message>,
	tooltip: ChartTooltip,
	unit: string | undefined,
	portal: Attribute<Message>,
): Option.Option<Html> =>
	ChartTooltip.match(tooltip, {
		PieSlice: (slice) =>
			Option.some(
				typography(
					h,
					{ size: "2xs", as: "div", className: "whitespace-nowrap", attributes: [portal] },
					[
						hstack(h, { gap: "1.5", align: "center", className: "font-medium text-foreground" }, [
							h.span([
								h.Class("size-2 rounded-xs"),
								h.Style({ "background-color": slice.color }),
							]),
							h.span([], [slice.name]),
							...((slice.collapsedCount ?? 0) > 0
								? [
										typography(h, { tone: "muted", weight: "normal" }, [
											`(${slice.collapsedCount} categories)`,
										]),
									]
								: []),
						]),
						h.div(
							[h.Class("mt-0.5 text-muted-foreground tabular-nums")],
							[
								typography(h, { tone: "soft" }, [fmtValue(slice.value, unit)]),
								h.span([h.Class("px-1 text-foreground-subtle")], ["·"]),
								h.span([], [formatPercent(slice.fraction)]),
							],
						),
					],
				),
			),
		NumericBin: () => Option.none(),
		CategoricalBin: () => Option.none(),
		HeatmapSlot: () => Option.none(),
		Bucket: () => Option.none(),
	})

const PLOT_INSET = 8
const CENTER_TOTAL_MIN_INNER_R = 18

/** `resolveInnerRadius` for a donut (definitions/pie.ts, kept out of the view's imports). */
const holeRadiusOf = (outerRadius: number, innerRadius: number | undefined): number =>
	Math.max(8, Math.min(outerRadius - 6, innerRadius ?? outerRadius * 0.58))

/** `fmtCenterTotal`: small integers spelled out, the rest formatted like the slices. */
const fmtCenterTotal = (value: number, unit: string | undefined): string =>
	(unit === undefined || unit === "") && Number.isInteger(value) && Math.abs(value) < 10_000
		? value.toLocaleString("en-US")
		: fmtValue(value, unit)

/** Where and how large the donut's total sits: in the hole once the plot rect is known and the hole holds it. */
export const donutCenterOf = (
	model: Model,
	total: number,
	unit: string | undefined,
	innerRadius: number | undefined,
): Option.Option<Readonly<{ left: number; top: number; holeRadius: number; text: string }>> =>
	Option.flatMap(model.plot, (rect) => {
		const holeRadius = holeRadiusOf(Math.min(rect.width, rect.height) / 2 - PLOT_INSET, innerRadius)
		return holeRadius <= CENTER_TOTAL_MIN_INNER_R
			? Option.none()
			: Option.some({
					left: rect.x + rect.width / 2,
					top: rect.y + rect.height / 2,
					holeRadius,
					text: fmtCenterTotal(total, unit),
				})
	})

/** `DonutCenterTotal`: the total in the hole once the plot rect is known and the hole holds it. */
const donutCenterTotal = (
	h: HtmlBuilder<Message>,
	model: Model,
	total: number,
	unit: string | undefined,
	innerRadius: number | undefined,
): Html =>
	Option.match(donutCenterOf(model, total, unit, innerRadius), {
		onNone: () => h.empty,
		onSome: ({ left, top, holeRadius, text }) =>
			vstack(
				h,
				{
					align: "center",
					className: "absolute -translate-x-1/2 -translate-y-1/2 leading-none",
					attributes: [h.Style({ left: `${left}px`, top: `${top}px` })],
				},
				[
					typography(
						h,
						{
							tone: "foreground",
							weight: "semibold",
							numeric: true,
							attributes: [
								h.Style({
									"font-size": `${Math.min(22, holeRadius * 0.6)}px`,
									"letter-spacing": "-0.02em",
								}),
							],
						},
						[text],
					),
					h.span(
						[
							h.Class("pt-1 text-muted-foreground uppercase"),
							h.Style({
								"font-size": `${Math.min(10, holeRadius * 0.28)}px`,
								"letter-spacing": "0.04em",
							}),
						],
						["total"],
					),
				],
			),
	})

/** Everything the pie view draws from: the rows, the legend's layout and series, and the spec. */
export const pieViewModel = (model: Model, inputs: PieChartInputs) => {
	const { rows, colorTokens, total } = pieRowsOf(inputs.data)
	const { unit } = inputs
	const background = resolveColor(inputs.theme, "--background")
	const pieRows: ReadonlyArray<PieSliceRow> = Arr.map(rows, (row) => ({
		...row,
		color: resolveColor(inputs.theme, colorTokens.get(row.name) ?? OTHER_COLOR, SLICE_FALLBACK),
	}))
	const isEmpty = rows.length === 0 || total <= 0
	const showLegend = inputs.legend !== "hidden"
	const tableLegendW = clamp(
		Math.round(model.containerWidth * TABLE_LEGEND_RATIO),
		TABLE_LEGEND_MIN_W,
		TABLE_LEGEND_MAX_W,
	)
	const tableLegend =
		showLegend && inputs.legend === "right" && model.containerWidth - tableLegendW >= TABLE_MIN_PIE_W
	const chipLegend = showLegend && !tableLegend
	const series: ReadonlyArray<PlotLegendSeries> = Arr.map(pieRows, (row) => ({
		key: row.name,
		label: (row.collapsedCount ?? 0) > 0 ? `${row.name} +${row.collapsedCount}` : row.name,
		color: row.color,
		// Figures only in the side table: the bottom chips are a colour key.
		value: tableLegend ? fmtValue(row.value, unit) : undefined,
		secondary: tableLegend ? (total > 0 ? formatPercent(row.value / total) : EMPTY_VALUE) : undefined,
	}))
	const legendState = {
		series,
		highlighted: model.highlightedKey,
		active: model.activeKey,
		label: LEGEND_LABEL,
	}
	const spec = ChartSpec.Pie({
		rows: pieRows,
		activeName: Option.getOrNull(model.activeKey),
		highlighted: Option.getOrNull(model.highlightedKey),
		background,
		donut: inputs.donut === true,
		innerRadius: inputs.innerRadius ?? null,
		showLabels: inputs.showLabels ?? false,
		showPercent: inputs.showPercent ?? true,
		unit: unit ?? null,
		showTooltip: inputs.tooltip !== "hidden",
	})
	return { isEmpty, total, tableLegend, chipLegend, tableLegendW, legendState, spec }
}

/** A slice's value: the unit's format, else a plain number. */
export const pieValueLabel = fmtValue

export const PIE_LEGEND_LABEL = LEGEND_LABEL
export const PIE_CHIP_STRIP_CLASS = CHIP_STRIP_CLASS

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, PieChartInputs>(
	(model, inputs, h) => {
		const { unit } = inputs
		const { isEmpty, total, tableLegend, chipLegend, tableLegendW, legendState, spec } = pieViewModel(
			model,
			inputs,
		)

		if (isEmpty) {
			return chartNoData(h, {
				className: inputs.className,
				attributes: [h.OnMount(MeasureChartContainer())],
			})
		}

		const statsTable = h.div(
			[h.Style({ width: `${tableLegendW}px`, "max-width": "100%" })],
			Option.toArray(statsLegend(h, legendState)),
		)
		const legend = tableLegend
			? statsTable
			: chipLegend
				? legendRow(h, legendState, CHIP_STRIP_CLASS)
				: undefined

		return h.div(
			[
				h.Class(cn("flex h-full w-full flex-col select-none", inputs.className)),
				h.OnMount(MeasureChartContainer()),
			],
			[
				plotFrame(h, {
					chartId: inputs.chartId,
					className: "min-h-12 min-w-0 flex-1",
					ariaLabel: LEGEND_LABEL,
					spec,
					legend,
					legendPlacement: tableLegend ? "right" : "bottom",
					...(inputs.donut === true
						? {
								reportPlot: true,
								overlay: donutCenterTotal(h, model, total, unit, inputs.innerRadius),
							}
						: undefined),
					tooltipBody: (portal) =>
						Option.flatMap(model.tooltip, (tooltip) => tooltipBody(h, tooltip, unit, portal)),
				}),
			],
		)
	},
)
