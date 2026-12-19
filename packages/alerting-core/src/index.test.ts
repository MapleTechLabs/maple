import { Result, Array as Arr } from "effect"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	alertDeliveryRetryDelayMs,
	canRetryAlertDelivery,
	evaluateAlertObservation,
	interleaveAlertRulesByTenant,
	makeAlertDeliveryKey,
	planAlertLifecycle as planAlertLifecycleEffect,
	projectAlertLifecycleEvent as projectAlertLifecycleEventResult,
	type AlertEvaluation,
} from "./index"

const planAlertLifecycle = (...args: Parameters<typeof planAlertLifecycleEffect>) =>
	Effect.runSync(planAlertLifecycleEffect(...args))

const breached: AlertEvaluation = {
	status: "breached",
	value: 11,
	sampleCount: 5,
	threshold: 10,
	thresholdUpper: null,
	comparator: "gt",
	reason: "above threshold",
	derivedFromNoData: false,
	levels: [{ severity: "warning", status: "breach" }],
}

const policy = {
	consecutiveBreachesRequired: 2,
	breachWindow: 2,
	consecutiveHealthyRequired: 2,
	renotifyIntervalMinutes: 10,
	severities: ["warning" as const],
}

const projectAlertLifecycleEvent = (input: Parameters<typeof projectAlertLifecycleEventResult>[0]) =>
	Result.getOrThrow(projectAlertLifecycleEventResult(input))

describe("evaluateAlertObservation", () => {
	it("marks a zero synthesized from no data so lifecycle resolution can fail closed", () => {
		expect(
			evaluateAlertObservation(
				{
					comparator: "gt",
					threshold: 10,
					thresholdUpper: null,
					tiers: [{ severity: "warning", value: 10, upper: null, recoveryValue: null }],
					minimumSampleCount: 0,
					noDataBehavior: "zero",
				},
				{ value: null, sampleCount: 0, hasData: false },
				"above threshold",
			),
		).toMatchObject({ status: "healthy", value: 0, derivedFromNoData: true })
	})
})

describe("planAlertLifecycle", () => {
	it("pages a reopen above the severity the earlier notification was for", () => {
		const tiered = { ...policy, severities: ["warning" as const, "critical" as const] }
		const critical: AlertEvaluation = {
			...breached,
			levels: [
				{ severity: "warning", status: "breach" },
				{ severity: "critical", status: "breach" },
			],
		}
		const reopen = (previousNotificationSeverity: "warning" | "critical") =>
			planAlertLifecycle({
				policy: tiered,
				evaluation: critical,
				state: { consecutiveBreaches: 1, consecutiveHealthy: 0, history: [10] },
				openIncident: null,
				nowMs: 600_000,
				previousNotificationAtMs: 300_000,
				previousNotificationSeverity,
			})

		expect(reopen("warning")).toMatchObject({
			transition: "opened",
			severity: "critical",
			eventType: "trigger",
			notificationSuppression: null,
		})
		expect(reopen("critical")).toMatchObject({
			transition: "opened",
			eventType: null,
			notificationSuppression: "flapping",
		})
	})

	it("never turns insufficient samples or invalid scalars into empty-window recovery", () => {
		for (const observation of [
			{ value: 5, sampleCount: 1, hasData: true },
			{ value: null, sampleCount: 3, hasData: true },
			{ value: Number.NaN, sampleCount: 3, hasData: true },
		]) {
			const evaluation = evaluateAlertObservation(
				{
					comparator: "gt",
					threshold: 10,
					thresholdUpper: null,
					tiers: [{ severity: "warning", value: 10, upper: null, recoveryValue: null }],
					minimumSampleCount: 2,
					noDataBehavior: "skip",
				},
				observation,
				"above threshold",
			)
			expect(evaluation.status).toBe("skipped")
			expect(evaluation.skipReason).not.toBe("no_data")
			const state = { consecutiveBreaches: 2, consecutiveHealthy: 1, history: [2, 0] }
			expect(
				planAlertLifecycle({
					policy,
					evaluation,
					state,
					openIncident: {
						severity: "warning" as const,
						firstTriggeredAtMs: 0,
						lastNotifiedAtMs: 0,
						lastDeliveredEventType: "trigger",
					},
					nowMs: 1_000,
					allowNoDataResolution: true,
				}),
			).toMatchObject({ transition: "none", hold: null, state })
		}
	})
})

describe("interleaveAlertRulesByTenant", () => {
	it("preserves each tenant's order while round-robining tenants", () => {
		const rows = [
			{ tenantId: "a", id: "a1" },
			{ tenantId: "a", id: "a2" },
			{ tenantId: "b", id: "b1" },
			{ tenantId: "a", id: "a3" },
			{ tenantId: "b", id: "b2" },
		]
		expect(
			Arr.map(
				interleaveAlertRulesByTenant(rows, (row) => row.tenantId),
				({ id }) => id,
			),
		).toEqual(["a1", "b1", "a2", "b2", "a3"])
	})
})

describe("delivery policy", () => {
	it("projects lifecycle intents into deterministic common CloudEvents", () => {
		const input = {
			tenantId: "org-1",
			ruleId: "rule-1",
			ruleName: "High errors",
			incidentId: "incident-1",
			eventType: "trigger" as const,
			incidentStatus: "open",
			groupKey: "checkout",
			signalType: "error_rate",
			severity: "critical",
			comparator: "gt" as const,
			threshold: 5,
			thresholdUpper: null,
			tiers: [{ severity: "warning", value: 5, upper: null, recoveryValue: null }],
			windowMinutes: 5,
			value: 7.2,
			sampleCount: 12,
			occurredAtMs: 1_786_131_720_123,
		}
		const event = projectAlertLifecycleEvent(input)
		expect(event).toEqual(projectAlertLifecycleEvent(input))
		expect(event).toMatchObject({
			type: "dev.maple.alert.lifecycle.trigger.v1",
			subject: "alert-incidents/incident-1",
			tenantid: "org-1",
			projectionid: "alert-lifecycle",
			data: { eventType: "trigger", incidentId: "incident-1" },
		})
		expect(() => projectAlertLifecycleEvent({ ...input, occurredAtMs: Number.MAX_SAFE_INTEGER })).toThrow(
			"outside the supported date range",
		)
	})

	it("builds stable idempotency keys", () => {
		expect(makeAlertDeliveryKey("incident", "destination", "trigger", 42)).toBe(
			"incident:destination:trigger:42",
		)
	})

	it("caps exponential retry delay and attempts", () => {
		expect(alertDeliveryRetryDelayMs(1, 123)).toBe(60_123)
		expect(alertDeliveryRetryDelayMs(5, 999)).toBe(900_999)
		expect(canRetryAlertDelivery(4, true)).toBe(true)
		expect(canRetryAlertDelivery(5, true)).toBe(false)
		expect(canRetryAlertDelivery(1, false)).toBe(false)
	})
})
