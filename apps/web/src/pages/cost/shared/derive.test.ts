import { CostTimeseriesResponse } from "@maple/domain/http"
import { Array as Arr, Record as Rec, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	averageDailyCost,
	chartRows,
	cumulativeChartRows,
	isUnderADay,
	requestFilters,
	type Search,
	seriesShares,
	wholeDaySearch,
	withFilter,
} from "./derive"

describe("cost derive", () => {
	it("a key named like the folded tail or the empty placeholder keeps its own chart column", () => {
		const response = Schema.decodeSync(CostTimeseriesResponse)({
			days: ["2026-11-09"],
			series: [
				{ key: "Other", other: false, total: 5, points: [5] },
				{ key: "No region", other: false, total: 4, points: [4] },
				{ key: "", other: false, total: 3, points: [3] },
				{ key: "__other__", other: true, total: 2, points: [2] },
			],
			estimatedFrom: null,
			currency: "USD",
		})
		expect(chartRows(response, "region")).toEqual([
			{
				bucket: "2026-11-09T00:00:00Z",
				Other: 5,
				"No region": 4,
				"No region (empty)": 3,
				"Other (the rest)": 2,
			},
		])
		// Keys that spell the marked names too: every series still has a column of its own.
		const marked = Schema.decodeSync(CostTimeseriesResponse)({
			...Schema.encodeSync(CostTimeseriesResponse)(response),
			series: [
				...response.series,
				{ key: "Other (the rest)", other: false, total: 1, points: [1] },
				{ key: "No region (empty)", other: false, total: 1, points: [1] },
			],
		})
		expect(Rec.keys(chartRows(marked, "region")[0] ?? {})).toHaveLength(7)
	})

	it("a key named like a field of the chart row leaves the day and its open mark alone", () => {
		const response = Schema.decodeSync(CostTimeseriesResponse)({
			days: ["2026-11-09"],
			series: [
				{ key: "bucket", other: false, total: 5, points: [5] },
				{ key: "partial", other: false, total: 4, points: [4] },
			],
			// The day is still open to a restatement.
			estimatedFrom: "2026-11-09",
			currency: "USD",
		})
		expect(chartRows(response, "region")).toEqual([
			{ bucket: "2026-11-09T00:00:00Z", "bucket (series)": 5, "partial (series)": 4, partial: true },
		])
	})

	it("a dimension never carries more filter values than the API accepts", () => {
		const full: Search = { region: Arr.makeBy(50, (index) => `region-${index}`) }
		// The fifty-first is not added: one more would make every read of the page a 400.
		expect(withFilter(full, { dimension: "region", value: "one-more" })).toEqual(full)
		expect(withFilter({}, { dimension: "region", value: Str.repeat(301)("a") })).toEqual({})
		// A hand-edited URL past the cap still reads: the request carries what the API takes.
		const edited: Search = { region: [...(full.region ?? []), "fifty-one", Str.repeat(301)("b")] }
		expect(requestFilters(edited)).toEqual({ region: full.region })
	})

	it("a custom range under a day is short, a whole day and a calendar day are not", () => {
		const custom = (startTime: string, endTime: string) =>
			isUnderADay({ startTime, endTime, timePreset: undefined })
		expect(custom("2026-10-14 08:00:00", "2026-10-14 20:00:00")).toBe(true)
		expect(custom("2026-10-14 00:00:00", "2026-10-15 00:00:00")).toBe(false)
		// One day picked in the custom tab runs 00:00 to 23:59, and 22:59 long where clocks go forward.
		expect(custom("2026-10-14 00:00:00", "2026-10-14 23:59:00")).toBe(false)
		expect(custom("2026-03-29 00:00:00", "2026-03-29 22:59:00")).toBe(false)
		expect(isUnderADay({ startTime: undefined, endTime: undefined, timePreset: "today" })).toBe(false)
	})

	it("a range of hours in a hand-edited URL falls back to the default range", () => {
		expect(wholeDaySearch({ timePreset: "90m", groupBy: "region" })).toEqual({ groupBy: "region" })
		expect(wholeDaySearch({ startTime: "2026-10-14 08:00:00", endTime: "2026-10-14 09:00:00" })).toEqual(
			{},
		)
	})

	it("accumulates fractional cents before rounding the displayed total and share", () => {
		const response = Schema.decodeSync(CostTimeseriesResponse)({
			days: Arr.makeBy(30, (index) => `2026-11-${Str.padStart(String(index + 1), 2, "0")}`),
			series: [{ key: "aws", other: false, total: 0.12, points: Arr.makeBy(30, () => 0.004) }],
			estimatedFrom: null,
			currency: "USD",
		})
		const cumulative = cumulativeChartRows(response, "provider")
		expect(averageDailyCost(response)).toBeCloseTo(0.004)
		expect(cumulative[0]?.AWS).toBe(0)
		expect(cumulative.at(-1)?.AWS).toBeCloseTo(0.12)
		expect(seriesShares(response, "provider")).toEqual({ AWS: "100%" })
	})

	it("credits reduce cumulative spend and only positive series contribute to legend shares", () => {
		const response = Schema.decodeSync(CostTimeseriesResponse)({
			days: ["2026-11-08", "2026-11-09"],
			series: [
				{ key: "aws", other: false, total: 60, points: [80, -20] },
				{ key: "cloudflare", other: false, total: 40, points: [20, 20] },
				{ key: "vercel", other: false, total: -20, points: [0, -20] },
			],
			estimatedFrom: null,
			currency: "USD",
		})
		expect(averageDailyCost(response)).toBe(40)
		expect(averageDailyCost(CostTimeseriesResponse.make({ ...response, days: [] }))).toBeUndefined()
		expect(
			averageDailyCost(CostTimeseriesResponse.make({ ...response, series: response.series.slice(-1) })),
		).toBeUndefined()
		expect(cumulativeChartRows(response, "provider").at(-1)).toEqual({
			bucket: "2026-11-09T00:00:00Z",
			AWS: 60,
			Cloudflare: 40,
			Vercel: -20,
		})
		expect(seriesShares(response, "provider")).toEqual({ AWS: "60%", Cloudflare: "40%" })
	})

	it("cumulativeChartRows accumulates per series and seriesShares formats percentage shares", () => {
		const response = Schema.decodeSync(CostTimeseriesResponse)({
			days: ["2026-11-08", "2026-11-09"],
			series: [
				{ key: "aws", other: false, total: 995, points: [495, 500] },
				{ key: "cloudflare", other: false, total: 5, points: [2, 3] },
			],
			estimatedFrom: "2026-11-09",
			currency: "USD",
		})
		expect(cumulativeChartRows(response, "provider")).toEqual([
			{ bucket: "2026-11-08T00:00:00Z", AWS: 495, Cloudflare: 2 },
			{ bucket: "2026-11-09T00:00:00Z", AWS: 995, Cloudflare: 5, partial: true },
		])
		expect(seriesShares(response, "provider")).toEqual({ AWS: "100%", Cloudflare: "<1%" })
	})
})
