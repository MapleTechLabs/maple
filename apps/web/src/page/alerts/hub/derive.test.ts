import { OrgId } from "@maple/domain"
import { Array as Arr, Option, Schema } from "effect"
import { describe, expect, test } from "vitest"
import type { PageContext } from "../../contract"
import { hubAt, incidentRow, NOW, ORG, ruleRow } from "../../kit/alert-test-rows"
import { overviewOf } from "./derive"
import { Message } from "./message"
import type { Model } from "./model"
import { init, update } from "./update"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const loaded = (): Model =>
	Arr.reduce(
		[
			Message.ReadClock({ nowMs: NOW }),
			Message.UpdatedRules({ orgId: ORG, rows: [ruleRow(1), ruleRow(2)] }),
			Message.UpdatedIncidents({ orgId: ORG, rows: [incidentRow()] }),
		],
		init(hubAt(), context).model,
		(model, message) => update(model, message, context).model,
	)

describe("overviewOf", () => {
	test("in the alert flows rollout, no rule is flagged as notifying nobody until the flows are read", () => {
		const flows: PageContext = { ...context, hasAlertFlows: true }
		const unrouted = { ...ruleRow(1), destination_ids_json: [] }
		const reading = Arr.reduce(
			[
				Message.ReadClock({ nowMs: NOW }),
				Message.UpdatedRules({ orgId: ORG, rows: [unrouted] }),
				Message.UpdatedIncidents({ orgId: ORG, rows: [] }),
			],
			init(hubAt(), flows).model,
			(model, message) => update(model, message, flows).model,
		)
		const flagged = (model: Model) =>
			Option.map(overviewOf(model), (overview) =>
				Arr.some(
					[...overview.derivedByRuleId.values()],
					(derived) => derived.attention.noDestinations,
				),
			)
		expect(flagged(reading)).toEqual(Option.some(false))
		// Read, with no flow routing it: now it is flagged.
		const read = update(
			reading,
			Message.CompletedFetchHubRoutingFlows({ flows: { _tag: "Loaded", flows: [] } }),
			flows,
		).model
		expect(flagged(read)).toEqual(Option.some(true))
	})

	test("a message that leaves the synced rows alone reuses the derived overview", () => {
		const model = loaded()
		const typed = update(model, Message.ChangedRulesQuery({ value: "pay" }), context).model
		expect(overviewOf(typed)).toBe(overviewOf(model))
	})

	test("a new rules snapshot derives a new overview", () => {
		const model = loaded()
		const before = overviewOf(model)
		const next = update(model, Message.UpdatedRules({ orgId: ORG, rows: [ruleRow(1)] }), context).model
		expect(Option.map(overviewOf(next), (data) => data.rules.length)).toEqual(Option.some(1))
		expect(overviewOf(next)).not.toBe(before)
	})
})
