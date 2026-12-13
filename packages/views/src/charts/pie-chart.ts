import { abs } from "@maple/math"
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
import { Number as Num, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import type { Model } from "./chart"
import { ChartSpec, type PieSliceRow } from "./chart-spec"
import { type PlotLegendSeries } from "./plot-legend"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { asFiniteNumber } from "./timeseries-rows"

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
const TABLE_LEGEND_MIN_W = Num.sum(TABLE_FIXED_W, 52)
const TABLE_LEGEND_MAX_W = 240
const TABLE_MIN_PIE_W = 120
const CHIP_STRIP_CLASS = "max-h-[50px] justify-center overflow-hidden"
const SLICE_FALLBACK = "#a1a1aa"
const LEGEND_LABEL = "Share by category"

const pickValueField = (rows: ReadonlyArray<Record<string, unknown>>): string => {
	const first = rows[0]
	if (first === undefined) return "value"
	return Option.getOrElse(
		Arr.findFirst(Rec.keys(first), (key) => key !== "name" && typeof first[key] === "number"),
		() => "value",
	)
}

export const fmtValue = (value: number, unit: string | undefined): string =>
	unit ? formatValueByUnit(value, unit) : formatNumber(value)

const clamp = (value: number, lo: number, hi: number): number =>
	Number.isFinite(value) ? Num.ReducerMax.combine(lo, Num.ReducerMin.combine(hi, value)) : lo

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
	const total = Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.value))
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

const PLOT_INSET = 8
const CENTER_TOTAL_MIN_INNER_R = 18

/** `resolveInnerRadius` for a donut (definitions/pie.ts, kept out of the view's imports). */
const holeRadiusOf = (outerRadius: number, innerRadius: number | undefined): number =>
	Num.ReducerMax.combine(
		8,
		Num.ReducerMin.combine(Num.subtract(outerRadius, 6), innerRadius ?? Num.multiply(outerRadius, 0.58)),
	)

/** `fmtCenterTotal`: small integers spelled out, the rest formatted like the slices. */
const fmtCenterTotal = (value: number, unit: string | undefined): string =>
	(unit === undefined || unit === "") && Number.isInteger(value) && abs(value) < 10_000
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
		const holeRadius = holeRadiusOf(
			Num.subtract(Num.divideUnsafe(Num.ReducerMin.combine(rect.width, rect.height), 2), PLOT_INSET),
			innerRadius,
		)
		return holeRadius <= CENTER_TOTAL_MIN_INNER_R
			? Option.none()
			: Option.some({
					left: Num.sum(rect.x, Num.divideUnsafe(rect.width, 2)),
					top: Num.sum(rect.y, Num.divideUnsafe(rect.height, 2)),
					holeRadius,
					text: fmtCenterTotal(total, unit),
				})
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
		Num.round(Num.multiply(model.containerWidth, TABLE_LEGEND_RATIO), 0),
		TABLE_LEGEND_MIN_W,
		TABLE_LEGEND_MAX_W,
	)
	const tableLegend =
		showLegend &&
		inputs.legend === "right" &&
		Num.subtract(model.containerWidth, tableLegendW) >= TABLE_MIN_PIE_W
	const chipLegend = showLegend && !tableLegend
	const series: ReadonlyArray<PlotLegendSeries> = Arr.map(pieRows, (row) => ({
		key: row.name,
		label: (row.collapsedCount ?? 0) > 0 ? `${row.name} +${row.collapsedCount}` : row.name,
		color: row.color,
		// Figures only in the side table: the bottom chips are a colour key.
		value: tableLegend ? fmtValue(row.value, unit) : undefined,
		secondary: tableLegend
			? total > 0
				? formatPercent(Num.divideUnsafe(row.value, total))
				: EMPTY_VALUE
			: undefined,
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

export const PIE_LEGEND_LABEL = LEGEND_LABEL
export const PIE_CHIP_STRIP_CLASS = CHIP_STRIP_CLASS
