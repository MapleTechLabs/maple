// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type * as Policy from "@maple/domain/policy"
import { DateTime, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { anomalyIncidentRow, scopedAnomalyRuleRow } from "../model/shared/anomaly-test-fixtures"
import { type HubAt, incidentRow, NOW, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import { button, given, link, run, text } from "./scene"
import { ANALYST, LOADED, MEMBER } from "./states"

const ACKNOWLEDGED = incidentRow({
	id: "0199a003-0000-7000-8000-000000000002",
	rule_name: "Payment p95 latency",
	group_key: "checkout",
	acknowledged_at: DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000)),
	acknowledged_by_name: "Dana Kim",
	acknowledged_via: "slack",
})

/** One firing and one acknowledged incident, plus an open anomaly, read by `grants`. */
const loaded = (grants: ReadonlyArray<Policy.Permission>, at: HubAt = {}, audience?: "analyst") =>
	given({
		...LOADED,
		at,
		grants,
		audience,
		rules: [ruleRow(2, { name: "Payment p95 latency" }), scopedAnomalyRuleRow()],
		states: [stateRow(2, { last_status: "breached", last_value: 1840 })],
		incidents: [
			incidentRow({ rule_name: "Payment p95 latency" }),
			ACKNOWLEDGED,
			anomalyIncidentRow({
				n: 1,
				ruleN: 8,
				severity: "critical",
				service: "checkout",
				environment: "production",
			}),
		],
	})

describe("alerts inbox, analyst", () => {
	it("an analyst reads the open incidents and gets no acknowledge button on a row", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(ANALYST)
					s.expect(text(/1 acknowledged/)).toExist()
					s.expect(text(/^Acknowledged by Dana Kim ·/)).toExist()
					s.expect(button(/^Acknowledge /)).toBeAbsent()
					s.expect(button(/^Unacknowledge /)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an analyst's Incidents page has no New rule button, and a member's keeps it locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const analyst = yield* loaded(ANALYST, {}, "analyst")
					analyst.expect(link("New rule")).toBeAbsent()
					const member = yield* loaded(MEMBER)
					member.expect(button("New rule")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member gets a button to flip each row's acknowledgement", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(MEMBER)
					s.expect(button(/^Unacknowledge /)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the Anomalies view offers Acknowledge to a member and not to an analyst", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const analyst = yield* loaded(ANALYST, { signal: "anomaly" })
					analyst.expect(text(/^1 firing/)).toExist()
					analyst.expect(button(/^Acknowledge /)).toBeAbsent()
					const member = yield* loaded(MEMBER, { signal: "anomaly" })
					member.expect(button(/^Acknowledge /)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
