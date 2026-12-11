import { describe, expect, it } from "vitest"

import {
	activeFilterCount,
	facetFiltersOf,
	hasActiveFilters,
	listFiltersOf,
	logFilterChips,
	volumeFiltersOf,
	withoutChips,
} from "@maple/views/logs/explorer/query"

describe("volumeFiltersOf", () => {
	it("counts the same set the stream lists, the body search included", () => {
		const query = { search: "timeout", services: ["api"], severities: ["ERROR"] }
		expect(volumeFiltersOf(query, null)).toEqual(listFiltersOf(query, null))
		expect(volumeFiltersOf(query, null).search).toBe("timeout")
	})

	it("keeps the namespace pin over the query's namespaces", () => {
		expect(volumeFiltersOf({ search: "x", namespaces: ["shop"] }, "pinned").namespaces).toEqual([
			"pinned",
		])
	})
})

describe("facetFiltersOf", () => {
	it("leaves the search and the facet picks out, so every option stays pickable", () => {
		const filters = facetFiltersOf({ search: "timeout", services: ["api"] }, null)
		expect(filters.search).toBeUndefined()
		expect(filters.serviceNames).toBeUndefined()
	})
})

describe("the severity floor", () => {
	it("reaches the stream and the histogram, and never the facets", () => {
		expect(listFiltersOf({ minSeverity: 13 }, null).minSeverity).toBe(13)
		expect(volumeFiltersOf({ minSeverity: 13 }, null).minSeverity).toBe(13)
		expect(facetFiltersOf({ minSeverity: 13 }, null).minSeverity).toBeUndefined()
	})

	it("is one removable chip that reads as its level", () => {
		const query = { minSeverity: 17, services: ["api"] }
		const [chip] = logFilterChips(query)
		expect(chip).toMatchObject({ label: "Severity", operator: "is at least", values: ["ERROR"] })
		expect(activeFilterCount(query)).toBe(2)
		expect(withoutChips(query, chip === undefined ? [] : [chip])).toMatchObject({
			minSeverity: undefined,
			services: ["api"],
		})
	})

	it("ignores a URL value that is not a severity number", () => {
		expect(listFiltersOf({ minSeverity: 2.5 }, null).minSeverity).toBeUndefined()
		expect(logFilterChips({ minSeverity: 99 })).toEqual([])
		expect(hasActiveFilters({ minSeverity: 0 })).toBe(false)
	})

	it("removing the chip a clause set takes the clause with it", () => {
		const query = { minSeverity: 13, whereClause: 'severity >= "WARN"' }
		expect(withoutChips(query, logFilterChips(query)).whereClause).toBeUndefined()
	})
})
