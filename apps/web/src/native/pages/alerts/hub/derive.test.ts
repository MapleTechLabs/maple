import { Option } from "effect"
import { describe, expect, test } from "vitest"
import { incidentRow, NOW, ruleRow } from "../../../../page/kit/alert-test-rows"
import { overviewOf } from "./derive"

const inputs = {
	rules: [ruleRow(1), ruleRow(2)],
	states: [],
	incidents: [incidentRow()],
	deliveries: [],
	nowMs: NOW,
}

describe("overviewOf", () => {
	test("the same synced rows reuse the derived overview", () => {
		expect(overviewOf({ ...inputs })).toBe(overviewOf({ ...inputs }))
	})

	test("a new rules snapshot derives a new overview", () => {
		const before = overviewOf(inputs)
		const next = overviewOf({ ...inputs, rules: [ruleRow(1)] })
		expect(Option.map(next, (data) => data.rules.length)).toEqual(Option.some(1))
		expect(next).not.toBe(before)
	})

	test("the overview waits for the rules, the incidents and the clock", () => {
		expect(Option.isNone(overviewOf({ ...inputs, rules: null }))).toBe(true)
		expect(Option.isNone(overviewOf({ ...inputs, incidents: null }))).toBe(true)
		expect(Option.isNone(overviewOf({ ...inputs, nowMs: null }))).toBe(true)
	})
})
