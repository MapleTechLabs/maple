import { AlertRuleDocument } from "@maple/domain/http"
import { DateTime, Array as Arr, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { AlertRuleStateRow } from "../collections/alerts"
import { buildDiagnosis, diagnosisVerdict, intervalBeforeSlowdown, type DiagnosisInput } from "./diagnosis"

const decodeRuleDoc = Schema.decodeUnknownSync(AlertRuleDocument)

const NOW = Date.parse("2026-07-06T12:00:00.000Z")
const iso = (msAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - msAgo))
const DEST_ID = "00000000-0000-4000-8000-00000000dddd"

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
		minimumSampleCount: 0,
		consecutiveBreachesRequired: 3,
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
		destinationIds: [DEST_ID],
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

const diagnose = (overrides: Partial<DiagnosisInput> = {}) =>
	buildDiagnosis({
		rule: makeRule(),
		states: [makeState()],
		checks: [],
		openIncidents: [],
		destinations: [],
		deliveryEvents: [],
		now: NOW,
		timeZone: "UTC",
		...overrides,
	})

const stage = (stages: ReturnType<typeof buildDiagnosis>, id: string) =>
	Option.getOrThrow(Arr.findFirst(stages, (s) => s.id === id))

describe("buildDiagnosis", () => {
	it("passes all stages for a healthy delivering rule", () => {
		const stages = diagnose()
		expect(stage(stages, "enabled").status).toBe("pass")
		expect(stage(stages, "evaluated").status).toBe("pass")
		expect(stage(stages, "query").status).toBe("pass")
		expect(stage(stages, "threshold").status).toBe("pass")
		expect(stage(stages, "incident").status).toBe("pass")
	})

	it("fails the enabled stage with an enable action when disabled", () => {
		const stages = diagnose({ rule: makeRule({ enabled: false }) })
		const enabled = stage(stages, "enabled")
		expect(enabled.status).toBe("fail")
		expect(enabled.action?.kind).toBe("enable")
		expect(diagnosisVerdict(stages).summary).toContain("disabled")
	})

	it("fails the query stage with the error message when the state carries lastError", () => {
		const stages = diagnose({ states: [makeState({ last_error: "Unknown column Foo" })] })
		const query = stage(stages, "query")
		expect(query.status).toBe("fail")
		expect(query.evidence).toContain("Unknown column Foo")
		expect(diagnosisVerdict(stages).status).toBe("fail")
	})

	it("says a timed-out raw SQL query is too slow for its interval, and what a longer one allows", () => {
		const stages = diagnose({
			rule: makeRule({
				signalType: "raw_query",
				rawQuerySql:
					"SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				rawQueryReducer: "identity",
			}),
			states: [
				makeState({
					last_error: "Timeout exceeded: elapsed 5003 ms, maximum: 5000 ms",
					last_error_kind: "query_too_slow",
				}),
			],
		})
		const query = stage(stages, "query")
		expect(query.status).toBe("fail")
		expect(query.summary).toBe("The query takes longer than the 5 s a check allows")
		expect(query.evidence).toContain("Timeout exceeded: elapsed 5003 ms, maximum: 5000 ms")
	})

	it("quotes the limit a failure ran under, before or after a slowdown", () => {
		const rawSlowed = {
			signalType: "raw_query",
			rawQuerySql: "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			rawQueryReducer: "identity",
			slowedIntervalMinutes: 5,
			slowedAt: iso(10 * 60_000),
		}
		const failedAt = (minutesAgo: number) =>
			stage(
				diagnose({
					rule: makeRule(rawSlowed),
					states: [
						makeState({
							last_error: "Timeout exceeded",
							last_error_kind: "query_too_slow",
							last_evaluated_at: iso(minutesAgo * 60_000),
						}),
					],
				}),
				"query",
			).summary
		// The timeout that caused the slowdown ran at every minute, under 5 s.
		expect(failedAt(11)).toBe("The query takes longer than the 5 s a check allows")
		// One since then ran at every 5 minutes, under 15 s.
		expect(failedAt(2)).toBe("The query takes longer than the 15 s a check allows")

		// Slowed twice (1 -> 5 -> 10 min): the failure before the second step ran every 5 min, under 15 s.
		const twice = stage(
			diagnose({
				rule: makeRule({ ...rawSlowed, windowMinutes: 10, slowedIntervalMinutes: 10 }),
				states: [
					makeState({
						last_error: "Timeout exceeded",
						last_error_kind: "query_too_slow",
						last_evaluated_at: iso(11 * 60_000),
					}),
				],
			}),
			"query",
		).summary
		expect(twice).toBe("The query takes longer than the 15 s a check allows")
	})

	it("names the memory a check had and which intervals get more", () => {
		const query = stage(
			diagnose({
				rule: makeRule({
					signalType: "raw_query",
					rawQuerySql:
						"SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					rawQueryReducer: "identity",
					windowMinutes: 30,
					evaluationIntervalMinutes: 5,
				}),
				states: [
					makeState({
						last_error: "Memory limit exceeded",
						last_error_kind: "query_too_much_memory",
					}),
				],
			}),
			"query",
		)
		expect(query.summary).toBe("The query needs more memory than a check allows")
		expect(query.evidence).toContain(
			"Checked every 5 min, which allows 512 MB per check. Rules checked every 5 or 10 min get 512 MB, every 15 min or more 1 GB.",
		)
	})

	it("reads the step before a slowdown from the limit the failures hit", () => {
		const rule = (slowedIntervalMinutes: number, kind: "query_too_slow" | "query_too_much_memory") =>
			makeRule({
				windowMinutes: 30,
				evaluationIntervalMinutes: 5,
				slowedIntervalMinutes,
				lastEvaluationErrorKind: kind,
			})
		// Out of memory at 5 min steps straight to 15, the next interval with more memory.
		expect(intervalBeforeSlowdown(rule(15, "query_too_much_memory"))).toBe(5)
		// Timeouts at 5 min step to 10, the next interval with more time.
		expect(intervalBeforeSlowdown(rule(10, "query_too_slow"))).toBe(5)
	})

	it("keeps raw SQL limits out of a built-in rule's timeout", () => {
		const stages = diagnose({
			states: [makeState({ last_error: "Timeout exceeded", last_error_kind: "query_too_slow" })],
		})
		expect(stage(stages, "query").summary).toBe("The rule's query is timing out")
	})

	it("warns about a slowed-down rule whose query now succeeds, and how to undo it", () => {
		const stages = diagnose({
			rule: makeRule({ slowedIntervalMinutes: 5, slowedAt: iso(60 * 60_000) }),
		})
		const query = stage(stages, "query")
		expect(query.status).toBe("warn")
		expect(query.summary).toBe("Slowed to every 5 min because its query kept hitting its limit")
		expect(query.action?.kind).toBe("edit")
	})

	it("marks never-evaluated rules failing on the evaluated stage", () => {
		const stages = diagnose({
			rule: makeRule({ lastEvaluatedAt: null, lastScheduledAt: null }),
			states: [],
		})
		expect(stage(stages, "evaluated").status).toBe("fail")
	})

	it("reports consecutive-breach progress while breaching but not yet firing", () => {
		const stages = diagnose({
			states: [makeState({ last_status: "breached", last_value: 0.5, consecutive_breaches: 1 })],
		})
		const threshold = stage(stages, "threshold")
		expect(threshold.status).toBe("warn")
		expect(threshold.summary).toContain("1 of 3 consecutive breaches")
	})

	it("fails the notification stage when an enabled rule has no destinations", () => {
		const stages = diagnose({ rule: makeRule({ destinationIds: [] }) })
		const notification = stage(stages, "notification")
		expect(notification.status).toBe("fail")
		expect(notification.action?.kind).toBe("destinations")
	})

	it("judges a rule routed only by an escalation chain by its latest delivery", () => {
		const chainTier = {
			severity: "warning",
			value: 0.05,
			upper: null,
			recoveryValue: null,
			destinationIds: [],
			escalationChainId: "00000000-0000-4000-8000-00000000cccc",
		}
		const chained = makeRule({ destinationIds: [], thresholds: [chainTier] })
		const event = (status: string) =>
			({
				destinationId: DEST_ID,
				status,
				responseCode: 500,
				errorMessage: "boom",
				attemptedAt: iso(60_000),
			}) as never

		const unsent = stage(diagnose({ rule: chained }), "notification")
		expect(unsent.status).toBe("unknown")
		expect(unsent.summary).toBe("Routed to an escalation chain; no destination deliveries yet")

		const failed = stage(diagnose({ rule: chained, deliveryEvents: [event("failed")] }), "notification")
		expect(failed.status).toBe("fail")
		expect(failed.evidence[0]).toContain("boom")

		const delivered = stage(
			diagnose({ rule: chained, deliveryEvents: [event("success")] }),
			"notification",
		)
		expect(delivered.status).toBe("pass")
		expect(delivered.summary).toBe("Routed to an escalation chain; notifications are delivering")

		Arr.forEach(["queued", "processing", "silenced"], (pending) => {
			const notConfirmed = stage(
				diagnose({ rule: chained, deliveryEvents: [event(pending)] }),
				"notification",
			)
			expect(notConfirmed.status).toBe("unknown")
			expect(notConfirmed.summary).toBe(
				`Routed to an escalation chain; the latest delivery is ${pending}`,
			)
		})
	})

	it("surfaces per-destination delivery failures with the provider error", () => {
		const stages = diagnose({
			destinations: [
				{
					id: DEST_ID,
					name: "Ops Slack",
					enabled: true,
				} as never,
			],
			deliveryEvents: [
				{
					destinationId: DEST_ID,
					status: "failed",
					responseCode: 404,
					errorMessage: "channel_not_found",
					attemptedAt: iso(120_000),
				} as never,
			],
		})
		const notification = stage(stages, "notification")
		expect(notification.status).toBe("fail")
		expect(notification.evidence[0]).toContain("Ops Slack")
		expect(notification.evidence[0]).toContain("channel_not_found")
	})

	it("fails the data stage when every check in the window was skipped", () => {
		const skippedCheck = { status: "skipped", groupKey: "__total__", sampleCount: 0 } as never
		const stages = diagnose({
			states: [],
			checks: [skippedCheck, skippedCheck],
		})
		expect(stage(stages, "data").status).toBe("fail")
	})
})

describe("scheduled but never evaluated", () => {
	it("warns instead of reporting the rule healthy", () => {
		// A worker that claimed the rule and crashed before its first evaluation
		// used to read the schedule timestamp as a completed evaluation — passing
		// stage, unknown downstream stages, "All stages passing" header.
		const stages = diagnose({
			rule: makeRule({ lastEvaluatedAt: null, lastScheduledAt: iso(60_000) }),
			states: [],
		})
		const evaluated = stage(stages, "evaluated")
		expect(evaluated.status).toBe("warn")
		expect(evaluated.summary).toContain("no evaluation has completed")
		expect(diagnosisVerdict(stages).status).toBe("warn")
	})
})

describe("buildDiagnosis for anomaly rules", () => {
	const anomalyRule = (overrides: Record<string, unknown> = {}) =>
		makeRule({ signalType: "anomaly", comparator: "gte", threshold: 1, destinationIds: [], ...overrides })

	it("drops the data and threshold stages: the detector decides, not a query or threshold", () => {
		const ids = Arr.map(diagnose({ rule: anomalyRule() }), (s) => s.id)
		expect(ids).not.toContain("data")
		expect(ids).not.toContain("threshold")
	})

	it("an unrouted default rule passes notification as opt-in; an unrouted scoped one still fails", () => {
		expect(stage(diagnose({ rule: anomalyRule() }), "notification").status).toBe("pass")
		expect(
			stage(diagnose({ rule: anomalyRule({ serviceNames: ["checkout"] }) }), "notification").status,
		).toBe("fail")
	})

	it("a default rule routed by an escalation chain is not reported as opt-in", () => {
		const routed = anomalyRule({
			thresholds: [
				{
					severity: "critical",
					value: 2,
					upper: null,
					recoveryValue: null,
					destinationIds: [],
					escalationChainId: "00000000-0000-4000-8000-00000000cccc",
				},
			],
		})
		expect(stage(diagnose({ rule: routed }), "notification").summary).toBe(
			"Routed to an escalation chain; no destination deliveries yet",
		)
	})
})
