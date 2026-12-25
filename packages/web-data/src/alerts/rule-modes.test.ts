import { expect, it } from "vitest"
import { defaultRuleForm, type RuleFormState } from "./form-utils"
import { builtinToQueryDraft, losesMeaningAsQuery } from "./rule-modes"

const ruleForm = (fields: Partial<RuleFormState>): RuleFormState => ({
	...defaultRuleForm(),
	signalType: "error_rate",
	...fields,
})

it.each<[string, Partial<RuleFormState>, boolean]>([
	["no scope", {}, false],
	["one service", { serviceNames: ["checkout"] }, false],
	["one service with a comma", { serviceNames: ["checkout,api"] }, false],
	["two services", { serviceNames: ["checkout", "api"] }, true],
	["two environments", { environments: ["production", "staging"] }, false],
	["the same environment twice", { environments: ["production", " production "] }, false],
	["an environment with a comma", { environments: ["production,eu"] }, true],
	["excluded services", { excludeServiceNames: ["cron", "worker,eu"] }, false],
	["names with one quote kind", { serviceNames: [`say "hi"`], environments: ["it's"] }, false],
	["a service with both", { serviceNames: [`api "blue" 'east'`] }, true],
	["two services with one kind each", { serviceNames: [`say "hi"`, "it's"] }, true],
	["two environments with one kind each", { environments: [`say "hi"`, "it's"] }, true],
	["an excluded service with both", { excludeServiceNames: [`api "blue" 'east'`] }, true],
	["excluded services with one kind each", { excludeServiceNames: [`say "hi"`, "it's"] }, false],
])("a rule stays built-in when its query would not keep the scope: %s", (_name, scope, expected) => {
	expect(losesMeaningAsQuery(ruleForm(scope))).toBe(expected)
})

it.each<[string, Partial<RuleFormState>, boolean]>([
	["throughput below a floor", { signalType: "throughput", comparator: "lt" }, true],
	["throughput at or below a floor", { signalType: "throughput", comparator: "lte" }, true],
	[
		"the same, alerting on no data",
		{ signalType: "throughput", comparator: "lt", alertOnNoData: true },
		false,
	],
	["throughput above a limit", { signalType: "throughput", comparator: "gt" }, false],
	["an error rate below a floor", { comparator: "lt" }, false],
	["apdex", { signalType: "apdex", comparator: "lt" }, true],
])("a rule stays built-in when a query cannot judge it the same: %s", (_name, fields, expected) => {
	expect(losesMeaningAsQuery(ruleForm(fields))).toBe(expected)
})

it("a query filters on the names a built-in rule would save", () => {
	const draft = builtinToQueryDraft(
		ruleForm({
			serviceNames: [" checkout ", " "],
			environments: ["  "],
			excludeServiceNames: ["", " cron "],
		}),
	)
	expect(draft.whereClause).toBe(
		'root_only = true AND service.name = "checkout" AND service.name != "cron"',
	)
	expect(draft.groupBy).toEqual([])
})
