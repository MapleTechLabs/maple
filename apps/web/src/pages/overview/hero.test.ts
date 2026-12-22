import { assert, it } from "vitest"
import { CHECKOUT_RULE, incident, SEARCH_RULE } from "./fixture-data"
import { heroSummaryOf } from "./Hero"

it("a firing rule leads to its worst open incident", () => {
	const summary = heroSummaryOf(
		[
			incident({ id: "warn", ruleId: CHECKOUT_RULE, ruleName: "Checkout errors", severity: "warning" }),
			incident({ id: "crit", ruleId: CHECKOUT_RULE, ruleName: "Checkout errors" }),
			incident({ id: "gone", ruleId: SEARCH_RULE, ruleName: "Search latency", status: "resolved" }),
			incident({ id: "only", ruleId: SEARCH_RULE, ruleName: "Search latency", severity: "warning" }),
		],
		[CHECKOUT_RULE, SEARCH_RULE],
	)
	assert.deepEqual(
		Array.from(summary.firing, (rule) => [rule.ruleName, rule.openGroups, rule.incidentId]),
		[
			["Checkout errors", 2, "crit"],
			["Search latency", 1, "only"],
		],
	)
})
