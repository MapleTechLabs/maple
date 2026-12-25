import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	Array as Arr,
	Duration,
	Effect,
	Exit,
	Layer,
	Number as Num,
	Option,
	Order,
	Ref,
	Schema,
	String as Str,
	type Tracer,
} from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as Orm from "@maple-dev/effect-orm/database"
import { AlertIncidents, AlertRuleClaims, AlertRules } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { AlertRuleId, AlertRuleUpsertRequest, type AlertDestinationId } from "@maple/domain/http"
import { Database, type DatabaseApi, DatabaseError } from "@maple/backend-platform/DatabaseLive"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	makeStatementRecorder,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { makeRecordingTracer, spansNamed } from "@maple/backend-testing/recording-tracer"
import {
	type AlertServices,
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	makeLayer,
	makeWarehouseStub,
	okFetch,
	tracesRow,
} from "./alerts-service-test-support"
import { batchFailure } from "./alert-scheduler"
import { AlertRuleClaimLostError } from "./alert-service-shared"
import { makeAlertRuleClaims } from "./alert-rule-claims"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

// Most spans open at one instant.
const maxOverlap = (spans: ReadonlyArray<Tracer.NativeSpan>) => {
	const edges = Arr.flatMap(spans, (span) =>
		span.status._tag === "Ended"
			? [
					{ at: span.status.startTime, step: 1 },
					{ at: span.status.endTime, step: -1 },
				]
			: [],
	)
	const ordered = Arr.sort(
		edges,
		Order.combine(
			Order.mapInput(Order.BigInt, (edge: { at: bigint; step: number }) => edge.at),
			Order.mapInput(Order.Number, (edge: { at: bigint; step: number }) => edge.step),
		),
	)
	return Arr.reduce(ordered, { open: 0, max: 0 }, ({ open, max }, edge) => {
		const next = Num.sum(open, edge.step)
		return { open: next, max: Num.ReducerMax.combine(max, next) }
	}).max
}

const serviceNames = (count: number) =>
	Arr.makeBy(count, (index) => `svc-${Str.padStart(3, "0")(String(index))}`)

const breachingRows = (services: ReadonlyArray<string>) =>
	Arr.map(services, (groupName) =>
		tracesRow({ groupName, count: 200, errorRate: 42, estimatedSpanCount: 200 }),
	)

const createGroupedRule = (
	alerts: AlertServices,
	orgId: ReturnType<typeof asOrgId>,
	userId: ReturnType<typeof asUserId>,
	destinationId: AlertDestinationId,
	consecutiveBreachesRequired = 1,
) =>
	alerts.createRule(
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
			consecutiveBreachesRequired,
			consecutiveHealthyRequired: 1,
			renotifyIntervalMinutes: 30,
			destinationIds: [destinationId],
		}),
	)

// Every incident against its group's state row, both stamped with the tick's claim time.
const incidentsWithState = (testDb: TestDb, ruleId: string) =>
	Effect.promise(() =>
		testDb.pglite.query<{ incidents: number; withState: number; deliveries: number }>(
			`select count(*)::int as "incidents",
			        count(s.group_key) filter (
			          where s.last_evaluated_at = i.first_triggered_at and s.consecutive_breaches = 1
			        )::int as "withState",
			        (select count(*)::int from alert_delivery_events d where d.rule_id = $1) as "deliveries"
			   from alert_incidents i
			   left join alert_rule_states s on s.rule_id = i.rule_id and s.group_key = i.group_key
			  where i.rule_id = $1`,
			[ruleId],
		),
	).pipe(Effect.map((result) => result.rows[0] ?? { incidents: 0, withState: 0, deliveries: 0 }))

describe("AlertsService claim fence lock", () => {
	it.effect(
		"shares the claim and rule rows with sibling writes, and still blocks a re-claim or an edit",
		() => {
			// PGlite is one backend: the fenced write prepares its own transaction, so its row locks
			// outlive it and NOWAIT probes can read their mode without waiting on them.
			const testDb = createTestDb(trackedDbs, ["-c", "max_prepared_transactions=1"])
			const probe = (sql: string) =>
				Effect.promise(() =>
					testDb.pglite.exec(sql).then(
						() => "free",
						(error: unknown) =>
							Str.includes("could not obtain lock")(String(error)) ? "locked" : String(error),
					),
				)
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_fence_lock")
				const userId = asUserId("user_fence_lock")
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				const claimedAt = DEFAULT_CLOCK_EPOCH_MS
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`insert into alert_rule_claims (rule_id, org_id, last_scheduled_at)
					 values ($1, $2, to_timestamp($3 / 1000.0))`,
						[rule.id, orgId, claimedAt],
					),
				)
				const database = yield* Database
				const [stored] = yield* database.execute((db) =>
					db.run(
						PG.from(AlertRules)
							.select("updatedAt")
							.where(($) => [$.id.eq(rule.id)]),
					),
				)
				const claims = makeAlertRuleClaims({ database, warehouse: makeWarehouseStub({}) })
				yield* claims.writeUnderClaim(
					{ ruleId: rule.id, claimedAt, ruleUpdatedAt: stored?.updatedAt ?? 0 },
					(db) => db.execute(Orm.sql`prepare transaction 'fenced_write'`),
				)

				const claimRow = `select 1 from alert_rule_claims where rule_id = '${rule.id}'`
				const ruleRow = `select 1 from alert_rules where id = '${rule.id}'`
				const locks = {
					siblingClaim: yield* probe(`${claimRow} for share nowait`),
					siblingRule: yield* probe(`${ruleRow} for share nowait`),
					reclaim: yield* probe(`${claimRow} for update nowait`),
					edit: yield* probe(`${ruleRow} for update nowait`),
				}
				yield* Effect.promise(() => testDb.pglite.exec("rollback prepared 'fenced_write'"))
				assert.deepStrictEqual(locks, {
					siblingClaim: "free",
					siblingRule: "free",
					reclaim: "locked",
					edit: "locked",
				})
			}).pipe(
				Effect.provide(
					Layer.merge(makeLayer(testDb, makeWarehouseStub({}), { fetch: okFetch }), testDb.layer),
				),
			)
		},
	)
})

describe("AlertsService concurrent group writes", () => {
	it.live("opens a wide rule's incidents a few groups at a time, each after its own state row", () => {
		const testDb = createTestDb(trackedDbs)
		const services = serviceNames(40)
		const { spans, tracer } = makeRecordingTracer()
		// Each statement waits like a Hyperdrive round trip, so groups that run together overlap.
		const roundTripDb: TestDb = {
			...testDb,
			layer: Layer.effect(
				Database,
				Effect.gen(function* () {
					const inner = yield* Database
					return Database.of({
						execute: (fn) => Effect.andThen(Effect.sleep(Duration.millis(5)), inner.execute(fn)),
					})
				}),
			).pipe(Layer.provide(testDb.layer)),
		}
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_group_concurrency")
			const userId = asUserId("user_group_concurrency")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createGroupedRule(alerts, orgId, userId, destination.id)

			yield* alerts.runSchedulerTick().pipe(Effect.withTracer(tracer))

			const groups = spansNamed(spans, "AlertsService.processEvaluation")
			assert.lengthOf(groups, services.length)
			const overlap = maxOverlap(groups)
			assert.isAbove(overlap, 1, "groups overlap")
			assert.isAtMost(overlap, 4, "within the pool's share for one rule")
			const stored = yield* incidentsWithState(testDb, rule.id)
			assert.deepStrictEqual(stored, {
				incidents: services.length,
				withState: services.length,
				deliveries: services.length,
			})
		}).pipe(
			Effect.provide(
				makeLayer(roundTripDb, makeWarehouseStub({ tracesAggregateRows: breachingRows(services) }), {
					fetch: okFetch,
				}),
			),
		)
	})

	it.effect("stores each quiet group's state without a span for it", () => {
		const testDb = createTestDb(trackedDbs)
		const services = serviceNames(12)
		const { spans, tracer } = makeRecordingTracer()
		const quietRows = Arr.map(services, (groupName) =>
			tracesRow({ groupName, count: 200, errorRate: 1, estimatedSpanCount: 200 }),
		)
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_quiet_groups")
			const userId = asUserId("user_quiet_groups")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createGroupedRule(alerts, orgId, userId, destination.id)

			yield* alerts.runSchedulerTick().pipe(Effect.withTracer(tracer))

			assert.lengthOf(spansNamed(spans, "AlertsService.processEvaluation"), 0)
			assert.lengthOf(spansNamed(spans, "AlertsService.flushRuleStates"), 1)
			const states = yield* Effect.promise(() =>
				testDb.pglite.query(`select 1 from alert_rule_states where rule_id = $1`, [rule.id]),
			)
			assert.lengthOf(states.rows, services.length)

			// Nothing changed a minute later, so there is no state to write and no span for it.
			yield* TestClock.adjust(Duration.minutes(1))
			const second = yield* alerts.runSchedulerTick().pipe(Effect.withTracer(tracer))
			assert.strictEqual(second.evaluatedCount, 1)
			assert.strictEqual(second.evaluationFailureCount, 0)
			assert.lengthOf(spansNamed(spans, "AlertsService.processEvaluation"), 0)
			assert.lengthOf(spansNamed(spans, "AlertsService.flushRuleStates"), 1)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: quietRows }), { fetch: okFetch }),
			),
		)
	})

	it.effect("keeps the span of a breach that opens no incident yet", () => {
		const testDb = createTestDb(trackedDbs)
		const services = serviceNames(3)
		const { spans, tracer } = makeRecordingTracer()
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_first_breach")
			const userId = asUserId("user_first_breach")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createGroupedRule(alerts, orgId, userId, destination.id, 2)

			yield* alerts.runSchedulerTick().pipe(Effect.withTracer(tracer))

			assert.lengthOf(spansNamed(spans, "AlertsService.processEvaluation"), services.length)
			assert.strictEqual((yield* incidentsWithState(testDb, rule.id)).incidents, 0)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: breachingRows(services) }), {
					fetch: okFetch,
				}),
			),
		)
	})

	// `interfere` runs through the Database service once `afterIncidents` incidents exist, so
	// it lands between two group transactions, never inside one.
	const interruptedBatch = (
		interfere: (db: MapleDb, claimedAt: number) => Effect.Effect<unknown, unknown>,
	) => {
		const testDb = createTestDb(trackedDbs)
		const services = serviceNames(12)
		const afterIncidents = 3
		const fired = Ref.makeUnsafe(false)
		const claimedAt = DEFAULT_CLOCK_EPOCH_MS
		const interferingDb: TestDb = {
			...testDb,
			layer: Layer.effect(
				Database,
				Effect.gen(function* () {
					const inner = yield* Database
					const maybeInterfere = Effect.gen(function* () {
						if (yield* Ref.get(fired)) return
						const opened = yield* inner.execute((db) =>
							db.run(PG.from(AlertIncidents).select("id")),
						)
						if (opened.length < afterIncidents) return
						if (yield* Ref.getAndSet(fired, true)) return
						yield* inner.execute((db) => interfere(db, claimedAt))
					}).pipe(Effect.orDie)
					return Database.of({
						execute: (fn) => Effect.tap(inner.execute(fn), () => maybeInterfere),
					})
				}),
			).pipe(Layer.provide(testDb.layer)),
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_group_reclaim")
			const userId = asUserId("user_group_reclaim")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createGroupedRule(alerts, orgId, userId, destination.id)
			yield* Ref.set(fired, false)
			const tick = yield* Effect.exit(alerts.runSchedulerTick())
			assert.isTrue(Exit.isSuccess(tick), "the lost rule does not fail the tick")
			assert.isTrue(yield* Ref.get(fired), "the claim changed mid-batch")
			return { stored: yield* incidentsWithState(testDb, rule.id), groups: services.length }
		}).pipe(
			Effect.provide(
				makeLayer(
					interferingDb,
					makeWarehouseStub({ tracesAggregateRows: breachingRows(services) }),
					{ fetch: okFetch },
				),
			),
		)
	}

	const assertStoppedMidBatch = ({
		stored,
		groups,
	}: Effect.Success<ReturnType<typeof interruptedBatch>>) => {
		assert.isAtLeast(stored.incidents, 3)
		assert.isBelow(stored.incidents, groups, "groups written after the change are refused")
		assert.strictEqual(stored.withState, stored.incidents)
		assert.strictEqual(stored.deliveries, stored.incidents)
	}

	it.effect("refuses the rest of a batch once another worker re-claims the rule", () =>
		Effect.gen(function* () {
			yield* Effect.map(
				interruptedBatch((db, claimedAt) =>
					db.run(
						PG.update(AlertRuleClaims)
							.set({ lastScheduledAt: Num.sum(claimedAt, 30_000) })
							.where(($) => [$.lastScheduledAt.eq(claimedAt)]),
					),
				),
				assertStoppedMidBatch,
			)

			// refuses the rest of a batch once the claim was released as expired
			yield* Effect.map(
				interruptedBatch((db, claimedAt) =>
					db.run(
						PG.update(AlertRuleClaims)
							.set({ lastScheduledAt: 0 })
							.where(($) => [$.lastScheduledAt.eq(claimedAt)]),
					),
				),
				assertStoppedMidBatch,
			)
		}),
	)
})

// The fence's claim row lock, one per fenced write.
const claimFences = (statements: ReadonlyArray<string>) =>
	Arr.filter(statements, (sql) => /alert_rule_claims/i.test(sql) && /for share/i.test(sql)).length

// The groups' own state rows: a rule's failure also writes its error on the ungrouped key.
const groupStateCount = (testDb: TestDb, ruleId: string, groupKeys: ReadonlyArray<string>) =>
	Effect.promise(() =>
		testDb.pglite.query<{ states: number }>(
			`select count(*)::int as "states" from alert_rule_states
			  where rule_id = $1 and group_key = any($2::text[])`,
			[ruleId, groupKeys],
		),
	).pipe(Effect.map((result) => result.rows[0]?.states ?? 0))

// The read a group makes for its flap history, after its evaluation and before its open.
const isFlapHistoryRead = (sql: string) =>
	/"alert_incidents"\."id" AS "id",\s+"alert_incidents"\."last_notified_at"/.test(sql)

// A database that does `interfere` once, before the first statement after a group read its
// flap history. `recorder` must trace the tick, so the wrapper can see which statements ran.
const interferedBeforeOpen = (
	testDb: TestDb,
	recorder: ReturnType<typeof makeStatementRecorder>,
	interfere: (inner: DatabaseApi) => Effect.Effect<void, DatabaseError>,
) => {
	const fired = Ref.makeUnsafe(false)
	const db: TestDb = {
		...testDb,
		layer: Layer.effect(
			Database,
			Effect.gen(function* () {
				const inner = yield* Database
				const maybeInterfere = Effect.gen(function* () {
					if (!Arr.some(recorder.statements(), isFlapHistoryRead)) return
					if (yield* Ref.getAndSet(fired, true)) return
					yield* interfere(inner)
				})
				return Database.of({
					execute: (fn) => Effect.andThen(maybeInterfere, inner.execute(fn)),
				})
			}),
		).pipe(Layer.provide(testDb.layer)),
	}
	return { db, fired }
}

const reclaim = (inner: DatabaseApi) =>
	inner
		.execute((db) =>
			db.run(
				PG.update(AlertRuleClaims)
					.set({ lastScheduledAt: Num.sum(DEFAULT_CLOCK_EPOCH_MS, 30_000) })
					.where(($) => [$.lastScheduledAt.eq(DEFAULT_CLOCK_EPOCH_MS)]),
			),
		)
		.pipe(Effect.asVoid)

const failNextStatement = () => Effect.fail(new DatabaseError({ message: "connection reset", cause: null }))

describe("AlertsService new group open", () => {
	it.effect("writes a new group's incident and state under one claim fence", () => {
		const testDb = createTestDb(trackedDbs)
		const services = serviceNames(3)
		const recorder = makeStatementRecorder()
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_open_fence")
			const userId = asUserId("user_open_fence")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createGroupedRule(alerts, orgId, userId, destination.id)

			yield* alerts.runSchedulerTick().pipe(Effect.withTracer(recorder.tracer))

			assert.strictEqual(claimFences(recorder.statements()), services.length, "one fence per group")
			assert.deepStrictEqual(yield* incidentsWithState(testDb, rule.id), {
				incidents: services.length,
				withState: services.length,
				deliveries: services.length,
			})
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: breachingRows(services) }), {
					fetch: okFetch,
				}),
			),
		)
	})

	it.effect("writes neither the incident nor the state when the claim is lost before the open", () => {
		const testDb = createTestDb(trackedDbs)
		const services = serviceNames(1)
		const recorder = makeStatementRecorder()
		const { db, fired } = interferedBeforeOpen(testDb, recorder, reclaim)
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_open_lost")
			const userId = asUserId("user_open_lost")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createGroupedRule(alerts, orgId, userId, destination.id)

			const tick = yield* Effect.exit(
				alerts.runSchedulerTick().pipe(Effect.withTracer(recorder.tracer)),
			)

			assert.isTrue(Exit.isSuccess(tick), "the lost rule does not fail the tick")
			assert.isTrue(yield* Ref.get(fired), "the claim moved after the flap history read")
			assert.deepStrictEqual(yield* incidentsWithState(testDb, rule.id), {
				incidents: 0,
				withState: 0,
				deliveries: 0,
			})
			assert.strictEqual(yield* groupStateCount(testDb, rule.id, services), 0)
		}).pipe(
			Effect.provide(
				makeLayer(db, makeWarehouseStub({ tracesAggregateRows: breachingRows(services) }), {
					fetch: okFetch,
				}),
			),
		)
	})

	it.effect("keeps a new group's state when the tick is interrupted before its open", () => {
		const testDb = createTestDb(trackedDbs)
		const services = serviceNames(1)
		const recorder = makeStatementRecorder()
		const { db, fired } = interferedBeforeOpen(testDb, recorder, () => Effect.interrupt)
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_open_interrupted")
			const userId = asUserId("user_open_interrupted")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createGroupedRule(alerts, orgId, userId, destination.id)

			const tick = yield* Effect.exit(
				alerts.runSchedulerTick().pipe(Effect.withTracer(recorder.tracer)),
			)

			assert.isTrue(yield* Ref.get(fired), "the tick was interrupted after the flap history read")
			assert.isTrue(Exit.hasInterrupts(tick))
			assert.strictEqual((yield* incidentsWithState(testDb, rule.id)).incidents, 0)
			assert.strictEqual(
				yield* groupStateCount(testDb, rule.id, services),
				1,
				"the evaluation is not lost",
			)
		}).pipe(
			Effect.provide(
				makeLayer(db, makeWarehouseStub({ tracesAggregateRows: breachingRows(services) }), {
					fetch: okFetch,
				}),
			),
		)
	})

	it.effect("keeps a new group's state when a read before its open fails", () => {
		const testDb = createTestDb(trackedDbs)
		const services = serviceNames(1)
		const recorder = makeStatementRecorder()
		const { db, fired } = interferedBeforeOpen(testDb, recorder, failNextStatement)
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_open_failed")
			const userId = asUserId("user_open_failed")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createGroupedRule(alerts, orgId, userId, destination.id)

			yield* Effect.exit(alerts.runSchedulerTick().pipe(Effect.withTracer(recorder.tracer)))

			assert.isTrue(yield* Ref.get(fired), "a statement after the flap history read failed")
			assert.strictEqual((yield* incidentsWithState(testDb, rule.id)).incidents, 0)
			assert.strictEqual(
				yield* groupStateCount(testDb, rule.id, services),
				1,
				"the evaluation is not lost",
			)
		}).pipe(
			Effect.provide(
				makeLayer(db, makeWarehouseStub({ tracesAggregateRows: breachingRows(services) }), {
					fetch: okFetch,
				}),
			),
		)
	})
})

describe("AlertsService group batch failure", () => {
	type BatchExit = Exit.Exit<void, AlertRuleClaimLostError | DatabaseError>
	const lost: BatchExit = Exit.fail(
		new AlertRuleClaimLostError({
			message: "re-claimed",
			ruleId: Schema.decodeSync(AlertRuleId)("00000000-0000-4000-8000-000000000020"),
			claimedAt: 1,
			currentClaimAt: 2,
		}),
	)
	const broken: BatchExit = Exit.fail(new DatabaseError({ message: "write failed", cause: null }))

	it("raises a lost claim over an earlier sibling's failure, so the new owner's state gets no error", () => {
		assert.deepStrictEqual(batchFailure([Exit.void, broken, lost]), Option.some(lost))

		// raises the first failure when the claim held, and nothing when every group succeeded
		assert.deepStrictEqual(batchFailure([Exit.void, broken, broken]), Option.some(broken))
		assert.deepStrictEqual(batchFailure([Exit.void, Exit.void]), Option.none())
	})
})
