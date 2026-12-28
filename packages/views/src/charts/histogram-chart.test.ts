import { Array as Arr, Option } from "effect"
import { assert, it } from "vitest"
import { type HistogramChartInputs, histogramSpecOf } from "./histogram-chart"
import { formatBound } from "./histogram-format"

const binsOf = (values: ReadonlyArray<number>, inputs: Partial<HistogramChartInputs> = {}) => {
	const { spec } = histogramSpecOf({
		chartId: "histogram",
		data: Arr.map(values, (value) => ({ value })),
		theme: {},
		...inputs,
	})
	return Option.match(spec, {
		onNone: () => [],
		onSome: (drawn) => (drawn._tag === "NumericHistogram" ? drawn.bins : []),
	})
}

it("draws a chosen bucket width over the whole range", () => {
	// 100 values of width 1 need 100 bars, not 30 with the tail piled into the last one
	const bins = binsOf(Arr.range(0, 99), { bucketWidth: 1 })
	assert.strictEqual(bins.length, 100)
	assert.isTrue(Arr.every(bins, (bin) => bin.value === 1))

	// a wide bucket leaves no empty bars after the last value
	assert.deepStrictEqual(
		Arr.map(binsOf([0, 4, 10], { bucketWidth: 5 }), (bin) => bin.value),
		[2, 0, 1],
	)

	// a width too thin to draw widens, and still counts every value once
	const thin = binsOf([0, 50, 1_000_000], { bucketWidth: 1 })
	assert.strictEqual(thin.length, 200)
	assert.strictEqual(
		Arr.reduce(thin, 0, (sum, bin) => sum + bin.value),
		3,
	)
	assert.strictEqual(binsOf([0, 4, 10]).length, 30)
})

it("labels the bounds in the widget's unit", () => {
	assert.strictEqual(formatBound(120, "duration_ms"), "120ms")
	assert.strictEqual(formatBound(2048, "bytes"), "2.0 KB")
	assert.strictEqual(formatBound(1200, null), "1.2K")
})

it("keeps a chosen width below 1 when every value is the same", () => {
	assert.deepStrictEqual(binsOf([5, 5], { bucketWidth: 0.25 }), [{ x1: 5, x2: 5.25, value: 2 }])
	assert.deepStrictEqual(binsOf([5, 5], { bucketCount: 1 }), [{ x1: 5, x2: 6, value: 2 }])
})
