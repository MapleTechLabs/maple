import { describe, expect, it } from "vitest"
import { String as Str } from "effect"
import {
	ATTRIBUTE_SCAN_SPAN_BUDGET,
	attributeScanOf,
	budgetFor,
	fittingWindow,
	spanBudgetMessage,
	withLowerBound,
} from "./run-sql-span-budget"

const MACRO_WINDOW = { startTime: "2026-11-01 00:00:00", endTime: "2026-11-07 00:00:00", applied: true }
const NO_MACRO = { ...MACRO_WINDOW, applied: false }

describe("attributeScanOf", () => {
	it("sizes a raw traces attribute read over the macro window, with its services", () => {
		expect(
			attributeScanOf(
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName IN ('api', 'web') AND SpanAttributes['http.route'] LIKE '%x%'",
				MACRO_WINDOW,
			),
		).toEqual({
			startTime: "2026-11-01 00:00:00",
			endTime: "2026-11-07 00:00:00",
			services: ["api", "web"],
			literalWindow: false,
			valueSearch: true,
		})
	})

	it("reads the SQL's own Timestamp bounds when no macro applies the window", () => {
		expect(
			attributeScanOf(
				"SELECT count() FROM traces WHERE $__orgFilter AND Timestamp >= toDateTime('2026-10-17 00:00:00') AND Timestamp <= toDateTime('2026-10-31 16:05:50') AND SpanAttributes['k'] != ''",
				NO_MACRO,
			),
		).toEqual({
			startTime: "2026-10-17 00:00:00",
			endTime: "2026-10-31 16:05:50",
			services: undefined,
			literalWindow: true,
			valueSearch: false,
		})
	})

	it.each([
		["no attribute map", "SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"],
		[
			"not traces",
			"SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) AND LogAttributes['k'] = ''",
		],
		[
			"a trace-id lookup",
			"SELECT SpanAttributes FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND TraceId = 'abc'",
		],
		[
			"a service filter it cannot read",
			"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName LIKE 'api%' AND SpanAttributes['k'] = ''",
		],
		["no window at all", "SELECT count() FROM traces WHERE $__orgFilter AND SpanAttributes['k'] = ''"],
	])("leaves %s alone", (_, sql) => {
		expect(
			attributeScanOf(sql, Str.includes("$__timeFilter")(sql) ? MACRO_WINDOW : NO_MACRO),
		).toBeUndefined()
	})

	it("skips windows of an hour or less", () => {
		expect(
			attributeScanOf(
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND SpanAttributes['k'] = ''",
				{
					startTime: "2026-11-07 10:00:00",
					endTime: "2026-11-07 11:00:00",
					applied: true,
				},
			),
		).toBeUndefined()
	})
})

const SCAN = {
	startTime: "2026-11-01 00:00:00",
	endTime: "2026-11-07 00:00:00",
	services: undefined,
	literalWindow: false,
	valueSearch: false,
}

describe("value searches", () => {
	const scan = (predicate: string) =>
		attributeScanOf(
			`SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ${predicate}`,
			MACRO_WINDOW,
		)?.valueSearch

	it.each([
		"positionCaseInsensitive(SpanAttributes['args'], 'x') > 0",
		"positionCaseInsensitive(toString(SpanAttributes), 'x') > 0",
		"s.ResourceAttributes['env'] NOT ILIKE 'prod%'",
		"has(mapValues(SpanAttributes), 'x')",
		"match(SpanAttributes['url.path'], '^/api')",
	])("counts %s as a search inside values", (predicate) => {
		expect(scan(predicate)).toBe(true)
	})

	it.each(["SpanAttributes['k'] = 'v'", "ResourceAttributes['env'] IN ('a', 'b')"])(
		"counts %s as a key read",
		(predicate) => {
			expect(scan(predicate)).toBe(false)
		},
	)

	// Prod 2026-11-23: a 23M-span positionCaseInsensitive scan passed the 30M budget and timed out.
	it("refuses a 23M-span value search that a key read would run", () => {
		expect(budgetFor({ ...SCAN, valueSearch: true })).toBeLessThan(23_000_000)
		expect(budgetFor(SCAN)).toBe(ATTRIBUTE_SCAN_SPAN_BUDGET)
	})
})

describe("fittingWindow", () => {
	it("ends at the scan's end and keeps whole hours", () => {
		expect(fittingWindow(SCAN, 956_000_000)).toEqual({
			startTime: "2026-11-06 20:00:00",
			endTime: "2026-11-07 00:00:00",
		})
	})

	it("falls back to minutes when not even an hour fits", () => {
		expect(fittingWindow(SCAN, 144 * 60_000_000)).toEqual({
			startTime: "2026-11-06 23:30:00",
			endTime: "2026-11-07 00:00:00",
		})
	})

	it("offers nothing shorter than five minutes", () => {
		expect(fittingWindow(SCAN, 144 * 60 * 30_000_000)).toBeUndefined()
	})
})

describe("withLowerBound", () => {
	it("moves the SQL's own lower bound, keeping its form", () => {
		expect(
			withLowerBound(
				"SELECT 1 FROM traces WHERE $__orgFilter AND Timestamp >= toDateTime('2026-10-17T00:00:00Z') AND Timestamp <= '2026-10-31 16:05:50'",
				"2026-10-31 12:00:00",
			),
		).toBe(
			"SELECT 1 FROM traces WHERE $__orgFilter AND Timestamp >= toDateTime('2026-10-31 12:00:00') AND Timestamp <= '2026-10-31 16:05:50'",
		)
	})

	it("leaves SQL with two lower bounds alone", () => {
		expect(
			withLowerBound(
				"SELECT 1 FROM traces WHERE Timestamp >= '2026-10-17 00:00:00' OR Timestamp >= '2026-10-18 00:00:00'",
				"2026-10-31 12:00:00",
			),
		).toBeUndefined()
	})
})

describe("spanBudgetMessage", () => {
	it("names the estimate and the window that fits", () => {
		const message = spanBudgetMessage(SCAN, 956_000_000, fittingWindow(SCAN, 956_000_000))
		expect(message).toContain("about 956M spans across every service")
		expect(message).toContain(
			"4 hours or less (start_time='2026-11-06 20:00:00', end_time='2026-11-07 00:00:00')",
		)
		expect(message).toContain("filter on `ServiceName")
	})

	it("points at the SQL's bounds when the window is its own", () => {
		const scan = { ...SCAN, services: ["api"], literalWindow: true }
		const message = spanBudgetMessage(scan, 120_000_000, fittingWindow(scan, 120_000_000))
		expect(message).toContain("for `api`")
		expect(message).toContain(
			"Narrow the query's Timestamp bounds to 36 hours or less (from '2026-11-05 12:00:00')",
		)
		expect(message).not.toContain("filter on `ServiceName")
	})

	it("says a value search has the smaller budget", () => {
		const scan = { ...SCAN, valueSearch: true }
		expect(spanBudgetMessage(scan, 956_000_000, undefined)).toContain(
			"searching inside attribute values gets through about 20M",
		)
	})
})
