import { expect, it } from "vitest"
import { editedQuery, listFiltersOf } from "./query"

it("reads every spelling of a level the advanced filter names, and only the text the rail ticks", () => {
	const whereClause = 'severity = "ERROR" AND severity != "debug"'
	expect(
		listFiltersOf({ whereClause, severities: ["ERROR", "Warn"], excludedSeverities: ["debug"] }, null),
	).toMatchObject({
		severities: ["ERROR", "Error", "error", "Warn"],
		excludedSeverities: ["DEBUG", "Debug", "debug"],
	})
	expect(listFiltersOf({ severities: ["ERROR"] }, null).severities).toEqual(["ERROR"])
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
