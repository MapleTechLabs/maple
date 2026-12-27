import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import {
	ALL_THE_SAME,
	ALL_THE_SAME_DAYS,
	ALL_THE_SAME_ITEMS,
	MIGRATION_AT,
	MIGRATION_DAYS,
	MIGRATION_ITEMS,
} from "./fixture-migration"
import { apartLabel, historyResult, resultTitle, signalResults, sortedResults, worstPart } from "./results"

describe("what the check found", () => {
	it("claims that everything matches only when the history is known to", () => {
		const same = historyResult(ALL_THE_SAME_DAYS)
		expect(resultTitle(ALL_THE_SAME, same)).toBe("Everything in Maple matches Datadog")
		expect(resultTitle(ALL_THE_SAME, null)).toBe("Everything in Maple matches Datadog")
		expect(resultTitle(ALL_THE_SAME, "unknown")).toBe("7 of 7 dashboards and alerts match Datadog")
		expect(resultTitle(ALL_THE_SAME, historyResult(MIGRATION_DAYS))).toBe(
			"7 of 7 dashboards and alerts match Datadog",
		)
		expect(resultTitle({ ...ALL_THE_SAME, check_finished_at: null }, same)).toBe(
			"Everything matches Datadog so far",
		)
		expect(resultTitle(MIGRATION_AT.review_check, same)).toBe("156 of 162 match your old tools")
		expect(resultTitle(MIGRATION_AT.checking, same)).toMatch(/ match your old tools so far$/u)
	})

	it("puts what differs first, by the number that is furthest off", () => {
		const sorted = sortedResults(MIGRATION_ITEMS)
		const states = Arr.map(sorted, (item) => item.check_state)
		expect(states.lastIndexOf("differs")).toBeLessThan(states.indexOf("matches"))
	})

	it("gives a matching item's number too, and how far apart they are at most", () => {
		const dashboards = Arr.filter(ALL_THE_SAME_ITEMS, ({ kind }) => kind === "dashboard")
		expect(Arr.map(dashboards, (item) => worstPart(item)?.name)).toContain("p95 latency")
		expect(apartLabel(dashboards)).toBe("at most 1.2% apart")
		expect(apartLabel([])).toBeNull()
	})

	it("counts a day as the same only when every signal of it is", () => {
		expect(historyResult(MIGRATION_DAYS)).toEqual({ days: 30, same: 29, differs: 1, open: 0 })
		expect(historyResult([])).toBeNull()
		expect(
			historyResult(Arr.map(ALL_THE_SAME_DAYS, (day) => ({ ...day, maple_records: null })))?.open,
		).toBe(30)
	})

	it("does not count errors by day", () => {
		const issues = Arr.map(ALL_THE_SAME_DAYS, (day) => ({ ...day, signal: "issues" as const }))
		expect(signalResults(issues)).toEqual([])
	})
})
