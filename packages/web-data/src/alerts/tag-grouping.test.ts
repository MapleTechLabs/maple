import { describe, expect, it } from "vitest"
import { UNTAGGED_KEY, groupByTag, isReservedAlertTag, visibleAlertTags } from "./tag-grouping"

describe("alert tag grouping", () => {
	it("treats alchemy: ownership tags as reserved", () => {
		expect(isReservedAlertTag("alchemy:0123456789abcdef01234567")).toBe(true)
		expect(isReservedAlertTag("web")).toBe(false)
		expect(visibleAlertTags(["alchemy:deadbeefdeadbeefdeadbeef", "web", "payments"])).toEqual([
			"web",
			"payments",
		])
	})

	it("groups Alchemy-managed rules only under their user tags", () => {
		const rules = [
			{ id: "r1", tags: ["alchemy:111111111111111111111111", "web"] },
			{ id: "r2", tags: ["alchemy:222222222222222222222222", "web"] },
			{ id: "r3", tags: ["alchemy:333333333333333333333333"] },
		]

		const groups = groupByTag(rules, (rule) => rule.tags)

		expect(groups).toEqual([
			{ key: "web", label: "web", count: 2, items: [rules[0], rules[1]] },
			{ key: UNTAGGED_KEY, label: "Untagged", count: 1, items: [rules[2]] },
		])
	})
})
