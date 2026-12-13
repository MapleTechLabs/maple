import { floor } from "@maple/math"
import { cellText } from "./series/breakdown-rows"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { Number as Num, Option, Array as Arr, Record as Rec } from "effect"
import { type CategoricalBin, ChartSpec, ChartTooltip, type NumericBin } from "./chart-spec"
import { formatBound } from "./histogram-format"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { asFiniteNumber } from "./timeseries-rows"

// The query-builder histogram's view. Definitions are in ./definitions/histogram.ts.

export interface HistogramChartInputs {
	readonly chartId: string
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly theme: ThemeColors
	readonly className?: string
	readonly tooltip?: "visible" | "hidden"
	readonly unit?: string
	readonly logScale?: boolean
	readonly logScaleY?: boolean
	readonly bucketCount?: number
	readonly bucketWidth?: number
}

const DEFAULT_BIN_COUNT = 30
export const HISTOGRAM_BAR_TOKEN = "--chart-1"

const isPrebucketed = (rows: ReadonlyArray<Record<string, unknown>>): boolean =>
	rows.length > 0 &&
	Arr.every(rows, (row) => typeof row.name === "string" && typeof row.value === "number") &&
	rows.length <= 200

const pickValueField = (rows: ReadonlyArray<Record<string, unknown>>): string => {
	const first = rows[0]
	if (first === undefined) return "value"
	return Option.getOrElse(
		Arr.findFirst(
			Rec.keys(first),
			(key) => key !== "name" && key !== "bucket" && typeof first[key] === "number",
		),
		() => "value",
	)
}

/** The `numeric` memo: raw observations into `binCount` equal-width bins. */
const numericBins = (
	source: ReadonlyArray<Record<string, unknown>>,
	binCount: number,
	binWidth: number | undefined,
): ReadonlyArray<NumericBin> => {
	const valueField = pickValueField(source)
	const values = Arr.filter(
		Arr.map(source, (row) => row[valueField]),
		(value): value is number => typeof value === "number" && Number.isFinite(value),
	)
	if (values.length === 0) return []
	const min = Num.ReducerMin.combineAll(values)
	const max = Num.ReducerMax.combineAll(values)
	const span = Num.subtract(max, min)
	const width = binWidth ?? (span > 0 ? Num.divideUnsafe(span, binCount) : 1)
	const safeWidth = width > 0 ? width : 1
	const counts = new Map<number, number>()
	for (const value of values) {
		const index = Num.ReducerMin.combine(
			floor(Num.divideUnsafe(Num.subtract(value, min), safeWidth)),
			Num.decrement(binCount),
		)
		counts.set(index, Num.increment(counts.get(index) ?? 0))
	}
	return Array.from({ length: binCount }, (_, index) => {
		const lower = Num.sum(min, Num.multiply(index, safeWidth))
		return { x1: lower, x2: Num.sum(lower, safeWidth), value: counts.get(index) ?? 0 }
	})
}

/** What a histogram tooltip shows: the bin's heading and its count. */
export const histogramTooltipOf = (
	tooltip: ChartTooltip,
	unit: string | undefined,
): Option.Option<Readonly<{ heading: string; count: number }>> =>
	ChartTooltip.match(tooltip, {
		NumericBin: (bin) =>
			Option.some({
				heading: `${formatBound(bin.x1, unit ?? null)} – ${formatBound(bin.x2, unit ?? null)}`,
				count: bin.value,
			}),
		CategoricalBin: (bin) => Option.some({ heading: bin.name, count: bin.value }),
		HeatmapSlot: () => Option.none(),
		PieSlice: () => Option.none(),
		Bucket: () => Option.none(),
	})

/** The bar colour and the spec the inputs draw, or `None` for no plottable data. */
export const histogramSpecOf = (
	inputs: HistogramChartInputs,
): Readonly<{ color: string; spec: Option.Option<ChartSpec> }> => {
	const source = inputs.data
	const binCount = inputs.bucketCount ?? DEFAULT_BIN_COUNT
	const useLogY = inputs.logScaleY ?? inputs.logScale ?? false
	const showTooltip = inputs.tooltip !== "hidden"
	const color = resolveColor(inputs.theme, HISTOGRAM_BAR_TOKEN)
	if (isPrebucketed(source)) {
		const bins: ReadonlyArray<CategoricalBin> = Arr.map(source, (row) => ({
			name: cellText(row.name, EMPTY_VALUE),
			value: asFiniteNumber(row.value),
		}))
		return {
			color,
			spec: Option.some(ChartSpec.CategoricalHistogram({ bins, color, useLogY, showTooltip })),
		}
	}
	const bins = numericBins(source, binCount, inputs.bucketWidth)
	return {
		color,
		spec:
			bins.length > 0
				? Option.some(
						ChartSpec.NumericHistogram({
							bins,
							color,
							unit: inputs.unit ?? null,
							useLogY,
							showTooltip,
						}),
					)
				: Option.none(),
	}
}
