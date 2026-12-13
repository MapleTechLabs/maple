import { AlertRuleDocument } from "@maple/domain/http"
import { DateTime, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { AlertRuleStateRow } from "../collections/alerts"
import { deriveRuleStatus, needsAttention, staleThresholdMs, worstState } from "./rule-status"

const decodeRuleDoc = Schema.decodeUnknownSync(AlertRuleDocument)

const NOW = Date.parse("2026-07-06T12:00:00.000Z")
const iso = (msAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - msAgo))

function makeRule(overrides: Record<string, unknown> = {}): AlertRuleDocument {
	return decodeRuleDoc({
		id: "00000000-0000-4000-8000-000000000000",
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
		evaluationIntervalMinutes: null,
		minimumSampleCount: 0,
		consecutiveBreachesRequired: 2,
		breachesOutOf: null,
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

function makeState(overrides: Partial<AlertRuleStateRow> = {}): AlertRuleStateRow {
	return {
		org_id: "org_test",
		rule_id: "00000000-0000-4000-8000-000000000000",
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

const incident = { status: "open" } as never

const derive = (
	overrides: {
		rule?: AlertRuleDocument
		states?: AlertRuleStateRow[]
		openIncidents?: ReadonlyArray<never>
		deliveryEvents?: ReadonlyArray<{ status: string }>
	} = {},
) =>
	deriveRuleStatus({
		rule: overrides.rule ?? makeRule(),
		states: overrides.states ?? [makeState()],
		openIncidents: overrides.openIncidents ?? [],
		deliveryEvents: (overrides.deliveryEvents ?? []) as never,
		now: NOW,
	})

describe("deriveRuleStatus", () => {
	it("is healthy for a recently evaluated clean rule", () => {
		expect(derive().status).toBe("healthy")
	})

	it("reads an idle default anomaly rule with only its heartbeat state as healthy", () => {
		const anomalyRule = makeRule({
			signalType: "anomaly",
			comparator: "gte",
			threshold: 1,
			evaluationIntervalMinutes: 1,
			destinationIds: [],
			thresholds: [
				{ severity: "warning", value: 1, upper: null, recoveryValue: null, destinationIds: [] },
			],
			lastEvaluatedAt: null,
		})
		const heartbeat = makeState({ group_key: "__total__", last_value: 0, last_sample_count: 1 })
		const result = derive({ rule: anomalyRule, states: [heartbeat] })
		expect(result.status).toBe("healthy")
		// Unrouted by design, so not a blind spot either.
		expect(needsAttention(result)).toBe(false)
		expect(derive({ rule: anomalyRule, states: [] }).status).toBe("stale")
	})

	it("flags a rule the scheduler slowed down, without calling it unhealthy", () => {
		const result = derive({ rule: makeRule({ slowedIntervalMinutes: 5, slowedAt: iso(60_000) }) })
		expect(result.status).toBe("healthy")
		expect(result.attention.slowedDown).toBe(true)
		expect(needsAttention(result)).toBe(true)
	})

	it("disabled outranks everything", () => {
		const result = derive({
			rule: makeRule({ enabled: false, lastEvaluationError: "boom" }),
			openIncidents: [incident],
		})
		expect(result.status).toBe("disabled")
	})

	it("firing outranks error", () => {
		const result = derive({
			states: [makeState({ last_error: "query failed" })],
			openIncidents: [incident],
		})
		expect(result.status).toBe("firing")
	})

	it("a rule an alert flow routes fires while a group's episode is open, with no incident of its own", () => {
		const states = [makeState({ signal_since: iso(60_000) }), makeState({ group_key: "web" })]
		const routed = deriveRuleStatus({
			rule: makeRule(),
			states,
			openIncidents: [],
			deliveryEvents: [],
			now: NOW,
			isFlowRouted: true,
		})
		expect(routed.status).toBe("firing")
		expect(routed.reason).toBe("1 group breaching, handled by an alert flow")
		// The same episode on a rule no live flow routes says nothing of a flow.
		expect(derive({ states }).status).toBe("healthy")
		// A failing check keeps its error ahead of the episode.
		const failing = deriveRuleStatus({
			rule: makeRule(),
			states: [makeState({ signal_since: iso(60_000), last_error: "query failed" })],
			openIncidents: [],
			deliveryEvents: [],
			now: NOW,
			isFlowRouted: true,
		})
		expect(failing.status).toBe("error")
	})

	it("surfaces evaluation errors from state rows with the message as reason", () => {
		const result = derive({ states: [makeState({ last_error: "Unknown column Foo" })] })
		expect(result.status).toBe("error")
		expect(result.reason).toBe("Unknown column Foo")
	})

	it("falls back to the rule document error when states are unavailable (non-Electric)", () => {
		const result = derive({ rule: makeRule({ lastEvaluationError: "boom" }), states: [] })
		expect(result.status).toBe("error")
	})

	it("marks never-evaluated rules stale", () => {
		const result = derive({
			rule: makeRule({ lastEvaluatedAt: null }),
			states: [makeState({ last_evaluated_at: null })],
		})
		expect(result.status).toBe("stale")
		expect(result.reason).toBe("Never evaluated")
	})

	it("marks rules stale past 3x the state heartbeat", () => {
		const rule = makeRule({
			lastEvaluatedAt: iso(
				staleThresholdMs({
					windowMinutes: 5,
					evaluationIntervalMinutes: null,
					slowedIntervalMinutes: null,
				}) + 60_000,
			),
		})
		const result = derive({
			rule,
			states: [makeState({ last_evaluated_at: rule.lastEvaluatedAt })],
		})
		expect(result.status).toBe("stale")
	})

	it("waits three of a rule's own check intervals before calling it stale", () => {
		const hourly = { windowMinutes: 60, evaluationIntervalMinutes: 60 }
		const checkedAgo = (minutes: number) =>
			derive({
				rule: makeRule({ ...hourly, lastEvaluatedAt: iso(minutes * 60_000) }),
				states: [makeState({ last_evaluated_at: iso(minutes * 60_000) })],
			}).status
		expect(checkedAgo(50)).toBe("healthy")
		expect(checkedAgo(3 * 60 + 1)).toBe("stale")
	})

	it("waits three of a slowed-down rule's intervals before calling it stale", () => {
		const slowed = { windowMinutes: 30, evaluationIntervalMinutes: null, slowedIntervalMinutes: 30 }
		const checkedAgo = (minutes: number) =>
			derive({
				rule: makeRule({ ...slowed, lastEvaluatedAt: iso(minutes * 60_000) }),
				states: [makeState({ last_evaluated_at: iso(minutes * 60_000) })],
			}).status
		expect(checkedAgo(40)).toBe("healthy")
		expect(checkedAgo(3 * 30 + 1)).toBe("stale")
	})

	it("applies the same missed-tick SLA regardless of the rule's window", () => {
		// The scheduler checks a rule every 1-5 minutes whatever its window, so
		// staleness does not scale with the window. Scaling
		// staleness by it hid a dead scheduler for 72h on a 24h-window rule.
		const gap =
			staleThresholdMs({
				windowMinutes: 5,
				evaluationIntervalMinutes: null,
				slowedIntervalMinutes: null,
			}) + 60_000
		for (const windowMinutes of [5, 60, 1440]) {
			const rule = makeRule({ windowMinutes, lastEvaluatedAt: iso(gap) })
			const result = derive({
				rule,
				states: [makeState({ last_evaluated_at: rule.lastEvaluatedAt })],
			})
			expect(result.status).toBe("stale")
		}
		// And a fresh evaluation is healthy at every window size.
		for (const windowMinutes of [5, 1440]) {
			const rule = makeRule({ windowMinutes, lastEvaluatedAt: iso(60_000) })
			const result = derive({
				rule,
				states: [makeState({ last_evaluated_at: rule.lastEvaluatedAt })],
			})
			expect(result.status).toBe("healthy")
		}
	})

	it("reports no-data only when every group last skipped", () => {
		expect(derive({ states: [makeState({ last_status: "skipped" })] }).status).toBe("no-data")
		expect(
			derive({
				states: [makeState({ last_status: "skipped" }), makeState({ group_key: "svc-b" })],
			}).status,
		).toBe("healthy")
	})

	it("names too few samples as the reason, not no data, when every skip saw some", () => {
		const rule = makeRule({ minimumSampleCount: 20 })
		const fewSamples = derive({
			rule,
			states: [makeState({ last_status: "skipped", last_value: 0.063, last_sample_count: 4 })],
		})
		expect(fewSamples.status).toBe("few-samples")
		expect(fewSamples.reason).toBe("Every recent check had under 20 samples")
		expect(needsAttention(fewSamples)).toBe(true)

		// An empty window counts zero samples: that is no data, whatever the minimum.
		const empty = derive({
			rule,
			states: [makeState({ last_status: "skipped", last_value: null, last_sample_count: 0 })],
		})
		expect(empty.status).toBe("no-data")
		expect(empty.reason).toBe("All recent checks were skipped (no data)")

		const mixed = derive({
			rule,
			states: [
				makeState({ last_status: "skipped", last_sample_count: 4 }),
				makeState({
					group_key: "svc-b",
					last_status: "skipped",
					last_value: null,
					last_sample_count: 0,
				}),
			],
		})
		expect(mixed.status).toBe("no-data")
		expect(mixed.reason).toBe(
			"All recent checks were skipped: 1 group under 20 samples, the rest with no data",
		)
	})

	it("does not flag a rule a live alert flow routes as notifying nobody", () => {
		const result = deriveRuleStatus({
			rule: makeRule({ destinationIds: [] }),
			states: [makeState()],
			openIncidents: [],
			deliveryEvents: [],
			now: NOW,
			isFlowRouted: true,
		})
		expect(result.attention.noDestinations).toBe(false)
	})

	it("flags missing destinations and delivery failures as attention", () => {
		const result = derive({
			rule: makeRule({ destinationIds: [] }),
			deliveryEvents: [{ status: "failed" }],
		})
		expect(result.status).toBe("healthy")
		expect(result.attention.noDestinations).toBe(true)
		expect(result.attention.recentDeliveryFailure).toBe(true)
		expect(needsAttention(result)).toBe(true)
	})

	it("counts an escalation chain alone as routing the rule", () => {
		const tier = {
			severity: "critical",
			value: 0.1,
			upper: null,
			recoveryValue: null,
			destinationIds: [],
		}
		const chained = derive({
			rule: makeRule({
				destinationIds: [],
				thresholds: [{ ...tier, escalationChainId: "00000000-0000-4000-8000-00000000cccc" }],
			}),
		})
		expect(chained.attention.noDestinations).toBe(false)
		const unrouted = derive({ rule: makeRule({ destinationIds: [], thresholds: [tier] }) })
		expect(unrouted.attention.noDestinations).toBe(true)
	})
})

describe("worstState", () => {
	it("prefers breached over error over skipped over healthy", () => {
		const healthy = makeState()
		const skipped = makeState({ group_key: "a", last_status: "skipped" })
		const errored = makeState({ group_key: "b", last_error: "boom" })
		const breached = makeState({ group_key: "c", last_status: "breached" })
		expect(worstState([healthy, skipped, errored, breached])).toBe(breached)
		expect(worstState([healthy, skipped, errored])).toBe(errored)
		expect(worstState([healthy, skipped])).toBe(skipped)
		expect(worstState([])).toBeNull()
	})

	it("breaks ties by most recent evaluation", () => {
		const older = makeState({ group_key: "a", last_evaluated_at: iso(600_000) })
		const newer = makeState({ group_key: "b", last_evaluated_at: iso(30_000) })
		expect(worstState([older, newer])).toBe(newer)
	})
})
