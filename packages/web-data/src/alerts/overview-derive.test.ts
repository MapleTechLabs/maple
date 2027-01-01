import { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import { DateTime, Schema, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"

import { formatSignalValue } from "./form-utils"
import { createQueryDraft } from "@maple/query-client/query-builder"
import { blindSpots, fireLanes, incidentTitle, incidentValues, ruleHeadroom } from "./overview-derive"
import { parseEpochMs } from "../lib/parse-epoch-ms"

import type { DerivedRuleStatus } from "./rule-status"

const decodeRule = Schema.decodeUnknownSync(AlertRuleDocument)
const decodeIncident = Schema.decodeUnknownSync(AlertIncidentDocument)

const NOW = parseEpochMs("2026-07-06T12:00:00.000Z")
const HOUR = 60 * 60 * 1000
const iso = (msAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - msAgo))
const RULE_ID = "00000000-0000-4000-8000-000000000000"

function makeRule(overrides: Record<string, unknown> = {}): AlertRuleDocument {
	return decodeRule({
		id: RULE_ID,
		name: "High error rate",
		notes: null,
		notificationTemplate: null,
		enabled: true,
		severity: "critical",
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
		consecutiveBreachesRequired: 1,
		breachesOutOf: null,
		evaluationIntervalMinutes: null,
		thresholds: [
			{ severity: "critical", value: 0.05, upper: null, recoveryValue: null, destinationIds: [] },
		],
		consecutiveHealthyRequired: 1,
		renotifyIntervalMinutes: 30,
		apdexThresholdMs: null,
		queryBuilderDraft: null,
		rawQuerySql: null,
		rawQueryReducer: null,
		destinationIds: [],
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
	return decodeIncident({
		id: "00000000-0000-4000-8000-0000000000aa",
		ruleId: RULE_ID,
		ruleName: "High error rate",
		groupKey: null,
		signalType: "error_rate",
		severity: "critical",
		status: "resolved",
		comparator: "gt",
		threshold: 0.05,
		thresholdUpper: null,
		peakSeverity: null,
		firstTriggeredAt: iso(6 * HOUR),
		lastTriggeredAt: iso(5 * HOUR),
		resolvedAt: iso(4 * HOUR),
		lastObservedValue: 0.08,
		lastSampleCount: 100,
		dedupeKey: "k",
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

const derived = (overrides: Partial<DerivedRuleStatus> = {}): DerivedRuleStatus => ({
	status: "healthy",
	attention: { noDestinations: false, recentDeliveryFailure: false, slowedDown: false },
	reason: null,
	...overrides,
})

it("labels AI alerts by severity regardless of notification delivery", () => {
	const incident = makeIncident({ signalType: "smart_alert", status: "open", resolvedAt: null })
	expect(incidentValues(incident).now).toBe("Critical")
	expect(incidentValues({ ...incident, severity: "warning" }).now).toBe("Warning")
	expect(incidentValues({ ...incident, status: "resolved" }).now).toBe("Resolved")
	expect(formatSignalValue("smart_alert", 2)).toBe("Critical")
})

it("reads a builder query's values in the unit its rule measures", () => {
	const fields = {
		signalType: "builder_query",
		queryBuilderDraft: { ...createQueryDraft(0), dataSource: "traces", aggregation: "error_rate" },
	}
	const rule = makeRule(fields)
	const incident = makeIncident({ signalType: "builder_query" })
	expect(incidentValues(incident, rule)).toEqual({ now: "8.0%", threshold: "5.0%" })
	// A deleted rule leaves nothing to say what the query measured.
	expect(incidentValues(incident, null)).toEqual({ now: "0.08", threshold: "0.05" })
	// Nor does a rule edited since: it may have counted when this incident opened.
	expect(incidentValues(incident, makeRule({ ...fields, updatedAt: iso(HOUR) }))).toEqual({
		now: "0.08",
		threshold: "0.05",
	})
})

it("says a monitor is back up only when a check saw it", () => {
	const outage = { signalType: "uptime", ruleName: "checkout-api", status: "resolved" } as const
	expect(incidentTitle(makeIncident({ ...outage, lastObservedValue: 0 }))).toBe("checkout-api is back up")
	expect(incidentTitle(makeIncident({ ...outage, lastObservedValue: 1 }))).toBe(
		"checkout-api: incident resolved",
	)
})

describe("fireLanes", () => {
	it("clips bars to the window and skips incidents outside it", () => {
		const lanes = fireLanes(
			[
				makeIncident(),
				makeIncident({
					id: "00000000-0000-4000-8000-0000000000bb",
					firstTriggeredAt: iso(48 * HOUR),
					resolvedAt: iso(47 * HOUR),
				}),
			],
			{ min: NOW - 24 * HOUR, max: NOW },
		)
		expect(lanes).toHaveLength(1)
		expect(lanes[0]?.bars).toHaveLength(1)
		expect(lanes[0]?.bars[0]?.start).toBeCloseTo(18 / 24)
		expect(lanes[0]?.bars[0]?.end).toBeCloseTo(20 / 24)
	})
})

describe("ruleHeadroom near firing", () => {
	it("calls a value near when under a tenth of the threshold is left, for floors and ceilings alike", () => {
		const ceiling = makeRule({ comparator: "gt", threshold: 0.05 })
		const floor = makeRule({ comparator: "lt", threshold: 0.05 })
		expect(ruleHeadroom(ceiling, 0.046).isNear).toBe(true)
		// 4.2% against a 5% ceiling leaves 16%: not near.
		expect(ruleHeadroom(ceiling, 0.042).isNear).toBe(false)
		expect(ruleHeadroom(ceiling, 0.063).isNear).toBe(true)
		// 6.3% against a 5% floor leaves 26%: healthy, not near.
		expect(ruleHeadroom(floor, 0.063).isNear).toBe(false)
		expect(ruleHeadroom(floor, 0.054).isNear).toBe(true)
	})
})

describe("blindSpots", () => {
	it("lists a slowed-down rule after the ones that reach nobody, and as unrouted when it reaches nobody", () => {
		const slowed = makeRule({
			id: "00000000-0000-4000-8000-000000000004",
			slowedIntervalMinutes: 5,
			slowedAt: iso(HOUR),
		})
		const slowedUnrouted = makeRule({
			id: "00000000-0000-4000-8000-000000000005",
			slowedIntervalMinutes: 5,
			slowedAt: iso(HOUR),
		})
		const unrouted = makeRule({ id: "00000000-0000-4000-8000-000000000002" })
		const spots = blindSpots(
			[slowed, slowedUnrouted, unrouted],
			new Map([
				[
					slowed.id,
					derived({
						attention: { noDestinations: false, recentDeliveryFailure: false, slowedDown: true },
					}),
				],
				[
					slowedUnrouted.id,
					derived({
						attention: { noDestinations: true, recentDeliveryFailure: false, slowedDown: true },
					}),
				],
				[
					unrouted.id,
					derived({
						attention: { noDestinations: true, recentDeliveryFailure: false, slowedDown: false },
					}),
				],
			]),
		)
		expect(Arr.map(spots, (s) => [s.rule.id, s.kind])).toEqual([
			[slowedUnrouted.id, "unrouted"],
			[unrouted.id, "unrouted"],
			[slowed.id, "slowed"],
		])
		expect(spots[2]?.detail).toBe("Checked every 5 min because its query kept hitting its limit")
	})
})
