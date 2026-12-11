import { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import { Schema, Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"

import { defaultRuleForm } from "./form-utils"
import {
	blindSpots,
	fireLanes,
	headroomTone,
	incidentScope,
	incidentSubline,
	incidentTitle,
	incidentValues,
	ruleBucket,
	ruleConditionSummary,
	ruleHeadroom,
	ruleRibbon,
} from "./overview-derive"
import { builtinToQueryDraft } from "./rule-modes"
import type { DerivedRuleStatus } from "./rule-status"

const decodeRule = Schema.decodeUnknownSync(AlertRuleDocument)
const decodeIncident = Schema.decodeUnknownSync(AlertIncidentDocument)

const NOW = Date.parse("2026-07-06T12:00:00.000Z")
const HOUR = 60 * 60 * 1000
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()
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

describe("incident lines", () => {
	const uptime = (overrides: Record<string, unknown> = {}) =>
		makeIncident({
			ruleName: "checkout-api",
			signalType: "uptime",
			comparator: "gte",
			threshold: 1,
			lastObservedValue: 1,
			status: "open",
			resolvedAt: null,
			groupKey: "__total__",
			...overrides,
		})

	it("names an uptime incident by its monitor, down or back up, with no threshold", () => {
		expect(incidentTitle(uptime())).toBe("checkout-api is down")
		expect(incidentTitle(uptime({ status: "resolved", resolvedAt: iso(HOUR) }))).toBe(
			"checkout-api is back up",
		)
		expect(incidentValues(uptime())).toEqual({ now: "Down", threshold: "–" })
	})

	it("names a certificate incident as a certificate warning, never the monitor down", () => {
		const certificate = (overrides: Record<string, unknown> = {}) =>
			uptime({
				groupKey: "__tls_certificate__",
				lastObservedValue: 0.5,
				severity: "warning",
				...overrides,
			})
		expect([incidentTitle(certificate()), incidentValues(certificate()).now]).toEqual([
			"checkout-api: certificate expires soon",
			"Expiring",
		])
		expect(incidentTitle(certificate({ status: "resolved", resolvedAt: iso(HOUR) }))).toBe(
			"checkout-api: certificate renewed",
		)
	})

	it("shows an uptime incident's group only when it is a service", () => {
		expect(incidentScope(uptime())).toBeNull()
		expect(incidentScope(uptime({ groupKey: "checkout" }))).toBe("checkout")
	})

	it("names an SLO incident by its SLO, never the ungrouped key", () => {
		const slo = (overrides: Record<string, unknown> = {}) =>
			makeIncident({
				ruleName: "SLO burn: Checkout API",
				signalType: "slo_burn_rate",
				comparator: "gte",
				threshold: 6,
				lastObservedValue: 16.1,
				status: "open",
				resolvedAt: null,
				groupKey: "__total__",
				...overrides,
			})
		expect(incidentTitle(slo())).toBe("Checkout API is burning its error budget")
		expect(incidentTitle(slo({ status: "resolved", resolvedAt: iso(HOUR) }))).toBe(
			"Checkout API stopped burning its error budget",
		)
		expect(incidentScope(slo())).toBeNull()
		expect(incidentValues(slo())).toEqual({ now: "16.1x", threshold: "6.0x" })
	})

	it("names an SLO's budget incident as a spent budget, never a burn, a factor or its group key", () => {
		const budget = (overrides: Record<string, unknown> = {}) =>
			makeIncident({
				ruleName: "SLO burn: Checkout API",
				signalType: "slo_burn_rate",
				severity: "warning",
				comparator: "gte",
				threshold: 1,
				lastObservedValue: 1.35,
				status: "open",
				resolvedAt: null,
				groupKey: "__slo_budget__",
				...overrides,
			})
		expect(incidentTitle(budget())).toBe("Checkout API has spent its error budget")
		expect(incidentValues(budget())).toEqual({ now: "Spent", threshold: "–" })
		expect(incidentScope(budget())).toBeNull()
		expect(incidentSubline(budget())).toBe("SLO burn: Checkout API")
		const resolved = budget({ status: "resolved", resolvedAt: iso(HOUR), lastObservedValue: 0.9 })
		expect(incidentTitle(resolved)).toBe("Checkout API has error budget left again")
		expect(incidentValues(resolved).now).toBe("Recovered")
	})

	it("keeps a telemetry incident's signal, value, group and threshold", () => {
		const incident = makeIncident({ groupKey: "checkout", status: "open", resolvedAt: null })
		expect(incidentTitle(incident)).toBe("Error rate 8.0% on checkout")
		expect(incidentScope(incident)).toBe("checkout")
		expect(incidentValues(incident)).toEqual({ now: "8.0%", threshold: "5.0%" })
		expect(incidentSubline(incident)).toBe("High error rate · checkout")
	})

	it("titles an ungrouped telemetry incident without a group, whichever way storage spells ungrouped", () => {
		const ungrouped = (groupKey: string | null) =>
			makeIncident({ groupKey, status: "open", resolvedAt: null })
		expect(incidentTitle(ungrouped(null))).toBe("Error rate 8.0%")
		expect(incidentTitle(ungrouped("__total__"))).toBe("Error rate 8.0%")
	})

	it("shows an anomaly incident's stored label, never its incident-id group key", () => {
		const anomaly = (groupLabel?: string) =>
			makeIncident({
				signalType: "anomaly",
				ruleName: "Anomaly detection",
				groupKey: "00000000-0000-4000-8000-00000000a001",
				lastObservedValue: 2,
				status: "open",
				resolvedAt: null,
				...Option.match(Option.fromUndefinedOr(groupLabel), {
					onNone: () => undefined,
					onSome: (groupLabel) => ({ groupLabel }),
				}),
			})
		expect(incidentTitle(anomaly("checkout (production)"))).toBe("Anomaly on checkout (production)")
		expect(incidentScope(anomaly("checkout (production)"))).toBe("checkout (production)")
		expect(incidentTitle(anomaly())).toBe("Anomaly")
		expect(incidentScope(anomaly())).toBeNull()
		// The severity is the reading; the detector's threshold is not the rule's to show.
		expect(incidentValues(anomaly())).toEqual({ now: "Critical", threshold: null })
	})

	it("names a raw SQL incident by its rule, with the group under it", () => {
		const incident = makeIncident({
			signalType: "raw_query",
			ruleName: "Org telemetry newly refused",
			groupKey: "org_a",
			threshold: 0.9,
			lastObservedValue: 1,
		})
		expect(incidentTitle(incident)).toBe("Org telemetry newly refused")
		expect(incidentSubline(incident)).toBe("Raw SQL · org_a")
	})
})

describe("ruleBucket", () => {
	it("puts an unrouted healthy rule in blind and a firing one in firing", () => {
		expect(
			ruleBucket(
				derived({
					attention: { noDestinations: true, recentDeliveryFailure: false, slowedDown: false },
				}),
			),
		).toBe("blind")
		expect(
			ruleBucket(
				derived({
					status: "firing",
					attention: { noDestinations: true, recentDeliveryFailure: false, slowedDown: false },
				}),
			),
		).toBe("firing")
	})
})

describe("ruleHeadroom", () => {
	it("reports a breach and no headroom above a > threshold", () => {
		const meter = ruleHeadroom(makeRule(), 0.08)
		expect(meter.breached).toBe(true)
		expect(meter.headroom).toBeLessThan(0)
		expect(meter.fill).toBeGreaterThan(meter.ticks[0] ?? 1)
	})

	it("measures headroom from below for a < threshold", () => {
		const meter = ruleHeadroom(
			makeRule({ comparator: "lt", signalType: "throughput", threshold: 100 }),
			150,
		)
		expect(meter.breached).toBe(false)
		expect(meter.headroom).toBeCloseTo(0.5)
	})

	it("agrees with the evaluator that a range without an upper bound never breaches", () => {
		const meter = ruleHeadroom(
			makeRule({ comparator: "between", threshold: 0.05, thresholdUpper: null }),
			0.05,
		)
		expect(meter.breached).toBe(false)
	})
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

describe("ruleRibbon", () => {
	it("marks only the cells an incident overlaps", () => {
		const cells = ruleRibbon(
			[makeIncident({ severity: "warning" })],
			{ min: NOW - 24 * HOUR, max: NOW },
			4,
		)
		expect(cells).toEqual(["quiet", "quiet", "quiet", "warning"])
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

	it("draws one tone everywhere: neutral, warning under a tenth left, error once breached", () => {
		const ceiling = makeRule({ comparator: "gt", threshold: 0.05 })
		const floor = makeRule({ comparator: "lt", threshold: 0.05 })
		expect(headroomTone(ruleHeadroom(ceiling, 0.03))).toBe("neutral")
		expect(headroomTone(ruleHeadroom(ceiling, 0.042))).toBe("neutral")
		expect(headroomTone(ruleHeadroom(ceiling, 0.046))).toBe("warning")
		expect(headroomTone(ruleHeadroom(ceiling, 0.063))).toBe("error")
		expect(headroomTone(ruleHeadroom(floor, 0.063))).toBe("neutral")
		expect(headroomTone(ruleHeadroom(floor, 0.054))).toBe("warning")
		expect(headroomTone(ruleHeadroom(floor, 0.04))).toBe("error")
		// A range has no single direction: neutral until it is breached.
		expect(headroomTone({ breached: false, isNear: false })).toBe("neutral")
	})
})

describe("blindSpots", () => {
	it("lists errors before unrouted rules and skips disabled ones", () => {
		const erroring = makeRule({ id: "00000000-0000-4000-8000-000000000001" })
		const unrouted = makeRule({ id: "00000000-0000-4000-8000-000000000002" })
		const disabled = makeRule({ id: "00000000-0000-4000-8000-000000000003", enabled: false })
		const spots = blindSpots(
			[unrouted, erroring, disabled],
			new Map([
				[erroring.id, derived({ status: "error", reason: "boom" })],
				[
					unrouted.id,
					derived({
						attention: { noDestinations: true, recentDeliveryFailure: false, slowedDown: false },
					}),
				],
				[disabled.id, derived({ status: "disabled" })],
			]),
		)
		expect(Arr.map(spots, (s) => [s.rule.id, s.kind])).toEqual([
			[erroring.id, "error"],
			[unrouted.id, "unrouted"],
		])
	})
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

describe("ruleConditionSummary", () => {
	it("prints a builder error-rate threshold as a percent and names the aggregation", () => {
		const rule = makeRule({
			signalType: "builder_query",
			threshold: 0.05,
			queryBuilderDraft: builtinToQueryDraft(defaultRuleForm()),
		})
		expect(ruleConditionSummary(rule)).toBe("error rate > 5.0% · 5m")
	})
})

describe("anomaly rules in the rules list", () => {
	it("reads an anomaly rule's scope instead of a threshold, all of it when unscoped", () => {
		expect(ruleConditionSummary(makeRule({ signalType: "anomaly" }))).toBe(
			"Anomaly · all services · all environments · all signals",
		)
		expect(
			ruleConditionSummary(
				makeRule({
					signalType: "anomaly",
					serviceNames: ["checkout"],
					environments: ["production"],
					anomalySignals: ["error_rate", "latency_p95"],
				}),
			),
		).toBe("Anomaly · checkout · production · Error rate, p95 latency")
	})
})
