import { describe, expect, it } from "vitest"

import {
	activeFilterCount,
	facetFiltersOf,
	hasActiveFilters,
	listFiltersOf,
	logFilterChips,
	volumeFiltersOf,
	withoutChips,
	withSeverityFloor,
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

	it("picked in the rail, a floor the clause set takes the clause with it; another clause stays", () => {
		const owned = { minSeverity: 13, whereClause: 'severity >= "WARN"' }
		expect(withSeverityFloor(owned, 13)).toEqual({ minSeverity: undefined, whereClause: undefined })
		expect(withSeverityFloor(owned, 17)).toEqual({ minSeverity: 17, whereClause: undefined })
		const other = { services: ["api"], whereClause: 'service.name = "api"' }
		expect(withSeverityFloor(other, 13)).toEqual({ ...other, minSeverity: 13 })
	})
})

describe("event names and the events view", () => {
	it("an event name pick filters the stream and the histogram, and never the facets", () => {
		const query = { eventNames: ["checkout.order.placed"] }
		expect(listFiltersOf(query, null).eventNames).toEqual(["checkout.order.placed"])
		expect(volumeFiltersOf(query, null).eventNames).toEqual(["checkout.order.placed"])
		expect(facetFiltersOf(query, null).eventNames).toBeUndefined()
	})

	it("the events view asks for records that carry an event name, beside the other attribute filters", () => {
		expect(listFiltersOf({ eventsOnly: true }, null).attributeFilters).toEqual([
			{ key: "event.name", mode: "exists" },
		])
		expect(
			listFiltersOf({ eventsOnly: true, attrs: ["log:http.route=/pay"] }, null).attributeFilters,
		).toEqual([
			{ key: "http.route", value: "/pay", mode: "equals" },
			{ key: "event.name", mode: "exists" },
		])
		// Off, the request carries no attribute filter of its own.
		expect(listFiltersOf({}, null).attributeFilters).toBeUndefined()
		// The facets count the same records the stream lists, as under the equal attribute filter.
		expect(facetFiltersOf({ eventsOnly: true }, null).attributeFilters).toEqual([
			{ key: "event.name", mode: "exists" },
		])
		expect(facetFiltersOf({}, null).attributeFilters).toBeUndefined()
	})

	it("each is one removable chip and counts as one filter", () => {
		const query = { eventNames: ["a.b", "c.d"], eventsOnly: true }
		expect(activeFilterCount(query)).toBe(2)
		expect(hasActiveFilters({ eventsOnly: true })).toBe(true)
		const chips = logFilterChips(query)
		expect(chips).toEqual([
			{ param: "eventNames", label: "Event", values: ["a.b", "c.d"], negated: false },
			{ param: "eventsOnly", label: "Event name", values: [], negated: false, operator: "exists" },
		])
		expect(withoutChips(query, [chips[1]!])).toMatchObject({
			eventNames: ["a.b", "c.d"],
			eventsOnly: undefined,
		})
		expect(withoutChips(query, [chips[0]!])).toMatchObject({ eventNames: undefined, eventsOnly: true })
	})
})
