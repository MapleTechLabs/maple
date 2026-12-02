// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { rowToAlertIncidentDocument } from "@maple/web-data/collections/alerts"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { anomalyIncidentRow, anomalyWire } from "../../../../page/alerts/shared/anomaly-test-fixtures"
import { budgetIncidentRow } from "../../../../page/alerts/shared/slo-test-fixtures"
import { incidentRow, INCIDENT_ID, NOW, ruleRow, stateRow } from "../../../../page/kit/alert-test-rows"
import { incidentAnswer } from "./fixture-wire"
import { incidentViewOf, investigationPayload, patchedRows, silenceScopeOf } from "./derive"

const SPIKE = {
	n: 3,
	ruleN: 7,
	severity: "critical",
	service: "checkout",
	environment: "production",
} as const
const doc = (row: Parameters<typeof rowToAlertIncidentDocument>[0]) =>
	Option.getOrThrow(rowToAlertIncidentDocument(row))

describe("alert incident derivations", () => {
	it("an anomaly's investigation sends the detector's readings, never severity codes, and none before they load", () => {
		const incident = doc(anomalyIncidentRow(SPIKE))
		const before = JSON.stringify(investigationPayload(incident, null).snapshot?.facts)
		expect(before).not.toMatch(/Critical|Warning|Threshold/)
		const facts = JSON.stringify(
			investigationPayload(incident, anomalyWire(3, "error_spike", "critical", "checkout")).snapshot
				?.facts,
		)
		expect(facts).toContain("Baseline")
		expect(facts).toContain("Error frequency increase")
	})

	it("a spent SLO budget sends the share used, with no threshold", () => {
		const facts =
			investigationPayload(doc(budgetIncidentRow({ id: INCIDENT_ID })), null).snapshot?.facts ?? []
		expect(Arr.map(facts, (fact) => fact.label)).toEqual(["Signal", "Observed"])
	})

	it("an anomaly incident silences its service and environment; a deleted rule's, the whole rule", () => {
		const anomaly = incidentViewOf({
			incidentId: anomalyIncidentRow(SPIKE).id,
			incidents: [anomalyIncidentRow(SPIKE)],
			rules: [],
			states: [],
			nowMs: NOW,
		})
		expect(Option.map(anomaly, (view) => silenceScopeOf(view).matchers)).toEqual(
			Option.some({ rule_ids: [ruleRow(7).id], services: ["checkout"], environments: ["production"] }),
		)
		const orphan = incidentViewOf({
			incidentId: INCIDENT_ID,
			incidents: [incidentRow()],
			rules: [],
			states: [],
			nowMs: NOW,
		})
		expect(Option.map(orphan, silenceScopeOf)).toEqual(
			Option.some({ _tag: "Fixed", label: "Rule 2", matchers: { rule_ids: [ruleRow(2).id] } }),
		)
	})

	it("a monitor's or anomaly's incident replays no query; a threshold rule's does", () => {
		const view = (row = incidentRow(), rule = ruleRow(2)) =>
			Option.getOrThrow(
				incidentViewOf({
					incidentId: row.id,
					incidents: [row],
					rules: [rule],
					states: [stateRow(2)],
					nowMs: NOW,
				}),
			)
		expect(Option.isSome(view().payload)).toBe(true)
		expect(Option.isSome(view().checksQuery)).toBe(true)
		const uptime = view(incidentRow({ signal_type: "uptime" }), ruleRow(2, { signal_type: "uptime" }))
		expect(Option.isNone(uptime.payload) && Option.isNone(uptime.checksQuery)).toBe(true)
	})

	it("an answered write lies over the synced row only until that row moves on", () => {
		const row = incidentRow()
		const patch = {
			incident: incidentAnswer({ status: "resolved" }),
			kind: "resolved" as const,
			rowUpdatedAt: row.updated_at,
		}
		expect(patchedRows([row], row.id, patch)?.[0]?.status).toBe("resolved")
		const moved = incidentRow({ updated_at: new Date(NOW).toISOString() })
		expect(patchedRows([moved], row.id, patch)?.[0]?.status).toBe("open")
	})
})
