import { describe, expect, it } from "vitest"
import { spanBudgetApplies } from "./breakdown-span-budget"

const DAY = 86_400

describe("spanBudgetApplies", () => {
	it("skips a positive attribute match the bloom index may prune, but not a negated one", () => {
		expect(
			spanBudgetApplies({ attributeFilters: [{ key: "user.id", value: "u1", mode: "equals" }] }, DAY),
		).toBe(false)
		expect(
			spanBudgetApplies(
				{ attributeFilters: [{ key: "user.id", value: "u1", mode: "equals", negated: true }] },
				DAY,
			),
		).toBe(true)
		expect(spanBudgetApplies({ attributeFilters: [{ key: "user.id", mode: "exists" }] }, DAY)).toBe(true)
		// A span field is a column compare: no index prunes it.
		expect(
			spanBudgetApplies(
				{ attributeFilters: [{ key: "status.code", value: "error", mode: "equals" }] },
				DAY,
			),
		).toBe(true)
		expect(
			spanBudgetApplies(
				{ resourceAttributeFilters: [{ key: "span.kind", value: "x", mode: "equals" }] },
				DAY,
			),
		).toBe(false)
		// `in` and an empty `equals` emit no index prefilter.
		expect(
			spanBudgetApplies(
				{ attributeFilters: [{ key: "user.id", values: ["u1", "u2"], mode: "in" }] },
				DAY,
			),
		).toBe(true)
		expect(
			spanBudgetApplies({ attributeFilters: [{ key: "user.id", value: "", mode: "equals" }] }, DAY),
		).toBe(true)
		// An `or` group skips the index prefilters, so it cannot prune.
		expect(
			spanBudgetApplies(
				{
					attributeFilters: [
						{
							key: "user.id",
							value: "u1",
							mode: "equals",
							or: [{ key: "user.email", value: "a@b.c", mode: "equals" }],
						},
					],
				},
				DAY,
			),
		).toBe(true)
		expect(
			spanBudgetApplies(
				{ resourceAttributeFilters: [{ key: "k8s.pod.name", value: "api-1", mode: "equals" }] },
				DAY,
			),
		).toBe(false)
	})
})
