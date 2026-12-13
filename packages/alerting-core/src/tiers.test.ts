import { floor } from "@maple/math"
import { Effect, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { foldObservation, type HysteresisRow } from "./hysteresis"
import { classifyTier } from "./tiers"
import {
	breachSideFor,
	evaluateAlertObservation,
	planAlertLifecycle,
	type AlertEvaluation,
	type AlertLifecycleIncident,
	type AlertLifecycleInput,
	type AlertLifecyclePlan,
	type AlertThresholdTier,
} from "./index"

const plan = (input: AlertLifecycleInput) => Effect.runSync(planAlertLifecycle(input))

const warnAt = (value: number, recoveryValue: number | null = null): AlertThresholdTier => ({
	severity: "warning",
	value,
	upper: null,
	recoveryValue,
})
const critAt = (value: number, recoveryValue: number | null = null): AlertThresholdTier => ({
	severity: "critical",
	value,
	upper: null,
	recoveryValue,
})

const evaluate = (tiers: ReadonlyArray<AlertThresholdTier>, value: number | null): AlertEvaluation =>
	evaluateAlertObservation(
		{
			comparator: "gt",
			threshold: tiers[0]?.value ?? 0,
			thresholdUpper: null,
			tiers,
			minimumSampleCount: 0,
			noDataBehavior: "skip",
		},
		{ value, sampleCount: value === null ? 0 : 10, hasData: value !== null },
		"test",
	)

interface Replay {
	readonly plans: ReadonlyArray<AlertLifecyclePlan>
	readonly severities: ReadonlyArray<string | null>
}

/** Feed values through evaluation + lifecycle the way the scheduler does, one tick per value. */
const replay = (
	tiers: ReadonlyArray<AlertThresholdTier>,
	values: ReadonlyArray<number | null>,
	policy: { readonly n: number; readonly m?: number; readonly r: number },
): Replay => {
	const initial = {
		state: null as AlertLifecycleInput["state"],
		incident: null as AlertLifecycleIncident | null,
		plans: [] as ReadonlyArray<AlertLifecyclePlan>,
	}
	const final = Arr.reduce(values, initial, (acc, value, tick) => {
		const next = plan({
			policy: {
				consecutiveBreachesRequired: policy.n,
				breachWindow: policy.m ?? policy.n,
				consecutiveHealthyRequired: policy.r,
				renotifyIntervalMinutes: 60,
				severities: Arr.map(tiers, (tier) => tier.severity),
			},
			evaluation: evaluate(tiers, value),
			state: acc.state,
			openIncident: acc.incident,
			nowMs: tick * 60_000,
		})
		const incident: AlertLifecycleIncident | null =
			next.transition === "resolved" || next.severity === null
				? null
				: {
						severity: next.severity,
						firstTriggeredAtMs: acc.incident?.firstTriggeredAtMs ?? tick * 60_000,
						lastNotifiedAtMs: tick * 60_000,
						lastDeliveredEventType: "trigger",
					}
		return { state: next.state, incident, plans: [...acc.plans, next] }
	})
	return { plans: final.plans, severities: Arr.map(final.plans, (p) => p.severity) }
}

describe("severity tiers", () => {
	it("opens at warning, escalates to critical, de-escalates, then resolves", () => {
		const { plans, severities } = replay([warnAt(10), critAt(20)], [15, 15, 25, 25, 15, 15, 5, 5], {
			n: 2,
			r: 2,
		})
		expect(Arr.map(plans, (p) => p.transition)).toEqual([
			"none",
			"opened",
			// One critical breach is not N = 2 of them yet: still a warning incident.
			"continued",
			"escalated",
			// Back under critical, but critical has not had R = 2 clear checks.
			"continued",
			"deescalated",
			"none",
			"resolved",
		])
		expect(severities).toEqual([
			null,
			"warning",
			"warning",
			"critical",
			"critical",
			"warning",
			"warning",
			null,
		])
		// Escalation pages like a trigger; de-escalation reads as a reminder.
		expect(plans[3]).toMatchObject({ eventType: "trigger", advanceNotificationAnchor: true })
		expect(plans[5]).toMatchObject({ eventType: "renotify", advanceNotificationAnchor: true })
	})

	it("opens straight at critical when the value jumps past both tiers", () => {
		const { plans } = replay([warnAt(10), critAt(20)], [30, 30], { n: 2, r: 2 })
		expect(plans[1]).toMatchObject({ transition: "opened", severity: "critical", eventType: "trigger" })
	})

	it("holds an incident open inside the recovery band", () => {
		// Trigger above 10, clear only below 8: 9 is the dead band.
		const { plans } = replay([warnAt(10, 8)], [12, 12, 9, 9, 9, 7, 7], { n: 2, r: 2 })
		expect(Arr.map(plans, (p) => p.transition)).toEqual([
			"none",
			"opened",
			"none",
			"none",
			"none",
			"none",
			"resolved",
		])
	})

	it("does not count a recovery-band check as healthy in the audit counters", () => {
		const { plans } = replay([warnAt(10, 8)], [12, 12, 9, 7], { n: 2, r: 2 })
		expect(Arr.map(plans, (p) => p.state.consecutiveHealthy)).toEqual([0, 0, 0, 1])
	})

	it("holds a value exactly at the recovery value, whatever the comparator", () => {
		// "Recovers below 8": 8 itself has not recovered yet, under gt and gte alike.
		expect(classifyTier(8, "gt", warnAt(10, 8))).toBe("hold")
		expect(classifyTier(8, "gte", warnAt(10, 8))).toBe("hold")
		expect(classifyTier(7.99, "gt", warnAt(10, 8))).toBe("clear")
		expect(classifyTier(2, "lt", warnAt(0, 2))).toBe("hold")
		expect(classifyTier(2, "lte", warnAt(0, 2))).toBe("hold")
		expect(classifyTier(2.01, "lt", warnAt(0, 2))).toBe("clear")
	})

	it("starts a pre-history row over once the rule is no longer one tier in a row", () => {
		const row = { consecutiveBreaches: 1, consecutiveHealthy: 0, history: null }
		const input = (
			tiers: ReadonlyArray<AlertThresholdTier>,
			n: number,
			m: number,
		): AlertLifecycleInput => ({
			policy: {
				consecutiveBreachesRequired: n,
				breachWindow: m,
				consecutiveHealthyRequired: 1,
				renotifyIntervalMinutes: 10,
				severities: Arr.map(tiers, (tier) => tier.severity),
			},
			evaluation: evaluate(tiers, 30),
			state: row,
			openIncident: null,
			nowMs: 0,
		})
		// Still one tier in a row: the stored breach counts, so the second one opens.
		expect(plan(input([warnAt(10)], 2, 2))).toMatchObject({ transition: "opened" })
		// Edited to N of M, or to two tiers: the window the row stood for is unknown, so count afresh.
		expect(plan(input([warnAt(10)], 2, 3))).toMatchObject({
			transition: "none",
			state: { consecutiveBreaches: 1, history: [2] },
		})
		expect(plan(input([warnAt(10), critAt(20)], 2, 2))).toMatchObject({
			transition: "none",
			state: { consecutiveBreaches: 1 },
		})
	})

	it("keeps an open incident through a started-over pre-history row until R clear checks", () => {
		const tiers = [warnAt(10), critAt(20)]
		const step = (state: AlertLifecycleInput["state"], value: number) =>
			plan({
				policy: {
					consecutiveBreachesRequired: 2,
					breachWindow: 2,
					consecutiveHealthyRequired: 2,
					renotifyIntervalMinutes: 10,
					severities: ["warning", "critical"],
				},
				evaluation: evaluate(tiers, value),
				state,
				openIncident: {
					severity: "critical",
					firstTriggeredAtMs: 0,
					lastNotifiedAtMs: 0,
					lastDeliveredEventType: "trigger",
				},
				nowMs: 1_000,
			})
		const first = step({ consecutiveBreaches: 0, consecutiveHealthy: 1, history: null }, 5)
		expect(first).toMatchObject({ transition: "none", state: { consecutiveHealthy: 1, history: [0] } })
		expect(step(first.state, 5)).toMatchObject({ transition: "resolved" })
	})

	it("does not re-open from inside the recovery band", () => {
		const { plans } = replay([warnAt(10, 8)], [9, 9, 9], { n: 1, r: 1 })
		expect(Arr.every(plans, (p) => p.transition === "none")).toBe(true)
	})

	it("opens on N breaches within the last M checks, not when they are spread wider", () => {
		const within = replay([warnAt(10)], [15, 5, 15, 5, 15], { n: 3, m: 5, r: 2 })
		expect(Arr.map(within.plans, (p) => p.transition)).toEqual(["none", "none", "none", "none", "opened"])

		const spread = replay([warnAt(10)], [15, 5, 5, 5, 15, 5, 5, 15], { n: 3, m: 5, r: 2 })
		expect(Arr.some(spread.plans, (p) => p.transition === "opened")).toBe(false)
	})

	it("never opens on a tick that is not itself breaching", () => {
		// 2 of the last 3 are breaches once the third tick lands, but that tick is clear.
		const { plans } = replay([warnAt(10)], [15, 15, 5], { n: 3, m: 3, r: 1 })
		expect(Arr.map(plans, (p) => p.transition)).toEqual(["none", "none", "none"])
	})

	it("ignores skipped checks: they neither count toward nor reset a run", () => {
		const { plans } = replay([warnAt(10)], [15, null, 15], { n: 2, r: 2 })
		expect(Arr.map(plans, (p) => p.transition)).toEqual(["none", "none", "opened"])
	})

	it("escalates, not resolves, when its rule's only tier changes severity", () => {
		// A warning incident whose rule is now critical-only; the state row predates the edit.
		const kept = plan({
			policy: {
				consecutiveBreachesRequired: 2,
				breachWindow: 2,
				consecutiveHealthyRequired: 2,
				renotifyIntervalMinutes: 60,
				severities: ["critical"],
			},
			evaluation: evaluate([critAt(10)], 15),
			state: { consecutiveBreaches: 2, consecutiveHealthy: 0, history: null },
			openIncident: {
				severity: "warning",
				firstTriggeredAtMs: 0,
				lastNotifiedAtMs: 60_000,
				lastDeliveredEventType: "trigger",
			},
			nowMs: 120_000,
		})
		expect(kept).toMatchObject({ transition: "escalated", severity: "critical", eventType: "trigger" })
	})

	it("leaves a steady group's history byte-identical, so the state upsert can be skipped", () => {
		const healthy = replay([warnAt(10), critAt(20)], [1, 1, 1, 1, 1, 1], { n: 2, m: 4, r: 3 })
		const histories = Arr.map(healthy.plans, (p) => JSON.stringify(p.state.history))
		expect(histories.at(-1)).toEqual(histories.at(-2))

		const firing = replay([warnAt(10)], [15, 15, 15, 15, 15, 15], { n: 2, m: 4, r: 3 })
		const firingHistories = Arr.map(firing.plans, (p) => JSON.stringify(p.state.history))
		expect(firingHistories.at(-1)).toEqual(firingHistories.at(-2))
	})
})

describe("single-tier rules behave exactly as the consecutive-count machine did", () => {
	// Deterministic pseudo-random so a failure reproduces.
	const lcg = (seed: number) => {
		const next = (state: number) => (state * 1_103_515_245 + 12_345) % 2_147_483_648
		return (count: number) =>
			Arr.reduce<unknown, { seed: number; out: number[] }>(
				Array.from({ length: count }),
				{ seed, out: [] },
				(acc) => {
					const seedNext = next(acc.seed)
					return { seed: seedNext, out: [...acc.out, seedNext / 2_147_483_648] }
				},
			).out
	}

	it.each([1, 2, 3, 7, 42, 1234])("seed %i", (seed) => {
		const rolls = lcg(seed)(300)
		const [first = 0, second = 0] = rolls
		const n = 1 + floor(first * 3)
		const r = 1 + floor(second * 3)
		const values = Arr.map(rolls.slice(2), (roll) => (roll < 0.1 ? null : roll < 0.55 ? 15 : 5))

		const tiered = replay([warnAt(10)], values, { n, r })

		const config = { breachesToOpen: n, healthyToResolve: r, cooldownMs: 0 }
		const initialRow: HysteresisRow = {
			consecutiveBreaches: 0,
			consecutiveHealthy: 0,
			incidentOpen: false,
			lastResolvedAtMs: null,
		}
		const legacy = Arr.reduce(
			values,
			{
				row: initialRow,
				outcomes: [] as ReadonlyArray<{
					transition: string
					consecutiveBreaches: number
					consecutiveHealthy: number
				}>,
			},
			(acc, value, tick) => {
				const status = value === null ? "skipped" : value > 10 ? "breached" : "healthy"
				const outcome = Effect.runSync(foldObservation(acc.row, status, config, tick * 60_000))
				const row: HysteresisRow = {
					consecutiveBreaches: outcome.consecutiveBreaches,
					consecutiveHealthy: outcome.consecutiveHealthy,
					incidentOpen:
						outcome.transition === "open"
							? true
							: outcome.transition === "resolve"
								? false
								: acc.row.incidentOpen,
					lastResolvedAtMs: null,
				}
				return { row, outcomes: [...acc.outcomes, outcome] }
			},
		).outcomes

		const asLegacy = (transition: string) =>
			transition === "opened" ? "open" : transition === "resolved" ? "resolve" : "other"
		expect(Arr.map(tiered.plans, (p) => asLegacy(p.transition))).toEqual(
			Arr.map(legacy, (o) =>
				o.transition === "open" || o.transition === "resolve" ? o.transition : "other",
			),
		)
		expect(
			Arr.map(tiered.plans, (p) => [p.state.consecutiveBreaches, p.state.consecutiveHealthy]),
		).toEqual(Arr.map(legacy, (o) => [o.consecutiveBreaches, o.consecutiveHealthy]))
	})

	it("replays a pre-history state row from its counters", () => {
		// One breach recorded by the old machine; the next breach must open (N = 2).
		const next = plan({
			policy: {
				consecutiveBreachesRequired: 2,
				breachWindow: 2,
				consecutiveHealthyRequired: 2,
				renotifyIntervalMinutes: 60,
				severities: ["critical"],
			},
			evaluation: evaluate([critAt(10)], 15),
			state: { consecutiveBreaches: 1, consecutiveHealthy: 0, history: null },
			openIncident: null,
			nowMs: 0,
		})
		expect(next).toMatchObject({ transition: "opened", severity: "critical" })
	})
})

describe("acknowledged incidents", () => {
	const tiers = [warnAt(10), critAt(20)]
	const tieredPolicy = {
		consecutiveBreachesRequired: 1,
		breachWindow: 1,
		consecutiveHealthyRequired: 1,
		renotifyIntervalMinutes: 10,
		severities: ["warning" as const, "critical" as const],
	}
	const openAt = (severity: "warning" | "critical", acknowledged: boolean): AlertLifecycleIncident => ({
		severity,
		firstTriggeredAtMs: 0,
		lastNotifiedAtMs: 0,
		lastDeliveredEventType: "trigger",
		acknowledged,
	})
	const tick = (value: number, incident: AlertLifecycleIncident) =>
		plan({
			policy: tieredPolicy,
			evaluation: evaluate(tiers, value),
			state: { consecutiveBreaches: 1, consecutiveHealthy: 0 },
			openIncident: incident,
			// Well past the 10-minute reminder interval.
			nowMs: 60 * 60_000,
		})

	it("sends no reminder and keeps the reminder clock while acknowledged", () => {
		expect(tick(15, openAt("warning", false))).toMatchObject({
			eventType: "renotify",
			advanceNotificationAnchor: true,
		})
		expect(tick(15, openAt("warning", true))).toMatchObject({
			transition: "continued",
			eventType: null,
			advanceNotificationAnchor: false,
		})
	})

	it("pages an escalation despite the ack", () => {
		expect(tick(25, openAt("warning", true))).toMatchObject({
			transition: "escalated",
			eventType: "trigger",
			advanceNotificationAnchor: true,
		})
	})

	it("de-escalates quietly while acknowledged", () => {
		expect(tick(15, openAt("critical", true))).toMatchObject({
			transition: "deescalated",
			severity: "warning",
			eventType: null,
			advanceNotificationAnchor: false,
		})
	})

	it("still sends the all-clear when an acknowledged incident resolves", () => {
		expect(tick(5, openAt("warning", true))).toMatchObject({
			transition: "resolved",
			eventType: "resolve",
		})
	})
})

describe("breachSideFor", () => {
	it("maps the half-plane comparators to a side", () => {
		expect(Arr.map(["gt", "gte", "lt", "lte"] as const, breachSideFor)).toEqual([
			"above",
			"above",
			"below",
			"below",
		])
	})

	it("shades nothing for the comparators with no single bad side", () => {
		expect(Arr.map(["between", "not_between", "eq", "neq"] as const, breachSideFor)).toEqual([
			"none",
			"none",
			"none",
			"none",
		])
	})
})
