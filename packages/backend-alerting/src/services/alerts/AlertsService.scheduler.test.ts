// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// BOUNDARY: Test doubles preserve opaque values so the consuming boundary can be exercised.
import {
	type AlertEvaluationIntervalMinutes,
	AlertValidationError,
	WarehouseQuotaExceededError,
	WarehouseQueryError,
} from "@maple/domain/http"

import { assert, describe, it } from "@effect/vitest"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Clock,
	Duration,
	Effect,
	Exit,
	Layer,
	Option,
	Ref,
	Schema,
	String as Str,
	DateTime,
} from "effect"
import { TestClock } from "effect/testing"
import { AlertRuleUpsertRequest, OrgId } from "@maple/domain/http"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"

import { fakeChatSessions } from "@maple/backend-testing/chat-sessions-fake"
import { IncidentClassifier } from "@maple/backend-errors/IncidentClassifier"
import {
	type AlertServices,
	tracesRow,
	makeWarehouseStub,
	DEFAULT_CLOCK_EPOCH_MS,
	makeLayer,
	asOrgId,
	asUserId,
	adminGrants,
	createWebhookDestination,
	okFetch,
	alertServices,
	emptyWarehouseRows,
} from "./alerts-service-test-support"
import { stubCompiledQuery } from "./alerts-warehouse-test-support"

const freshDb = useFreshTestDb()

describe("AlertsService raw log counts", () => {
	it.effect("claimed rules keep independent counts and retry individually on a batch timeout", () => {
		const testDb = freshDb()
		const queries: string[] = []
		let timeout = false
		const warehouse: WarehouseQueryServiceApi = {
			...makeWarehouseStub({}),
			rawSqlQuery: (_, sql) =>
				Effect.gen(function* () {
					queries.push(sql)
					// Cross the threshold in both directions so neither state update
					// is skipped by the unchanged-status heartbeat gate.
					if (!Str.includes("arrayJoin")(sql))
						return [{ value: Str.includes("ServiceName = 'api'")(sql) ? 2 : 9 }]
					if (timeout)
						return yield* new WarehouseQueryError({
							message: "client deadline",
							pipeName: "rawSqlQuery",
							cause: new Cause.TimeoutError(),
						})
					// Return slots in reverse order. Rule claim order can also vary.
					const firstIsApi = Str.includes("('0', countIf(ServiceName IN ('api'))")(sql)
					assert.isTrue(firstIsApi || Str.includes("('0', countIf(ServiceName IN ('jobs'))")(sql))
					assert.include(sql, "AND LogAttributes['kind'] = 'fail'")
					return [
						{ group: "1", value: firstIsApi ? 0 : 7 },
						{ group: "0", value: firstIsApi ? 7 : 0 },
					]
				}),
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_log_counts")
			const userId = asUserId("user_counts")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rules = yield* Effect.forEach(["api", "jobs"], (service) =>
				alerts.createRule(
					orgId,
					userId,
					adminGrants,
					new AlertRuleUpsertRequest({
						name: service,
						severity: "warning",
						enabled: true,
						signalType: "raw_query",
						rawQuerySql: `SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName = '${service}' AND LogAttributes['kind'] = 'fail'`,
						comparator: "gt",
						threshold: 5,
						windowMinutes: 5,
						destinationIds: [destination.id],
					}),
				),
			)
			queries.length = 0
			const result = yield* alerts.runSchedulerTick()
			assert.strictEqual(result.evaluatedCount, 2)
			assert.lengthOf(queries, 1)
			assert.include(queries[0] ?? "", "arrayJoin")
			const states = Effect.forEach(rules, (rule) =>
				Effect.promise(() =>
					queryFirstRow<{ group_key: string; last_value: number; last_sample_count: number }>(
						testDb,
						"SELECT group_key, last_value, last_sample_count FROM alert_rule_states WHERE rule_id = $1",
						[rule.id],
					),
				),
			)
			assert.deepStrictEqual(yield* states, [
				{ group_key: "all", last_value: 7, last_sample_count: 1 },
				{ group_key: "all", last_value: 0, last_sample_count: 1 },
			])
			yield* TestClock.adjust("1 minute")
			yield* alerts.runSchedulerTick()
			assert.lengthOf(queries, 2)
			assert.notStrictEqual(queries[0], queries[1])

			timeout = true
			queries.length = 0
			yield* TestClock.adjust("1 minute")
			const retried = yield* alerts.runSchedulerTick()
			assert.strictEqual(retried.evaluatedCount, 2)
			assert.lengthOf(queries, 3)
			assert.include(queries[0] ?? "", "arrayJoin")
			assert.deepStrictEqual(yield* states, [
				{ group_key: "all", last_value: 2, last_sample_count: 1 },
				{ group_key: "all", last_value: 9, last_sample_count: 1 },
			])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse, { fetch: okFetch })))
	})
})

describe("AlertsService check intervals", () => {
	const RAW_SQL = "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"

	const createIntervalRule = (
		alerts: AlertServices,
		orgId: OrgId,
		rule: {
			readonly signalType: "raw_query" | "error_rate"
			readonly windowMinutes: number
			readonly evaluationIntervalMinutes: AlertEvaluationIntervalMinutes | null
		},
	) =>
		createWebhookDestination(alerts, orgId, asUserId("user_interval")).pipe(
			Effect.flatMap((destination) =>
				alerts.createRule(
					orgId,
					asUserId("user_interval"),
					adminGrants,
					new AlertRuleUpsertRequest({
						name: `Interval ${rule.signalType} ${rule.evaluationIntervalMinutes}`,
						severity: "warning",
						enabled: true,
						signalType: rule.signalType,
						...(rule.signalType === "raw_query" ? { rawQuerySql: RAW_SQL } : undefined),
						comparator: "gt",
						threshold: 5,
						windowMinutes: rule.windowMinutes,
						evaluationIntervalMinutes: rule.evaluationIntervalMinutes,
						destinationIds: [destination.id],
					}),
				),
			),
		)

	it.effect("checks a rule on the interval its author picked", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			// A 15-minute window alone would be checked every third minute.
			yield* createIntervalRule(alerts, asOrgId("org_interval_builder"), {
				signalType: "error_rate",
				windowMinutes: 15,
				evaluationIntervalMinutes: 10,
			})

			const counts = yield* Effect.forEach(Arr.range(1, 25), () =>
				alerts.runSchedulerTick().pipe(
					Effect.map((tick) => tick.evaluatedCount),
					Effect.tap(() => TestClock.adjust(Duration.minutes(1))),
				),
			)
			const ran = Arr.filter(Arr.range(0, counts.length - 1), (index) => counts[index] === 1)
			// Right away (never claimed), then on its phase minute every ten.
			assert.strictEqual(ran[0], 0)
			const settled = ran.slice(1)
			assert.isAtMost(Option.getOrThrow(Arr.head(settled)), 10)
			assert.isAtLeast(settled.length, 2)
			Arr.forEach(Arr.zip(settled, settled.slice(1)), ([previous, tick]) =>
				assert.strictEqual(tick - previous, 10),
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub({}), { fetch: okFetch })))
	})

	it.effect("rejects a check interval longer than the window", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const exit = yield* createIntervalRule(alerts, asOrgId("org_interval_gap"), {
				signalType: "error_rate",
				windowMinutes: 5,
				evaluationIntervalMinutes: 15,
			}).pipe(Effect.exit)
			const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null
			assert.instanceOf(error, AlertValidationError)
			assert.include(
				Schema.is(AlertValidationError)(error) ? Arr.join(error.details, "\n") : "",
				"must be at least evaluationIntervalMinutes",
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub({}), { fetch: okFetch })))
	})

	// A raw SQL warehouse whose queries run 6s and time out while `failing` holds.
	interface TimingOutState {
		failing: boolean
		readonly limits: Array<number | undefined>
		readonly checkDurations: Array<number>
	}
	const decodeCheckDuration = Schema.decodeUnknownSync(
		Schema.Struct({ EvaluationDurationMs: Schema.Number }),
	)
	const timingOutWarehouse = (state: TimingOutState) => {
		const stub = makeWarehouseStub({ rawQueryRows: [{ value: 1, samples: 1 }] })
		return {
			...stub,
			rawSqlQuery: (...args: Parameters<WarehouseQueryServiceApi["rawSqlQuery"]>) =>
				Effect.gen(function* () {
					state.limits.push(args[2]?.settings?.maxExecutionTime)
					yield* TestClock.adjust(Duration.seconds(6))
					if (!state.failing) return yield* stub.rawSqlQuery(...args)
					return yield* new WarehouseQuotaExceededError({
						message: "Timeout exceeded: elapsed 6000 ms",
						pipeName: "rawSqlQuery",
						setting: "max_execution_time",
					})
				}),
			ingest: (_tenant, datasource, rows) =>
				Effect.sync(() => {
					if (datasource === "alert_checks") {
						state.checkDurations.push(
							...Arr.map(rows, (row) => decodeCheckDuration(row).EvaluationDurationMs),
						)
					}
				}),
		} satisfies WarehouseQueryServiceApi
	}

	// Both lanes, once a minute.
	const tickBothLanes = (alerts: AlertServices, minutes: number) =>
		Effect.forEach(
			Arr.range(1, minutes),
			() =>
				alerts
					.runSchedulerTick("standard")
					.pipe(
						Effect.andThen(alerts.runSchedulerTick("long_query")),
						Effect.andThen(TestClock.adjust(Duration.minutes(1))),
					),
			{ discard: true },
		)

	it.effect("gives a slowed rule its own interval back when it is edited", () => {
		const testDb = freshDb()
		const state: TimingOutState = { failing: true, limits: [], checkDurations: [] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_slowdown_edit")
			const created = yield* createIntervalRule(alerts, orgId, {
				signalType: "raw_query",
				windowMinutes: 5,
				evaluationIntervalMinutes: null,
			})
			yield* tickBothLanes(alerts, 3)
			assert.strictEqual((yield* alerts.listRules(orgId)).rules[0]?.slowedIntervalMinutes, 5)

			yield* alerts.updateRule(
				orgId,
				asUserId("user_interval"),
				adminGrants,
				created.id,
				new AlertRuleUpsertRequest({
					name: "Faster query",
					severity: "warning",
					signalType: "raw_query",
					rawQuerySql: RAW_SQL,
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					destinationIds: [...created.destinationIds],
				}),
			)
			state.failing = false
			state.limits.length = 0
			yield* tickBothLanes(alerts, 3)

			assert.deepStrictEqual(state.limits, [5, 5, 5])
			assert.isNull((yield* alerts.listRules(orgId)).rules[0]?.slowedIntervalMinutes)
		}).pipe(Effect.provide(makeLayer(testDb, timingOutWarehouse(state), { fetch: okFetch })))
	})
})

describe("AlertsService claim fence", () => {
	const groupRow = (groupName: string, errorRate: number) =>
		tracesRow({ groupName, count: 200, errorRate, estimatedSpanCount: 200 })

	it.effect(
		"a tick whose claim expired mid-notification leaves the rule to the tick that re-claimed it",
		() => {
			const testDb = freshDb()
			const rows = Ref.makeUnsafe<ReadonlyArray<Record<string, unknown>>>([
				groupRow("checkout", 42),
				groupRow("payments", 42),
			])
			// Shifts the scheduler clock without moving TestClock, so timeouts already
			// armed inside the tick never fire.
			const shiftMs = Ref.makeUnsafe(0)
			// One-shot hooks: the next evaluation query and the next chart-series read
			// (the notification's enrichment) run these first.
			const onEvaluation = Ref.makeUnsafe<Effect.Effect<void>>(Effect.void)
			const onChartSeries = Ref.makeUnsafe<Effect.Effect<void>>(Effect.void)
			const runHook = (hook: Ref.Ref<Effect.Effect<void>>) =>
				Effect.flatten(Ref.getAndSet(hook, Effect.void))

			const base = makeWarehouseStub({})
			const evaluationRows = () => runHook(onEvaluation).pipe(Effect.andThen(Ref.get(rows)))
			const stub: WarehouseQueryServiceApi = {
				...base,
				compiledQuery: stubCompiledQuery((options) =>
					options?.context === "alertChartSeries"
						? runHook(onChartSeries).pipe(Effect.as(emptyWarehouseRows))
						: evaluationRows(),
				),
				compiledQueryWithCapabilities: (_tenant, compile) =>
					evaluationRows().pipe(
						Effect.flatMap((r) =>
							Effect.runSync(compile(baselineWarehouseCapabilities()))
								.decodeRows(r)
								.pipe(Effect.orDie),
						),
					),
			}
			const overrides = {
				fetch: okFetch,
				now: Effect.zipWith(Clock.currentTimeMillis, Ref.get(shiftMs), (ms, shift) => ms + shift),
			}

			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_claim_fence")
				const userId = asUserId("user_claim_fence")
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* alerts.createRule(
					orgId,
					userId,
					adminGrants,
					new AlertRuleUpsertRequest({
						name: "Grouped error rate",
						severity: "critical",
						enabled: true,
						groupBy: ["service.name"],
						signalType: "error_rate",
						comparator: "gt",
						threshold: 5,
						windowMinutes: 5,
						minimumSampleCount: 10,
						consecutiveBreachesRequired: 1,
						consecutiveHealthyRequired: 1,
						renotifyIntervalMinutes: 30,
						destinationIds: [destination.id],
					}),
				)

				yield* alerts.runSchedulerTick()
				assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 2)

				// Both groups recover. The first tick's warehouse result is late (20s), and
				// its first resolve notification is slow (another 20s): 40s after the
				// claim, past SCHEDULER_LOCK_TTL_MS. During that notification a second
				// tick re-claims the rule and resolves the group the first one has not
				// reached yet.
				yield* Ref.set(rows, [groupRow("checkout", 0.5), groupRow("payments", 0.5)])
				yield* TestClock.adjust(Duration.minutes(1))
				const firstClaimAt = DEFAULT_CLOCK_EPOCH_MS + 60_000
				const secondClaimAt = firstClaimAt + 40_000
				yield* Ref.set(
					onEvaluation,
					Ref.update(shiftMs, (shift) => shift + 20_000),
				)
				yield* Ref.set(
					onChartSeries,
					Ref.update(shiftMs, (shift) => shift + 20_000).pipe(
						Effect.andThen(alerts.runSchedulerTick()),
						Effect.asVoid,
						Effect.orDie,
					),
				)
				yield* alerts.runSchedulerTick()

				const incidents = (yield* alerts.listIncidents(orgId)).incidents
				assert.deepStrictEqual(
					Arr.map(incidents, (incident) => incident.status),
					["resolved", "resolved"],
				)
				// Each group resolved once. Groups run concurrently, so the other group may
				// resolve under the first claim before the re-claim lands; either tick may own it.
				assert.includeMembers(
					[
						DateTime.formatIso(DateTime.makeUnsafe(firstClaimAt)),
						DateTime.formatIso(DateTime.makeUnsafe(secondClaimAt)),
					],
					Arr.map(incidents, (incident) => incident.resolvedAt),
				)
				const resolveEvents = Arr.filter(
					(yield* alerts.listDeliveryEvents(orgId)).events,
					(event) => event.eventType === "resolve",
				)
				assert.sameMembers(
					Arr.map(resolveEvents, (event) => event.incidentId),
					Arr.map(incidents, (incident) => incident.id),
				)

				// Each group's state was written by the tick that resolved it: the first tick
				// wrote nothing for a group once the second had re-claimed the rule.
				const states = yield* Effect.promise(() =>
					testDb.pglite.query<{ groupKey: string; lastEvaluatedAt: Date | null }>(
						`select group_key as "groupKey", last_evaluated_at as "lastEvaluatedAt"
						   from alert_rule_states where rule_id = $1`,
						[rule.id],
					),
				)
				assert.sameDeepMembers<{ groupKey: string | null; at: string | null }>(
					Arr.map(states.rows, (state) => ({
						groupKey: state.groupKey,
						at:
							state.lastEvaluatedAt === null
								? null
								: DateTime.formatIso(DateTime.makeUnsafe(state.lastEvaluatedAt)),
					})),
					Arr.map(incidents, (incident) => ({
						groupKey: incident.groupKey,
						at: incident.resolvedAt,
					})),
				)
			}).pipe(Effect.provide(makeLayer(testDb, stub, overrides)))
		},
	)
})

describe("AlertsService investigation starts", () => {
	// One grouped rule whose `groupCount` groups all breach on the first tick, with
	// triage enabled, and a chat port that records each investigation turn it starts.
	const setupTriageStorm = (
		testDb: TestDb,
		groupCount: number,
		adapt: {
			readonly stub?: (stub: WarehouseQueryServiceApi) => WarehouseQueryServiceApi
			readonly now?: Effect.Effect<number>
		} = {},
	) => {
		const groups = Arr.makeBy(groupCount, (i) => `svc-${i}`)
		const alertRows: ReadonlyArray<Record<string, unknown>> = Arr.map(groups, (groupName) =>
			tracesRow({ groupName, count: 200, errorRate: 10, satisfiedCount: 180, estimatedSpanCount: 200 }),
		)
		const baseStub = makeWarehouseStub({ tracesAggregateRows: alertRows })
		const stub = adapt.stub ? adapt.stub(baseStub) : baseStub
		const turns: Array<string> = []
		const chatSessions = fakeChatSessions(() => ({
			beginTurn: async (input: { sessionId: string; messageId: string }) => {
				turns.push(input.sessionId)
				return { cursor: 0, messageId: input.messageId, turnMessageId: input.messageId }
			},
		}))
		const createRule = Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_triage_storm")
			const userId = asUserId("user_triage_storm")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Every service error rate",
					severity: "critical",
					enabled: true,
					groupBy: ["service.name"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					minimumSampleCount: 10,
					consecutiveBreachesRequired: 1,
					consecutiveHealthyRequired: 2,
					renotifyIntervalMinutes: 30,
					destinationIds: [destination.id],
				}),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"insert into ai_triage_settings (org_id, enabled, max_runs_per_day, updated_at) values ($1, true, 100, now())",
					[orgId],
				),
			)
			return { alerts, orgId, rule }
		})
		const committedStates = (ruleId: string) =>
			Effect.promise(() =>
				queryFirstRow<{ n: number }>(
					testDb,
					"select count(*)::int as n from alert_rule_states where rule_id = $1",
					[ruleId],
				),
			).pipe(Effect.map((row) => row?.n ?? 0))
		const layer = makeLayer(testDb, stub, {
			fetch: okFetch,
			chatSessions,
			now: adapt.now ?? Clock.currentTimeMillis,
		})
		return { groups, turns, createRule, committedStates, layer }
	}

	it.effect("starts a grouped rule's investigations after its state is written, several at once", () => {
		const testDb = freshDb()
		const { groups, turns, createRule, committedStates, layer } = setupTriageStorm(testDb, 12)

		return Effect.gen(function* () {
			const { alerts, orgId, rule } = yield* createRule
			// What the classifier sees when it is called: how many of the rule's groups have a
			// committed state row, and how many classifications are in flight with it.
			const inFlight = yield* Ref.make(0)
			const peakInFlight = yield* Ref.make(0)
			const statesAtFirstCall = yield* Ref.make<number | null>(null)
			const classifier = Layer.succeed(IncidentClassifier, {
				classify: () =>
					Effect.gen(function* () {
						const states = yield* committedStates(rule.id)
						yield* Ref.update(statesAtFirstCall, (seen) => seen ?? states)
						const current = yield* Ref.updateAndGet(inFlight, (n) => n + 1)
						yield* Ref.update(peakInFlight, (peak) => Num.ReducerMax.combine(peak, current))
						yield* Effect.yieldNow.pipe(Effect.repeat({ times: 5 }))
						yield* Ref.update(inFlight, (n) => n - 1)
						return null
					}),
			})

			yield* alerts.runSchedulerTick().pipe(Effect.provide(classifier))

			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, groups.length)
			assert.lengthOf(turns, groups.length)
			assert.strictEqual(yield* Ref.get(statesAtFirstCall), groups.length)
			assert.isAbove(yield* Ref.get(peakInFlight), 1)
		}).pipe(Effect.provide(layer))
	})
})

describe("AlertsService same-window retries", () => {
	it.effect("counts each service of a rule once per window when one of them fails and is retried", () => {
		const testDb = freshDb()
		const failing = { next: false }
		const queries = { count: 0 }
		const rows = [tracesRow({ count: 500, errorRate: 42 })]
		const warehouse = makeWarehouseStub({
			tracesAggregateRows: rows,
			beforeQuery: () =>
				Effect.suspend(() => {
					queries.count += 1
					return failing.next && queries.count === 2
						? Effect.fail(new WarehouseQueryError({ message: "transient", pipeName: "trace" }))
						: Effect.void
				}),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_same_window")
			const userId = asUserId("user_same_window")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "two breaches",
					severity: "critical",
					enabled: true,
					serviceNames: ["checkout", "payments"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					minimumSampleCount: 10,
					consecutiveBreachesRequired: 4,
					consecutiveHealthyRequired: 2,
					renotifyIntervalMinutes: 30,
					destinationIds: [destination.id],
				}),
			)
			const breaches = Effect.promise(() =>
				testDb.pglite.query<{ group_key: string; consecutive_breaches: number }>(
					`SELECT group_key, consecutive_breaches FROM alert_rule_states
					 WHERE group_key <> '__total__' ORDER BY group_key`,
				),
			).pipe(
				Effect.map(({ rows }) => Arr.map(rows, (row) => [row.group_key, row.consecutive_breaches])),
			)
			/** One tick whose second query fails, then the retry of it in the same minute. */
			const failThenRetry = Effect.fnUntraced(function* (samplesOnRetry = 500) {
				rows[0] = tracesRow({ count: 500, errorRate: 42 })
				queries.count = 0
				failing.next = true
				yield* alerts.runSchedulerTick()
				failing.next = false
				rows[0] = tracesRow({ count: samplesOnRetry, errorRate: 42 })
				yield* TestClock.adjust("5 seconds")
				yield* alerts.runSchedulerTick()
			})

			yield* failThenRetry()
			assert.deepStrictEqual(yield* breaches, [
				["checkout", 1],
				["payments", 1],
			])
			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 0)

			// The next window counts both again.
			yield* TestClock.adjust("1 minute")
			yield* failThenRetry()
			assert.deepStrictEqual(yield* breaches, [
				["checkout", 2],
				["payments", 2],
			])
			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 0)

			// Too few samples on the retry judges nothing: the breach its first check counted stays.
			yield* TestClock.adjust("1 minute")
			yield* failThenRetry(3)
			assert.deepStrictEqual(yield* breaches, [
				["checkout", 3],
				["payments", 2],
			])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse, { fetch: okFetch })))
	})
})
