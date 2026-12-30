import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { stateRow } from "../../../kit/alert-test-rows"
import { byBreachThenValue } from "./rail"

const ROWS = [
	stateRow(2, { group_key: "silent", last_value: null }),
	stateRow(2, { group_key: "healthy", last_value: 99 }),
	stateRow(2, { group_key: "near", last_status: "breached", last_value: 80 }),
	stateRow(2, { group_key: "far", last_status: "breached", last_value: 10 }),
]

const groups = (comparator: Parameters<typeof byBreachThenValue>[0]) =>
	Arr.map(Arr.sort(ROWS, byBreachThenValue(comparator)), (row) => row.group_key)

describe("the incident's groups", () => {
	it("puts the lowest value first when the rule fires below its threshold", () => {
		expect(groups("lt")).toEqual(["far", "near", "healthy", "silent"])
	})

	it("puts the highest value first otherwise", () => {
		expect(groups("gt")).toEqual(["near", "far", "healthy", "silent"])
	})
})
