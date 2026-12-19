import { describe, expect, it } from "vitest"
import { String as Str } from "effect"
import { attributeScanOf, fittingWindow, spanBudgetMessage } from "./run-sql-span-budget"

const MACRO_WINDOW = { startTime: "2026-11-01 00:00:00", endTime: "2026-11-07 00:00:00", applied: true }
const NO_MACRO = { ...MACRO_WINDOW, applied: false }

describe("attributeScanOf", () => {
	it("sizes a raw traces attribute read over the macro window, with its services", () => {
		expect
			.soft(
				attributeScanOf(
					"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName IN ('api', 'web') AND SpanAttributes['http.route'] LIKE '%x%'",
					MACRO_WINDOW,
				),
			)
			.toEqual({
				startTime: "2026-11-01 00:00:00",
				endTime: "2026-11-07 00:00:00",
				services: ["api", "web"],
				literalWindow: false,
				valueSearch: true,
			})

		// reads the SQL's own Timestamp bounds when no macro applies the window
		expect
			.soft(
				attributeScanOf(
					"SELECT count() FROM traces WHERE $__orgFilter AND Timestamp >= toDateTime('2026-10-17 00:00:00') AND Timestamp <= toDateTime('2026-10-31 16:05:50') AND SpanAttributes['k'] != ''",
					NO_MACRO,
				),
			)
			.toEqual({
				startTime: "2026-10-17 00:00:00",
				endTime: "2026-10-31 16:05:50",
				services: undefined,
				literalWindow: true,
				valueSearch: false,
			})
	})

	it("leaves statements without value searches alone", () => {
		for (const [_, sql] of [
			[
				"no attribute map",
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			],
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
			[
				"no window at all",
				"SELECT count() FROM traces WHERE $__orgFilter AND SpanAttributes['k'] = ''",
			],
		] as const) {
			expect
				.soft(
					attributeScanOf(sql, Str.includes("$__timeFilter")(sql) ? MACRO_WINDOW : NO_MACRO),
					String(_),
				)
				.toBeUndefined()
		}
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

	it("counts each predicate that searches inside values", () => {
		for (const predicate of [
			"positionCaseInsensitive(SpanAttributes['args'], 'x') > 0",
			"positionCaseInsensitive(toString(SpanAttributes), 'x') > 0",
			"s.ResourceAttributes['env'] NOT ILIKE 'prod%'",
			"has(mapValues(SpanAttributes), 'x')",
			"match(SpanAttributes['url.path'], '^/api')",
		] as const) {
			expect.soft(scan(predicate), String(predicate)).toBe(true)
		}
	})

	it.each(["SpanAttributes['k'] = 'v'", "ResourceAttributes['env'] IN ('a', 'b')"])(
		"counts %s as a key read",
		(predicate) => {
			expect(scan(predicate)).toBe(false)
		},
	)
})

describe("spanBudgetMessage", () => {
	it("points at the SQL's bounds when the window is its own", () => {
		const scan = { ...SCAN, services: ["api"], literalWindow: true }
		const message = spanBudgetMessage(scan, 120_000_000, fittingWindow(scan, 120_000_000))
		expect(message).toContain("for `api`")
		expect(message).toContain(
			"Narrow the query's Timestamp bounds to 36 hours or less (from '2026-11-05 12:00:00')",
		)
		expect(message).not.toContain("filter on `ServiceName")
	})
})
