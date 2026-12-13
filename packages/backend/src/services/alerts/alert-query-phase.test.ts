import { assert, describe, it } from "@effect/vitest"
import { OrgId, ServiceName } from "@maple/domain"
import { formatWarehouseDateTime, isAlertRuleDue } from "@maple/query-engine"
import { makeQueryEngineEvaluate, withAlertEvaluationScope } from "@maple/query-engine/runtime"
import { Array as Arr, Clock, Effect, Option, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "../auth/system-tenant"
import { alertQueryPhaseKey } from "./AlertRuleModel"
import { makeWarehouseStub, tracesRow } from "./alerts-service-test-support"

const orgId = OrgId.make("org_phase")
const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
const signal = (id: number) =>
	({
		orgId,
		windowMinutes: 60,
		signalType: "throughput",
		serviceNamesJson: null,
		querySpecJson: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			bucketSeconds: 3600,
			filters: { serviceName: ServiceName.make(`service-${id}`) },
		},
	}) as const

describe("alert query scheduling", () => {
	it("separates tenants, filters, windows and expanded service lists", () => {
		const row = signal(0)
		const key = alertQueryPhaseKey(row, 5)
		assert.isDefined(key)
		assert.notStrictEqual(key, alertQueryPhaseKey({ ...row, orgId: OrgId.make("org_other") }, 5))
		assert.notStrictEqual(key, alertQueryPhaseKey(signal(1), 5))
		assert.notStrictEqual(key, alertQueryPhaseKey({ ...row, windowMinutes: 30 }, 5))
		const services = (serviceNamesJson: string[]) => alertQueryPhaseKey({ ...row, serviceNamesJson }, 5)
		assert.strictEqual(services(["a", "b"]), services(["b", "a"]))
		assert.notStrictEqual(services(["a", "b"]), services(["b", "c"]))
	})

	it("keeps the original phase for non-overlapping windows even if a chunk claimed a minute late", () => {
		const phaseKey = alertQueryPhaseKey({ ...signal(0), windowMinutes: 5 }, 5)
		assert.isUndefined(phaseKey)
		const input = { ruleId: "late", intervalMinutes: 5, phaseKey, updatedAt: 0, lastClaimedAt: 0 }
		const minute = 60_000
		const oldSlot = Arr.findFirst(Arr.range(100, 104), (n) =>
			isAlertRuleDue({
				...input,
				lastClaimedAt: (n - 1) * minute,
				windowEndMs: n * minute,
			}),
		).pipe(Option.getOrThrow)
		assert.isTrue(
			isAlertRuleDue({
				...input,
				lastClaimedAt: (oldSlot + 1) * minute + 2000,
				windowEndMs: (oldSlot + 5) * minute,
			}),
		)
	})

	it("keeps raw SQL, owner-managed rules, anomalies and invalid plans on their own schedules", () => {
		const row = signal(0)
		for (const signalType of [
			"raw_query",
			"anomaly",
			"slo_burn_rate",
			"cost_budget",
			"audit",
			"uptime",
		]) {
			assert.isUndefined(alertQueryPhaseKey({ ...row, signalType }, 5))
		}
		assert.isUndefined(alertQueryPhaseKey({ ...row, querySpecJson: { kind: "invalid" } }, 5))
	})

	// Five signals have two rules each, five more have one. Compare the same
	// hour against the old schedule using the real invocation cache and decoder.
	const replay = (intervalMinutes: number, sharePhase: boolean) =>
		Effect.gen(function* () {
			const start = yield* Clock.currentTimeMillis
			const rules = Arr.makeBy(15, (i) => ({
				...signal(i % 10),
				ruleId: `00000000-0000-4000-8000-${Str.padStart(12, "0")(String(i))}`,
				lastClaimedAt: start,
			}))
			let reads = 0
			let evaluations = 0
			const state = {
				tracesAggregateRows: [tracesRow()],
				beforeQuery: () =>
					Effect.sync(() => {
						reads++
					}),
			}
			const evaluate = makeQueryEngineEvaluate(makeWarehouseStub(state))
			for (let minute = 1; minute <= 60; minute++) {
				yield* TestClock.adjust("1 minute")
				const windowEndMs = yield* Clock.currentTimeMillis
				const due = Arr.filter(rules, (rule) =>
					isAlertRuleDue({
						ruleId: rule.ruleId,
						phaseKey: sharePhase ? alertQueryPhaseKey(rule, intervalMinutes) : undefined,
						intervalMinutes,
						updatedAt: 0,
						lastClaimedAt: rule.lastClaimedAt,
						windowEndMs,
					}),
				)
				const startTime = formatWarehouseDateTime(windowEndMs - 3_600_000)
				state.tracesAggregateRows = [tracesRow({ count: minute, bucket: startTime })]
				evaluations += due.length
				yield* withAlertEvaluationScope(
					Effect.forEach(
						due,
						(rule) =>
							Effect.gen(function* () {
								rule.lastClaimedAt = windowEndMs
								const observations = yield* evaluate(tenant, {
									startTime,
									endTime: formatWarehouseDateTime(windowEndMs),
									source: { kind: "spec", query: rule.querySpecJson },
									reducer: "identity",
									sampleCountStrategy: "trace_count",
								})
								const obs = Option.getOrThrow(Arr.head(observations))
								assert.strictEqual(obs.value, minute)
								assert.strictEqual(obs.sampleCount, minute)
							}),
						{ concurrency: 5, discard: true },
					),
				)
			}
			return { reads, evaluations }
		})

	for (const [interval, baseline] of [
		[1, 600],
		[5, 168],
		[15, 60],
	] as const) {
		it.effect(`shares one read per signal on a ${interval}-minute interval without skipping checks`, () =>
			Effect.gen(function* () {
				yield* TestClock.setTime(Date.UTC(2026, 0, 1))
				const before = yield* replay(interval, false)
				const after = yield* replay(interval, true)
				const slots = 60 / interval
				assert.deepStrictEqual(before, { reads: baseline, evaluations: 15 * slots })
				assert.deepStrictEqual(after, { reads: 10 * slots, evaluations: 15 * slots })
			}),
		)
	}
})
