import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	Array as Arr,
	Duration,
	Effect,
	Exit,
	Layer,
	Number as Num,
	Order,
	Ref,
	String as Str,
	type Tracer,
} from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as Orm from "@maple-dev/effect-orm/database"
import { AlertIncidents, AlertRuleClaims, AlertRules } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { AlertRuleUpsertRequest, type AlertDestinationId } from "@maple/domain/http"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { makeRecordingTracer, spansNamed } from "@maple/backend/testing/recording-tracer"
import {
	type AlertServices,
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	emptyWarehouseRows,
	makeLayer,
	makeWarehouseStub,
	okFetch,
	tracesRow,
} from "./alerts-service-test-support"
import { stubCompiledQuery } from "./alerts-warehouse-test-support"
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
	name = "Grouped error rate",
) =>
	alerts.createRule(
		orgId,
		userId,
		adminGrants,
		new AlertRuleUpsertRequest({
			name,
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
		Effect.map(
			interruptedBatch((db, claimedAt) =>
				db.run(
					PG.update(AlertRuleClaims)
						.set({ lastScheduledAt: Num.sum(claimedAt, 30_000) })
						.where(($) => [$.lastScheduledAt.eq(claimedAt)]),
				),
			),
			assertStoppedMidBatch,
		),
	)

	it.effect("refuses the rest of a batch once the claim was released as expired", () =>
		Effect.map(
			interruptedBatch((db, claimedAt) =>
				db.run(
					PG.update(AlertRuleClaims)
						.set({ lastScheduledAt: 0 })
						.where(($) => [$.lastScheduledAt.eq(claimedAt)]),
				),
			),
			assertStoppedMidBatch,
		),
	)
})

describe("AlertsService trigger chart", () => {
	it.effect("reads no chart for a group seen for the first time, and one for a group with history", () => {
		const testDb = createTestDb(trackedDbs)
		const chartReads = Ref.makeUnsafe<ReadonlyArray<string>>([])
		const base = makeWarehouseStub({ tracesAggregateRows: breachingRows(["checkout"]) })
		const evaluationRows = Effect.succeed(breachingRows(["checkout"]))
		const stub: WarehouseQueryServiceApi = {
			...base,
			compiledQuery: stubCompiledQuery((options) =>
				options?.context === "alertChartSeries"
					? Ref.update(chartReads, Arr.append("read")).pipe(Effect.as(emptyWarehouseRows))
					: evaluationRows,
			),
			compiledQueryWithCapabilities: (_tenant, compile) =>
				evaluationRows.pipe(
					Effect.flatMap((rows) =>
						Effect.runSync(compile(baselineWarehouseCapabilities()))
							.decodeRows(rows)
							.pipe(Effect.orDie),
					),
				),
		}
		const triggerSparklines = (ruleId: string) =>
			Effect.promise(() =>
				testDb.pglite.query<{ sparkline: string | null }>(
					`select payload_json->>'sparkline' as "sparkline" from alert_delivery_events
					  where rule_id = $1 and event_type = 'trigger'`,
					[ruleId],
				),
			).pipe(Effect.map((result) => Arr.map(result.rows, (row) => row.sparkline)))
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_trigger_chart")
			const userId = asUserId("user_trigger_chart")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)

			// Opens on its first check: the group has no earlier checks to draw.
			const fresh = yield* createGroupedRule(alerts, orgId, userId, destination.id)
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(yield* Ref.get(chartReads), [])
			assert.deepStrictEqual(yield* triggerSparklines(fresh.id), [null])

			// Opens on its second check: the first one is on the chart.
			const seen = yield* createGroupedRule(alerts, orgId, userId, destination.id, 2, "Seen error rate")
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(yield* Ref.get(chartReads), [])
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(yield* Ref.get(chartReads), ["read"])
			assert.lengthOf(yield* triggerSparklines(seen.id), 1)
		}).pipe(Effect.provide(makeLayer(testDb, stub, { fetch: okFetch })))
	})
})
