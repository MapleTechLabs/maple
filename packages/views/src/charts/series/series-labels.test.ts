import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { bucketBarSeries, hoistedBarSeries } from "../bar-chart"
import { pickValueField, toBreakdownRows } from "./breakdown-rows"
import { bucketTimeseries } from "./bucket-series"

describe("chart series labels", () => {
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
	})

	it("retains numeric category names on ordinary breakdown rows", () => {
		expect(toBreakdownRows([{ name: 404, value: 8 }], "value")).toEqual([
			{ name: "404", unnamed: false, value: 8 },
		])
	})
})
