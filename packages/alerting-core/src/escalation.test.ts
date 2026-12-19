import { AlertDestinationId } from "@maple/primitives"
import type { EscalationSteps } from "@maple/domain/escalation-chains"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { type EscalationIncidentState, type EscalationRunPosition, planEscalationAdvance } from "./escalation"

const destinationIds = {
	slack: "00000000-0000-4000-8000-000000000001",
	pagerduty: "00000000-0000-4000-8000-000000000002",
	email: "00000000-0000-4000-8000-000000000003",
}
const destination = (name: keyof typeof destinationIds) => ({
	type: "destination" as const,
	destinationId: Schema.decodeSync(AlertDestinationId)(destinationIds[name]),
})

// Slack, wait 10; PagerDuty, wait 15; email, wait 15.
const steps: EscalationSteps = [
	{ targets: [destination("slack")], waitMinutes: 10 },
	{ targets: [destination("pagerduty")], waitMinutes: 15 },
	{ targets: [destination("email")], waitMinutes: 15 },
]

const T0 = Date.UTC(2026, 10, 6, 14, 0)
const minutes = (n: number) => T0 + n * 60_000

const run = (overrides: Partial<EscalationRunPosition> = {}): EscalationRunPosition => ({
	status: "active",
	steps,
	repeatCount: 0,
	stepIndex: 0,
	passIndex: 0,
	nextStepAt: T0,
	...overrides,
})

const firing: EscalationIncidentState = { open: true, acknowledged: false, silenced: false }

describe("planEscalationAdvance", () => {
	it("walks the email example: page at 14:10, stop at the 14:12 ack, never send step 3", () => {
		const atTen = planEscalationAdvance(
			run({ stepIndex: 1, nextStepAt: minutes(10) }),
			firing,
			minutes(10),
		)
		expect(atTen).toMatchObject({
			kind: "send",
			step: { targets: [{ destinationId: destinationIds.pagerduty }] },
		})
		const acked = { ...firing, acknowledged: true }
		expect(
			planEscalationAdvance(run({ stepIndex: 2, nextStepAt: minutes(25) }), acked, minutes(12)),
		).toEqual({
			kind: "pause",
		})
		expect(
			planEscalationAdvance(
				run({ status: "acknowledged", stepIndex: 2, nextStepAt: minutes(25) }),
				acked,
				minutes(30),
			),
		).toEqual({ kind: "wait" })
	})
})
