import { describe, expect, it } from "vitest"

import { applyWhereClause, formatAttributeClause, parseWhereClause } from "./advanced-filter-sync"
import { Array as Arr } from "effect"

describe("parseWhereClause", () => {
	it("parses http.method and http.status_code and keeps attribute key case as typed", () => {
		{
			const { filters } = parseWhereClause('http.method = "POST" AND http.status_code = "404"')
			expect.soft(filters.httpMethod).toBe("POST")
			expect.soft(filters.httpStatusCode).toBe("404")
		}

		{
			const { filters } = parseWhereClause('attr.userId = "u1" AND tenantId != "t1"')
			expect.soft(Arr.map(filters.attributeFilters, (f) => f.key)).toEqual(["userId", "tenantId"])
		}
	})

	it("warns instead of degrading into an exact match", () => {
		for (const [clause, warning] of [
			["service.name > 3", "service.name supports only =, != and contains; ignoring >"],
			[
				'service.name !contains "x"',
				"service.name supports only =, != and contains; ignoring !contains",
			],
			["span.name exists", "span.name supports only =, != and contains; ignoring exists"],
			['http.method contains "PO"', "http.method supports only = and !=; ignoring contains"],
			['http.status_code > "400"', "http.status_code supports only = and !=; ignoring >"],
			["has_error != true", "has_error supports only =; ignoring !="],
			["min_duration_ms > 5", "min_duration_ms supports only =; ignoring >"],
		] as const) {
			const { filters, warnings } = parseWhereClause(clause)
			expect.soft(warnings, String(clause)).toEqual([warning])
			expect
				.soft(filters, String(clause))
				.toEqual({ attributeFilters: [], resourceAttributeFilters: [] })
		}
	})

	it("warns for an invalid number and reads service.namespace in both polarities", () => {
		const result = parseWhereClause("min_duration_ms = nope")
		expect.soft(result.warnings).toEqual(["Invalid min_duration_ms value ignored: nope"])
		expect.soft(result.filters.minDurationMs).toBeUndefined()

		// The excludedNamespaces search param and its API mapping shipped before the clause knew the
		// key, so a namespace filter used to survive the sidebar and vanish through the dialog.
		const { filters } = parseWhereClause('service.namespace != "internal"')
		expect.soft(filters.excludedNamespaces).toEqual(["internal"])

		const positive = parseWhereClause('service.namespace = "checkout"').filters
		expect.soft(positive.namespace).toBe("checkout")
	})
})

describe("applyWhereClause", () => {
	it("handles incomplete clauses gracefully", () => {
		const result = applyWhereClause({ services: ["billing"] }, 'service.name = "check')

		expect(result.whereClause).toBe('service.name = "check')
		expect(result.services).toEqual(["billing"])
	})
})

describe("applyWhereClause removals", () => {
	it("clears excluded* params the previous clause set", () => {
		const result = applyWhereClause(
			{
				whereClause: 'service.name != "checkout" AND span.name != "GET /health"',
				excludedServices: ["checkout"],
				excludedSpanNames: ["GET /health"],
			},
			'span.name != "GET /health"',
		)

		expect(result.excludedServices).toBeUndefined()
		expect(result.excludedSpanNames).toEqual(["GET /health"])
	})
})

describe("OR groups", () => {
	it("round-trips a group through formatAttributeClause", () => {
		const whereClause = '(attr.a = "1" OR attr.b !exists)'
		const { filters } = parseWhereClause(whereClause)
		expect(formatAttributeClause("attr.", Arr.getUnsafe(filters.attributeFilters, 0))).toBe(whereClause)
	})
})
