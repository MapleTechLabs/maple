import { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import { DateTime, Order, Schema, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import type { AlertRuleStateRow } from "../collections/alerts"
import { deriveOverview } from "./overview"

const decodeRuleDoc = Schema.decodeUnknownSync(AlertRuleDocument)
const decodeIncidentDoc = Schema.decodeUnknownSync(AlertIncidentDocument)

const NOW = Date.parse("2026-07-06T12:00:00.000Z")
const DAY_MS = 24 * 60 * 60 * 1000
const iso = (msAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - msAgo))

const RULE_A = "00000000-0000-4000-8000-00000000000a"
const RULE_B = "00000000-0000-4000-8000-00000000000b"
const RULE_C = "00000000-0000-4000-8000-00000000000c"
const RULE_D = "00000000-0000-4000-8000-00000000000d"

function makeRule(overrides: Record<string, unknown> = {}): AlertRuleDocument {
	return decodeRuleDoc({
		id: RULE_A,
		name: "My rule",
		notes: null,
		notificationTemplate: null,
		enabled: true,
		severity: "warning",
		serviceNames: [],
		excludeServiceNames: [],
		environments: [],
		tags: [],
		groupBy: null,
		signalType: "error_rate",
		comparator: "gt",
		threshold: 0.05,
		thresholdUpper: null,
		windowMinutes: 5,
		minimumSampleCount: 0,
		consecutiveBreachesRequired: 2,
		breachesOutOf: null,
		evaluationIntervalMinutes: null,
		thresholds: [
			{ severity: "warning", value: 0.05, upper: null, recoveryValue: null, destinationIds: [] },
		],
		consecutiveHealthyRequired: 2,
		renotifyIntervalMinutes: 30,
		apdexThresholdMs: null,
		queryBuilderDraft: null,
		rawQuerySql: null,
		rawQueryReducer: null,
		destinationIds: ["00000000-0000-4000-8000-00000000dddd"],
		noDataBehavior: "skip",
		lastEvaluationError: null,
		lastEvaluationErrorKind: null,
		slowedIntervalMinutes: null,
		slowedAt: null,
		lastEvaluatedAt: iso(60_000),
		lastScheduledAt: iso(60_000),
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		createdBy: "user_test",
		updatedBy: "user_test",
		...overrides,
	})
}

function makeIncident(overrides: Record<string, unknown> = {}): AlertIncidentDocument {
	return decodeIncidentDoc({
		id: "00000000-0000-4000-8000-0000000000f1",
		ruleId: RULE_A,
		ruleName: "My rule",
		groupKey: null,
		signalType: "error_rate",
		severity: "warning",
		status: "open",
		comparator: "gt",
		threshold: 0.05,
		thresholdUpper: null,
		peakSeverity: null,
		firstTriggeredAt: iso(10 * 60_000),
		lastTriggeredAt: iso(60_000),
		resolvedAt: null,
		lastObservedValue: 0.2,
		lastSampleCount: 100,
		dedupeKey: "dedupe",
		lastDeliveredEventType: null,
		lastNotifiedAt: null,
		holdReason: null,
		heldSince: null,
		acknowledgedAt: null,
		acknowledgedByUserId: null,
		acknowledgedByName: null,
		acknowledgedVia: null,
		firstAcknowledgedAt: null,
		errorIssueId: null,
		silenceId: null,
		silencedAt: null,
		...overrides,
	})
}

function makeState(overrides: Partial<AlertRuleStateRow> = {}): AlertRuleStateRow {
	return {
		org_id: "org_test",
		rule_id: RULE_A,
		group_key: "__total__",
		consecutive_breaches: 0,
		consecutive_healthy: 2,
		last_status: "healthy",
		last_value: 0.01,
		last_sample_count: 100,
		last_evaluated_at: iso(60_000),
		last_error: null,
		updated_at: iso(60_000),
		...overrides,
	}
}

describe("deriveOverview", () => {
	it("orders rules newest-updated first and incidents newest-triggered first", () => {
		const overview = deriveOverview({
			rules: [
				makeRule({ id: RULE_A, updatedAt: iso(2 * DAY_MS) }),
				makeRule({ id: RULE_B, updatedAt: iso(60_000) }),
			],
			incidents: [
				makeIncident({
					id: "00000000-0000-4000-8000-0000000000f1",
					lastTriggeredAt: iso(3 * 60_000),
				}),
				makeIncident({ id: "00000000-0000-4000-8000-0000000000f2", lastTriggeredAt: iso(60_000) }),
			],
			states: [],
			deliveryEvents: [],
			now: NOW,
		})
		expect(Arr.map(overview.rules, (r) => r.id)).toEqual([RULE_B, RULE_A])
		expect(Arr.map(overview.incidents, (i) => i.id)).toEqual([
			"00000000-0000-4000-8000-0000000000f2",
			"00000000-0000-4000-8000-0000000000f1",
		])
	})

	it("derives per-rule statuses and tallies health counts", () => {
		const overview = deriveOverview({
			rules: [makeRule({ id: RULE_A }), makeRule({ id: RULE_B, enabled: false })],
			incidents: [makeIncident({ ruleId: RULE_A })],
			states: [makeState({ rule_id: RULE_A })],
			deliveryEvents: [],
			now: NOW,
		})
		expect(overview.derivedByRuleId.get(RULE_A)?.status).toBe("firing")
		expect(overview.derivedByRuleId.get(RULE_B)?.status).toBe("disabled")
		// Firing-with-destinations and disabled rules don't need attention.
		expect(overview.healthCounts).toEqual({ firing: 1, attention: 0, healthy: 0, disabled: 1 })
		expect(overview.openIncidents).toHaveLength(1)
		expect(overview.incidentsByRule.get(RULE_A)).toHaveLength(1)
	})

	it("a rule a live flow routes, or any rule while the flows are unread, is not flagged as notifying nobody", () => {
		const unrouted = {
			rules: [makeRule({ id: RULE_A, destinationIds: [] })],
			incidents: [],
			states: [makeState({ rule_id: RULE_A })],
			deliveryEvents: [],
			now: NOW,
		}
		expect(deriveOverview(unrouted).derivedByRuleId.get(RULE_A)?.attention.noDestinations).toBe(true)
		expect(
			deriveOverview({ ...unrouted, flowRoutedRuleIds: new Set([RULE_A]) }).derivedByRuleId.get(RULE_A)
				?.attention.noDestinations,
		).toBe(false)
		expect(
			deriveOverview({ ...unrouted, isFlowRoutingUnknown: true }).derivedByRuleId.get(RULE_A)?.attention
				.noDestinations,
		).toBe(false)
	})

	it("only counts open incidents toward firing", () => {
		const overview = deriveOverview({
			rules: [makeRule({ id: RULE_A })],
			incidents: [makeIncident({ ruleId: RULE_A, status: "resolved", resolvedAt: iso(30_000) })],
			states: [makeState({ rule_id: RULE_A })],
			deliveryEvents: [],
			now: NOW,
		})
		expect(overview.derivedByRuleId.get(RULE_A)?.status).toBe("healthy")
		expect(overview.openIncidents).toHaveLength(0)
		// Resolved incidents still show in the per-rule history map.
		expect(overview.incidentsByRule.get(RULE_A)).toHaveLength(1)
	})

	it("windows out resolved incidents older than 30d but always keeps open ones", () => {
		const overview = deriveOverview({
			rules: [makeRule({ id: RULE_A })],
			incidents: [
				makeIncident({ id: "00000000-0000-4000-8000-0000000000f1", lastTriggeredAt: iso(60_000) }),
				// Ancient but still open — must survive the window.
				makeIncident({
					id: "00000000-0000-4000-8000-0000000000f2",
					lastTriggeredAt: iso(45 * DAY_MS),
					peakSeverity: null,
					firstTriggeredAt: iso(46 * DAY_MS),
				}),
				// Ancient and resolved — dropped before any sorting/grouping.
				makeIncident({
					id: "00000000-0000-4000-8000-0000000000f3",
					status: "resolved",
					lastTriggeredAt: iso(31 * DAY_MS),
					peakSeverity: null,
					firstTriggeredAt: iso(32 * DAY_MS),
					resolvedAt: iso(31 * DAY_MS),
				}),
			],
			states: [],
			deliveryEvents: [],
			now: NOW,
		})
		expect(Arr.map(overview.incidents, (i) => i.id)).toEqual([
			"00000000-0000-4000-8000-0000000000f1",
			"00000000-0000-4000-8000-0000000000f2",
		])
	})

	it("spans a 24h timeline ending at now", () => {
		const overview = deriveOverview({
			rules: [],
			incidents: [],
			states: [],
			deliveryEvents: [],
			now: NOW,
		})
		expect(overview.timelineRange).toEqual({ min: NOW - DAY_MS, max: NOW })
	})

	it("hides monitors', SLOs' and audit detections' backing rules but keeps their incidents in the inbox", () => {
		const overview = deriveOverview({
			rules: [
				makeRule({ id: RULE_A }),
				makeRule({ id: RULE_B, signalType: "uptime", name: "API health" }),
				makeRule({ id: RULE_C, signalType: "slo_burn_rate", name: "SLO burn: Checkout" }),
				makeRule({ id: RULE_D, signalType: "audit", name: "Members added" }),
			],
			incidents: [
				makeIncident({ ruleId: RULE_B, ruleName: "API health", signalType: "uptime" }),
				makeIncident({ ruleId: RULE_C, ruleName: "SLO burn: Checkout", signalType: "slo_burn_rate" }),
				makeIncident({ ruleId: RULE_D, ruleName: "Members added", signalType: "audit" }),
			],
			states: [],
			deliveryEvents: [],
			now: NOW,
		})
		expect(Arr.map(overview.rules, (rule) => rule.id)).toEqual([RULE_A])
		expect(
			Arr.sort(
				Arr.map(overview.openIncidents, (incident) => incident.ruleName),
				Order.String,
			),
		).toEqual(["API health", "Members added", "SLO burn: Checkout"])
	})
})
