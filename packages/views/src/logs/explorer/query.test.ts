import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { editedQuery, listFiltersOf, logFilterChips, withoutChips } from "./query"

it("reads every spelling of a level the advanced filter names, and only the text the rail ticks", () => {
	const whereClause = 'severity = "ERROR" AND severity != "debug"'
	expect(
		listFiltersOf({ whereClause, severities: ["ERROR", "Warn"], excludedSeverities: ["debug"] }, null),
	).toMatchObject({
		severities: ["ERROR", "Error", "error", "Warn"],
		excludedSeverities: ["DEBUG", "Debug", "debug"],
	})
	expect(listFiltersOf({ severities: ["ERROR"] }, null).severities).toEqual(["ERROR"])
	expect(listFiltersOf({ whereClause: 'severity = ""', severities: [""] }, null).severities).toEqual([""])
})

it("lets go of the advanced filter's clause once a param it set changes", () => {
	const query = {
		whereClause: 'trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"',
		traceId: "a",
		services: ["web"],
	}
	expect(editedQuery(query, { ...query, traceId: undefined })).toEqual({
		services: ["web"],
		traceId: undefined,
		whereClause: undefined,
	})
	// a pick the clause says nothing about leaves it alone
	expect(editedQuery(query, { ...query, services: ["api"] }).whereClause).toBe(query.whereClause)
})

it("keeps the conditions an edit leaves alone, so a level still covers its spellings", () => {
	const query = {
		whereClause: 'service.name = "web" AND severity = "ERROR"',
		services: ["web"],
		severities: ["ERROR"],
	}
	const spellings = ["ERROR", "Error", "error"]
	const edited = editedQuery(query, { ...query, services: ["web", "api"] })
	expect(edited.whereClause).toBe('severity = "ERROR"')
	expect(listFiltersOf(edited, null).severities).toEqual(spellings)
	const chips = Arr.filter(logFilterChips(query), (chip) => chip.param === "services")
	expect(chips).toHaveLength(1)
	expect(listFiltersOf(withoutChips(query, chips), null).severities).toEqual(spellings)
})
