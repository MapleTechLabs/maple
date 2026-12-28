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
/** Past this a chosen width is widened instead: thinner bars than a pixel read as nothing. */
const MAX_BIN_COUNT = 200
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

/** Raw observations into equal-width bins: `bucketCount` of them, or as many as a chosen width needs. */
const numericBins = (
	source: ReadonlyArray<Record<string, unknown>>,
	bucketCount: number,
	bucketWidth: number | undefined,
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
	const chosenWidth = bucketWidth !== undefined && bucketWidth > 0 ? bucketWidth : undefined
	const binCount =
		chosenWidth === undefined
			? bucketCount
			: Num.ReducerMin.combine(
					MAX_BIN_COUNT,
					Num.increment(Math.floor(Num.divideUnsafe(span, chosenWidth))),
				)
	const evenWidth = span > 0 ? Num.divideUnsafe(span, binCount) : (chosenWidth ?? 1)
	const width = chosenWidth === undefined ? evenWidth : Num.ReducerMax.combine(chosenWidth, evenWidth)
	const counts = new Map<number, number>()
	for (const value of values) {
		const index = Num.ReducerMin.combine(
			Math.floor(Num.divideUnsafe(Num.subtract(value, min), width)),
			Num.decrement(binCount),
		)
		counts.set(index, Num.increment(counts.get(index) ?? 0))
	}
	return Array.from({ length: binCount }, (_, index) => {
		const lower = Num.sum(min, Num.multiply(index, width))
		return { x1: lower, x2: Num.sum(lower, width), value: counts.get(index) ?? 0 }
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
