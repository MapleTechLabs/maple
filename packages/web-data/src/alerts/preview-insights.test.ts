import { AlertDestinationId, EscalationChainId } from "@maple/domain/http"
import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { defaultRuleForm, type RuleFormState } from "./form-utils"
import { diffRuleForms } from "./preview-insights"

const chainA = EscalationChainId.make("00000000-0000-4000-8000-0000000000a1")
const chainB = EscalationChainId.make("00000000-0000-4000-8000-0000000000b2")
const destination = AlertDestinationId.make("00000000-0000-4000-8000-0000000000c3")

const saved: RuleFormState = { ...defaultRuleForm(), name: "Checkout errors", escalationChainId: chainA }
const tier = { threshold: "10", recoveryValue: "", destinationIds: [destination], escalationChainId: null }

const changed = (draft: Partial<RuleFormState>, from: RuleFormState = saved) =>
	Arr.map(diffRuleForms(from, { ...from, ...draft }), ({ field, before, after }) => [field, before, after])

it("a rule whose only edit is its chain or its excluded services has changed", () => {
	expect.soft(changed({})).toEqual([])
	expect
		.soft(changed({ escalationChainId: chainB }))
		.toEqual([["Escalation chain", "one chain", "another chain"]])
	expect.soft(changed({ escalationChainId: null })).toEqual([["Escalation chain", "one chain", "none"]])
	expect
		.soft(changed({ excludeServiceNames: ["load-test"] }))
		.toEqual([["Excluded services", "none", "load-test"]])
	expect
		.soft(changed({ escalation: { ...tier, escalationChainId: chainB } }, { ...saved, escalation: tier }))
		.toEqual([["Critical escalation chain", "none", "one chain"]])
	// a service may be called what the row says when there is none
	expect.soft(changed({ excludeServiceNames: ["none"] })).toEqual([["Excluded services", "none", "none"]])
	// a destination both tiers page, taken off the warning tier alone
	const both: RuleFormState = { ...saved, destinationIds: [destination], escalation: tier }
	expect.soft(changed({ destinationIds: [] }, both)).toEqual([["Warning destinations", "1", "0"]])
})
