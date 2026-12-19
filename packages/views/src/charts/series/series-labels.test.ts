import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { bucketBarSeries, hoistedBarSeries } from "../bar-chart"
import { init } from "../chart"
import { pieViewModel } from "../pie-chart"
import { cellsOf, visibleSeries } from "../definitions/bar"
import { hbarBars } from "../hbar-chart"
import { funnelStages } from "../funnel-stages"
import { toSteps } from "../funnel-dropoff-steps"
import { normaliseRows, scaleRates, seriesDefinitionsOf } from "../timeseries"
import { pickValueField, toBreakdownRows } from "./breakdown-rows"
import { bucketTimeseries } from "./bucket-series"

describe("chart series labels", () => {
	it("uses an explicit timeseries shape when the group names are name and value", () => {
		const rows = [
			{ bucket: "T", name: 1, value: 3 },
			{ bucket: "U", name: 2, value: 4 },
		]
		const expected = [
			{ name: "value", value: 7 },
			{ name: "name", value: 3 },
		]
		expect(hbarBars(rows, "timeseries")).toMatchObject(expected)
		expect(funnelStages(rows, "timeseries").stages).toMatchObject(expected)
		expect(toSteps(rows, "value", "timeseries").steps).toMatchObject(expected)
		expect(hbarBars(rows)).toMatchObject([
			{ name: "2", value: 4 },
			{ name: "1", value: 3 },
		])
	})

	it("assigns the folded pie slice a distinct identity and mutes only the aggregate", () => {
		const { spec, legendState } = pieViewModel(init(), {
			chartId: "test",
			data: [
				{ name: "Other", value: 40 },
				{ name: "Other (2)", value: 30 },
				...Arr.map(Arr.range(1, 11), (value) => ({ name: `group${value}`, value })),
			],
			theme: { "--muted-foreground": "#888888" },
		})
		expect(new Set(Arr.map(legendState.series, (entry) => entry.key)).size).toBe(12)
		expect(spec.rows[0]).toMatchObject({ name: "Other", value: 40 })
		expect(spec.rows[0]?.color).not.toBe("#888888")
		expect(spec.rows.at(-1)).toMatchObject({
			name: "Other (3)",
			value: 3,
			color: "#888888",
			collapsedCount: 2,
		})
	})

	it("keeps undefined formulas absent and actual zeros present through rate scaling and bar layout", () => {
		const data = [
			{ bucket: "2026-01-01T00:00:00Z", A: 60, F: 30 },
			{ bucket: "2026-01-01T00:01:00Z", A: 0 },
		]
		const { definitions } = seriesDefinitionsOf(data)
		const rows = scaleRates(
			normaliseRows(data, definitions),
			["s1", "s2"],
			"requests_per_sec",
			60,
			"per_bucket",
		)
		expect(rows[0]).toMatchObject({ s1: 1, s2: 0.5 })
		expect(rows[1]).toMatchObject({ s1: 0 })
		expect(rows[1]).not.toHaveProperty("s2")
		const cells = cellsOf(rows, visibleSeries(definitions, {}, "red"), -1, true)
		expect(Arr.map(cells, (cell) => [cell.key, cell.value])).toEqual([
			["s1", 1],
			["s2", 0.5],
			["s1", 0],
		])
	})

	it("does not invent an Other value when every folded series is missing", () => {
		const data = [
			{ bucket: "T", A: 20, B: 1, C: 1 },
			{ bucket: "U", A: 10 },
			{ bucket: "V", A: 5, B: 0 },
		]
		const { rows } = bucketTimeseries(data, ["A", "B", "C"], 2)
		expect(rows).toEqual([
			{ bucket: "T", A: 20, Other: 2 },
			{ bucket: "U", A: 10 },
			{ bucket: "V", A: 5, Other: 0 },
		])
	})

	it("mutes only the aggregate in the dashboard legend and preserves the partial marker", () => {
		const data = [
			{
				bucket: "T",
				partial: true,
				Other: 30,
				a: 12,
				b: 11,
				c: 10,
				d: 9,
				e: 8,
				f: 7,
				g: 6,
				h: 5,
				i: 4,
				j: 3,
				k: 2,
				l: 1,
			},
		]
		const legend = hoistedBarSeries(data, { "--muted-foreground": "#555555" })
		const muted = Arr.filter(legend, (item) => item.color === "#555555")
		expect(Arr.map(muted, (item) => item.label)).toEqual(["Other (2)"])
		expect(bucketBarSeries(data)[0]).toMatchObject({ partial: true, Other: 30, "Other (2)": 3 })
	})

	it("keeps the leaders named Other and Other (2) separate from the folded tail", () => {
		const { keys, rows } = bucketTimeseries(
			[
				{ bucket: "T1", Other: 30, "Other (2)": 10, x: 2, y: 1 },
				{ bucket: "T2", Other: 12, "Other (2)": 8, x: 3, y: 4 },
			],
			["Other", "Other (2)", "x", "y"],
			3,
		)
		expect(keys).toEqual(["Other", "Other (2)", "Other (3)"])
		expect(rows).toEqual([
			{ bucket: "T1", Other: 30, "Other (2)": 10, "Other (3)": 3 },
			{ bucket: "T2", Other: 12, "Other (2)": 8, "Other (3)": 7 },
		])
	})

	it("adds a numeric name series across buckets when adapting rows for a breakdown", () => {
		const source = [
			{ bucket: "T1", name: 1, a: 3 },
			{ bucket: "T2", name: 2, a: 4 },
		]
		expect(toBreakdownRows(source, pickValueField(source))).toEqual([
			{ name: "a", unnamed: false, value: 7 },
			{ name: "name", unnamed: false, value: 3 },
		])
		expect(hbarBars(source)).toMatchObject([
			{ name: "a", value: 7 },
			{ name: "name", value: 3 },
		])
	})

	it.each(["2026-01-01", 1767225600])("keeps a numeric SQL category with bucket %s", (bucket) => {
		const bars = hbarBars([{ bucket, name: 404, value: 8 }])
		expect(bars).toMatchObject([{ name: "404", value: 8, pctOfTotal: 1 }])
	})

	it("retains numeric category names on ordinary breakdown rows", () => {
		expect(toBreakdownRows([{ name: 404, value: 8 }], "value")).toEqual([
			{ name: "404", unnamed: false, value: 8 },
		])
	})
})
