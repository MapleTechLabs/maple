import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { smartAlertsRows } from "../../../../lab/smart-alerts-fixture"
import { decisionLabel, decisionMeaning, reasonText, uniqueDecisions } from "./decisions"

describe("smart alerts decisions", () => {
	test("a row read on two pages is listed once, where it first appeared", () => {
		const rows = smartAlertsRows()
		const [first, second] = rows
		if (first === undefined || second === undefined) throw new Error("the fixture has two rows")
		expect(uniqueDecisions([...rows, second, first])).toEqual(rows)
		expect(uniqueDecisions([second, first, second])).toEqual([second, first])
		expect(uniqueDecisions(Arr.empty())).toEqual([])
	})

	test("a row sent between two reads keeps its place and shows as sent", () => {
		const [first, second] = smartAlertsRows()
		if (first === undefined || second === undefined) throw new Error("the fixture has two rows")
		const unsent = { ...first, notified_at: null }
		const sent = { ...first, notified_at: "2026-12-17T10:00:00.000Z" }
		expect(uniqueDecisions([unsent, second, sent])).toEqual([sent, second])
		expect(uniqueDecisions([sent, second, unsent])).toEqual([sent, second])
	})

	test("a page, update or warning reads as sent only once it was notified", () => {
		const sentAt = "2026-12-17T09:32:10.000Z"
		expect(decisionLabel({ decision: "page", notified_at: null })).toBe("Would page")
		expect(decisionLabel({ decision: "page", notified_at: sentAt })).toBe("Paged")
		expect(decisionLabel({ decision: "update", notified_at: sentAt })).toBe("Updated")
		expect(decisionLabel({ decision: "warn", notified_at: sentAt })).toBe("Warned")
		expect(decisionMeaning({ decision: "warn", notified_at: null })).toBe(
			"Would have sent a low-urgency warning",
		)
		expect(decisionMeaning({ decision: "page", notified_at: sentAt })).toBe("Paged for the service")
		// A kind that never notifies reads the same either way.
		expect(decisionLabel({ decision: "held", notified_at: null })).toBe("Held")
	})

	test("a reason code reads as text", () => {
		expect(reasonText("severe_errors, http_5xx")).toBe("Severe errors, http 5xx")
	})
})
