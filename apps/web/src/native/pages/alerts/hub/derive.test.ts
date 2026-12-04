import { Array as Arr, Option } from "effect"
import { describe, expect, test } from "vitest"
import type { RoutingFlows } from "../../../model/alerts/flows/routed-by"
import { incidentRow, NOW, ruleId, ruleRow } from "../../../model/kit/alert-test-rows"
import { FLOW_ID } from "../../../model/alerts/flows/test-fixtures"
import { overviewOf } from "./derive"

const inputs = {
	rules: [ruleRow(1), ruleRow(2)],
	states: [],
	incidents: [incidentRow()],
	deliveries: [],
	nowMs: NOW,
	routingFlows: { _tag: "Loaded", flows: [] } satisfies RoutingFlows,
}

describe("overviewOf", () => {
	test("in the alert flows rollout, no rule is flagged as notifying nobody until the flows are read", () => {
		const unrouted = { ...inputs, rules: [{ ...ruleRow(1), destination_ids_json: [] }], incidents: [] }
		const flagged = (routingFlows: RoutingFlows | null) =>
			Option.map(overviewOf({ ...unrouted, routingFlows }), (overview) =>
				Arr.some(
					[...overview.derivedByRuleId.values()],
					(derived) => derived.attention.noDestinations,
				),
			)
		expect(flagged(null)).toEqual(Option.some(false))
		expect(flagged({ _tag: "Failed" })).toEqual(Option.some(false))
		// Read, with no flow routing it: now it is flagged.
		expect(flagged({ _tag: "Loaded", flows: [] })).toEqual(Option.some(true))
		// A live flow that reads it notifies for it.
		const live = { id: FLOW_ID, name: "Checkout outage", enabled: true, mode: "live" as const }
		expect(flagged({ _tag: "Loaded", flows: [{ ...live, ruleIds: [ruleId(1)] }] })).toEqual(
			Option.some(false),
		)
	})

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
