import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { smartAlertsRows } from "../../../../lab/smart-alerts-fixture"
import { reasonText, uniqueDecisions } from "./decisions"

describe("smart alerts decisions", () => {
	test("a row read on two pages is listed once, where it first appeared", () => {
		const rows = smartAlertsRows()
		const [first, second] = rows
		if (first === undefined || second === undefined) throw new Error("the fixture has two rows")
		expect(uniqueDecisions([...rows, second, first])).toEqual(rows)
		expect(uniqueDecisions([second, first, second])).toEqual([second, first])
		expect(uniqueDecisions(Arr.empty())).toEqual([])
	})

	test("a reason code reads as text", () => {
		expect(reasonText("severe_errors, http_5xx")).toBe("Severe errors, http 5xx")
	})
})
