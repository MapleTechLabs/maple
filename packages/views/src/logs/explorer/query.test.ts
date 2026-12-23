import { expect, it } from "vitest"
import { listFiltersOf } from "./query"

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
