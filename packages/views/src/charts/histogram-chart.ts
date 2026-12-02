import { cellText } from "./series/breakdown-rows"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { Option, Array as Arr, Record as Rec } from "effect"
import { Submodel } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { bucketTooltipBody } from "./foldkit/bucket-tooltip"
import type { Message, Model } from "./chart"
import { type CategoricalBin, ChartSpec, ChartTooltip, type NumericBin } from "./chart-spec"
import { formatBound } from "./histogram-format"
import { plotFrame } from "./foldkit/plot-frame"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { chartNoData } from "../ui/chart-frame"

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

const asFiniteNumber = (value: unknown): number => {
	const parsed = typeof value === "number" ? value : Number(value)
	return Number.isFinite(parsed) ? parsed : 0
}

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
	const min = Math.min(...values)
	const max = Math.max(...values)
	const span = max - min
	const width = binWidth ?? (span > 0 ? span / binCount : 1)
	const safeWidth = width > 0 ? width : 1
	const counts = new Map<number, number>()
	for (const value of values) {
		const index = Math.min(Math.floor((value - min) / safeWidth), binCount - 1)
		counts.set(index, (counts.get(index) ?? 0) + 1)
	}
	return Array.from({ length: binCount }, (_, index) => {
		const lower = min + index * safeWidth
		return { x1: lower, x2: lower + safeWidth, value: counts.get(index) ?? 0 }
	})
}

/** A count tooltip body, shared with the lab histogram: the bucket tooltip with one "Count" row. */
export const countTooltipBody = (
	h: HtmlBuilder<Message>,
	heading: string,
	count: number,
	color: string,
	portal: Attribute<Message>,
): Html =>
	bucketTooltipBody(
		h,
		{
			_tag: "Bucket",
			heading,
			rows: [{ label: "Count", color, dashed: false, value: formatNumber(count) }],
		},
		portal,
	)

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

const histogramTooltipBody = (
	h: HtmlBuilder<Message>,
	tooltip: ChartTooltip,
	color: string,
	unit: string | undefined,
	portal: Attribute<Message>,
): Option.Option<Html> =>
	Option.map(histogramTooltipOf(tooltip, unit), ({ heading, count }) =>
		countTooltipBody(h, heading, count, color, portal),
	)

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

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, HistogramChartInputs>(
	(model, inputs, h) => {
		const { color, spec } = histogramSpecOf(inputs)
		return Option.match(spec, {
			onNone: () => chartNoData(h, { className: inputs.className }),
			onSome: (drawn) =>
				plotFrame(h, {
					chartId: inputs.chartId,
					className: inputs.className,
					ariaLabel: "Value distribution",
					spec: drawn,
					tooltipBody: (portal) =>
						Option.flatMap(model.tooltip, (tooltip) =>
							histogramTooltipBody(h, tooltip, color, inputs.unit, portal),
						),
				}),
		})
	},
)
