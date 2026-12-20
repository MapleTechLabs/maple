import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	Array as Arr,
	Duration,
	Effect,
	Layer,
	Number as Num,
	Option,
	Ref,
	String as Str,
	Tracer,
} from "effect"
import { TestClock } from "effect/testing"
import { AlertRuleUpsertRequest, WebhookAlertDestinationConfig } from "@maple/domain/http"
import type { DatabaseError, RowSchema, StatementInput } from "@maple-dev/effect-orm/database"
import type { CompiledQueryDecodeError } from "@maple-dev/effect-orm/postgres"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import type { MapleDb } from "@maple/db/client"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, queryFirstRow, type TestDb } from "@maple/backend/testing/test-pglite"
import {
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createWebhookDestination,
	makeLayer,
	makeWarehouseStub,
	okFetch,
	tracesRow,
} from "./alerts-service-test-support"
import { aroundWarehouseQueries, resolveStubCompiled } from "./alerts-warehouse-test-support"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

const GROUPS = 30
const ORPHAN_SPAN = "AlertsService.resolveOrphanedGroupIncidents"
const services = Arr.makeBy(GROUPS, (index) => `svc-${Str.padStart(2, "0")(String(index))}`)
const breaching = (groupName: string) =>
	tracesRow({ groupName, count: 500, errorRate: 42, estimatedSpanCount: 500 })

/** A liveness row that reads as steady traffic in every probe window, so absence is believed. */
const steadyLiveness = {
	minutesWithData: 5,
	spanCount: 200,
	estimatedSpanCount: 200,
	errorCount: 0,
	estimatedErrorCount: 0,
	lastSeen: "2023-11-14 22:13:00",
}

const insideSpan = (span: Tracer.AnySpan | undefined, name: string): boolean =>
	span === undefined || span._tag !== "Span"
		? false
		: span.name === name || insideSpan(Option.getOrUndefined(span.parent), name)

/**
 * A grouped error-rate rule over GROUPS services: the first tick opens one incident per service,
 * the second sees only svc-00, so the other GROUPS - 1 groups are orphans. `onProbe` runs on
 * every liveness probe, which orphan resolution makes before it writes. `onChart` runs on the
 * first warehouse read after a probe: an all-clear's chart, built before the resolve writes.
 */
const runOrphanTicks = (
	onProbe: (testDb: TestDb) => Effect.Effect<void>,
	onChart: (testDb: TestDb) => Effect.Effect<void> = () => Effect.void,
	beforeSecondTick: (testDb: TestDb) => Effect.Effect<void> = () => Effect.void,
	livenessRow: Record<string, unknown> = steadyLiveness,
) => {
	// Warehouse reads made inside orphan resolution after its probes: the all-clears' charts.
	const orphanChartReads = Ref.makeUnsafe(0)
	const testDb = createTestDb(trackedDbs)
	const state = { tracesAggregateRows: Arr.map(services, breaching) }
	const base = makeWarehouseStub(state)
	// 0: no probe yet, 1: probed, 2: `onChart` ran.
	const chartHook = Ref.makeUnsafe(0)
	const stub: WarehouseQueryServiceApi = {
		...aroundWarehouseQueries(base, ({ method }, effect) =>
			method !== "compiledQuery"
				? effect
				: Effect.gen(function* () {
						const span = yield* Effect.currentSpan.pipe(Effect.orElseSucceed(() => undefined))
						if (insideSpan(span, ORPHAN_SPAN)) yield* Ref.update(orphanChartReads, Num.increment)
						const fire = yield* Ref.modify(chartHook, (n) => [n === 1, n === 1 ? 2 : n])
						if (fire) yield* onChart(testDb)
						return yield* effect
					}),
		),
		compiledQueryFirst: (tenant, compiled, options) => {
			const query = resolveStubCompiled(compiled)
			return Str.includes("service_operations_minutely")(query.sql)
				? Effect.andThen(
						Effect.andThen(
							onProbe(testDb),
							Ref.update(chartHook, (n) => (n === 0 ? 1 : n)),
						),
						query.decodeFirstRow([livenessRow]).pipe(Effect.orDie),
					)
				: base.compiledQueryFirst(tenant, compiled, options)
		},
	}
	// Counts the SQL statements orphan resolution runs: each `db.run` or raw `db.query` in its span.
	const orphanStatements = Ref.makeUnsafe(0)
	const countStatements = (db: MapleDb): MapleDb => {
		const run: MapleDb["run"] = (query, params) =>
			Effect.andThen(
				Ref.update(orphanStatements, Num.increment),
				params === undefined ? db.run(query) : db.run(query, params),
			)
		function query(
			statement: StatementInput,
		): Effect.Effect<ReadonlyArray<Record<string, unknown>>, DatabaseError>
		function query<A>(
			statement: StatementInput,
			schema: RowSchema<A>,
		): Effect.Effect<ReadonlyArray<A>, DatabaseError | CompiledQueryDecodeError>
		function query<A>(
			statement: StatementInput,
			schema?: RowSchema<A>,
		): Effect.Effect<
			ReadonlyArray<Record<string, unknown>> | ReadonlyArray<A>,
			DatabaseError | CompiledQueryDecodeError
		> {
			const count = Ref.update(orphanStatements, Num.increment)
			return schema === undefined
				? Effect.andThen(count, db.query(statement))
				: Effect.andThen(count, db.query(statement, schema))
		}
		return { ...db, run, query }
	}
	const countingDb: TestDb = {
		...testDb,
		layer: Layer.effect(
			Database,
			Effect.gen(function* () {
				const inner = yield* Database
				return Database.of({
					execute: (fn) =>
						Effect.gen(function* () {
							const span = yield* Effect.currentSpan.pipe(Effect.orElseSucceed(() => undefined))
							return yield* insideSpan(span, ORPHAN_SPAN)
								? inner.execute((db) => fn(countStatements(db)))
								: inner.execute(fn)
						}),
				})
			}),
		).pipe(Layer.provide(testDb.layer)),
	}

	return Effect.gen(function* () {
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
		const alerts = yield* alertServices
		const orgId = asOrgId("org_orphan_batch")
		const userId = asUserId("user_orphan_batch")
		const destination = yield* createWebhookDestination(alerts, orgId, userId)
		// Not on the rule: only an escalation step or an earlier rule version pages it.
		const other = yield* alerts.createDestination(
			orgId,
			userId,
			adminGrants,
			new WebhookAlertDestinationConfig({
				type: "webhook",
				name: "Escalation webhook",
				enabled: true,
				url: "https://example.com/maple-escalation",
				signingSecret: "webhook-secret",
			}),
		)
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
				destinationIds: [destination.id],
			}),
		)
		yield* alerts.runSchedulerTick()
		const opened = (yield* alerts.listIncidents(orgId)).incidents
		assert.lengthOf(opened, GROUPS)

		state.tracesAggregateRows = [breaching("svc-00")]
		yield* beforeSecondTick(testDb)
		yield* TestClock.adjust(Duration.minutes(1))
		yield* alerts.runSchedulerTick()

		const incidents = (yield* alerts.listIncidents(orgId)).incidents
		const events = (yield* alerts.listDeliveryEvents(orgId)).events
		const stateRows = yield* Effect.promise(() =>
			queryFirstRow<{ n: number }>(
				testDb,
				"select count(*)::int as n from alert_rule_states where rule_id = $1",
				[rule.id],
			),
		)
		return {
			incidents,
			events,
			destinationId: destination.id,
			otherDestinationId: other.id,
			stateRows: stateRows?.n ?? 0,
			statements: yield* Ref.get(orphanStatements),
			chartReads: yield* Ref.get(orphanChartReads),
		}
	}).pipe(Effect.provide(makeLayer(countingDb, stub, { fetch: okFetch })))
}

describe("AlertsService orphaned group resolution", () => {
	it.effect("resolves every orphan of a rule in one fenced write, a constant number of statements", () =>
		Effect.gen(function* () {
			const result = yield* runOrphanTicks(() => Effect.void)
			const resolved = Arr.filter(result.incidents, (i) => i.status === "resolved")
			assert.lengthOf(resolved, GROUPS - 1)
			assert.sameMembers(
				Arr.map(resolved, (i) => i.groupKey),
				Arr.filter(services, (s) => s !== "svc-00"),
			)
			const kept = Arr.filter(result.incidents, (i) => i.status === "open")
			assert.deepStrictEqual(
				Arr.map(kept, (i) => i.groupKey),
				["svc-00"],
			)
			// Reads before, inside and after the fenced write, the write itself (claim, rule, update,
			// insert, delete): 14 for 29 orphans, where one read per orphan would be 40 or more.
			assert.isAtLeast(result.statements, 8)
			assert.isAtMost(result.statements, 16)
			// Only svc-00's state row is left; the orphans' rows went with their incidents.
			assert.strictEqual(result.stateRows, 1)
			// Check routing on the same pair of ticks as the write and statement count.
			const resolves = Arr.filter(result.events, (e) => e.eventType === "resolve")
			assert.sameMembers(
				Arr.map(resolves, (e) => e.incidentId),
				Arr.map(resolved, (i) => i.id),
			)
			assert.isTrue(Arr.every(resolves, (e) => e.destinationId === result.destinationId))
			assert.strictEqual(Arr.filter(result.events, (e) => e.eventType === "trigger").length, GROUPS)
		}),
	)

	it.effect("sends an all-clear to a destination paged while the all-clears were being built", () =>
		Effect.gen(function* () {
			// svc-01 is paged at the escalation webhook after the probes, before the resolve commits.
			const result = yield* runOrphanTicks(
				() => Effect.void,
				(testDb) =>
					Effect.promise(() =>
						testDb.pglite.exec(
							`insert into alert_delivery_events (
							   id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
							   attempt_number, status, scheduled_at, payload_json, created_at, updated_at
							 ) select gen_random_uuid()::text, e.org_id, e.incident_id, e.rule_id, d.id,
							   e.delivery_key || ':escalation', 'trigger', 1, 'success', e.scheduled_at,
							   e.payload_json, e.created_at, e.updated_at
							 from alert_delivery_events e
							 join alert_incidents i on i.id = e.incident_id and i.group_key = 'svc-01'
							 join alert_destinations d on d.name = 'Escalation webhook'
							 where e.event_type = 'trigger'
							 limit 1`,
						),
					),
			)
			const svc01 = Arr.findFirst(result.incidents, (i) => i.groupKey === "svc-01")
			assert.isTrue(svc01._tag === "Some" && svc01.value.status === "resolved")
			const toOther = Arr.filter(
				result.events,
				(e) =>
					e.eventType === "resolve" &&
					e.destinationId === result.otherDestinationId &&
					svc01._tag === "Some" &&
					e.incidentId === svc01.value.id,
			)
			assert.lengthOf(toOther, 1)
		}),
	)

	it.effect("builds no chart for a flap-suppressed orphan that paged nobody", () =>
		Effect.gen(function* () {
			// Every incident's trigger was flap-suppressed: an inherited anchor and no page landed.
			const result = yield* runOrphanTicks(
				() => Effect.void,
				() => Effect.void,
				(testDb) =>
					Effect.promise(() =>
						testDb.pglite.exec(
							`update alert_incidents set last_delivered_event_type = null, last_notified_at = now();
							 delete from alert_delivery_events;`,
						),
					),
			)
			assert.lengthOf(
				Arr.filter(result.incidents, (i) => i.status === "resolved"),
				GROUPS - 1,
			)
			assert.isFalse(Arr.some(result.events, (e) => e.eventType === "resolve"))
			assert.strictEqual(result.chartReads, 0)
		}),
	)

	it.effect("sends a chartless all-clear for a page that landed after the first routing read", () =>
		Effect.gen(function* () {
			// Flap-suppressed incidents that paged nobody: nothing is owed at the first read, so no
			// chart is built. svc-01's escalation page lands just as the resolve updates the incidents,
			// before its fenced routing read, which then owes it an all-clear.
			const result = yield* runOrphanTicks(
				() => Effect.void,
				() => Effect.void,
				(testDb) =>
					Effect.promise(() =>
						testDb.pglite.exec(
							`update alert_incidents set last_delivered_event_type = null, last_notified_at = now();
							 delete from alert_delivery_events;
							 create function page_during_resolve() returns trigger as $$
							 begin
							   insert into alert_delivery_events (
							     id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
							     attempt_number, status, scheduled_at, payload_json, created_at, updated_at
							   ) select gen_random_uuid()::text, i.org_id, i.id, i.rule_id, d.id,
							     'escalation-page', 'trigger', 1, 'success', now(), '{}'::jsonb, now(), now()
							   from alert_incidents i
							   join alert_destinations d on d.name = 'Escalation webhook'
							   where i.group_key = 'svc-01' and i.status = 'resolved'
							     and not exists (select 1 from alert_delivery_events where delivery_key = 'escalation-page');
							   return null;
							 end $$ language plpgsql;
							 create trigger page_during_resolve after update on alert_incidents
							   for each statement execute function page_during_resolve();`,
						),
					),
			)
			const svc01 = Arr.findFirst(result.incidents, (i) => i.groupKey === "svc-01")
			assert.isTrue(svc01._tag === "Some" && svc01.value.status === "resolved")
			const resolves = Arr.filter(result.events, (e) => e.eventType === "resolve")
			assert.lengthOf(resolves, 1)
			assert.strictEqual(resolves[0]?.destinationId, result.otherDestinationId)
			assert.isTrue(svc01._tag === "Some" && resolves[0]?.incidentId === svc01.value.id)
			// Built inside the transaction, so without a warehouse read.
			assert.strictEqual(result.chartReads, 0)
		}),
	)

	it.effect("writes nothing when a later tick re-claimed the rule while it probed", () =>
		Effect.gen(function* () {
			const armed = Ref.makeUnsafe(true)
			const result = yield* runOrphanTicks((testDb) =>
				Effect.flatMap(Ref.getAndSet(armed, false), (fire) =>
					fire
						? Effect.promise(() =>
								testDb.pglite.exec(
									"update alert_rule_claims set last_scheduled_at = last_scheduled_at + interval '30 seconds'",
								),
							)
						: Effect.void,
				),
			)
			assert.lengthOf(
				Arr.filter(result.incidents, (i) => i.status === "open"),
				GROUPS,
			)
			assert.isFalse(Arr.some(result.events, (e) => e.eventType === "resolve"))
			assert.strictEqual(result.stateRows, GROUPS)
		}),
	)

	it.effect(
		"does not stamp holdReason or heldSince when the rule claim was invalidated before recordHold",
		() =>
			Effect.gen(function* () {
				const quietLiveness = {
					minutesWithData: 0,
					spanCount: 0,
					estimatedSpanCount: 0,
					errorCount: 0,
					estimatedErrorCount: 0,
					lastSeen: "2023-11-14 22:00:00",
				}
				const armed = Ref.makeUnsafe(true)
				const result = yield* runOrphanTicks(
					(testDb) =>
						Effect.flatMap(Ref.getAndSet(armed, false), (fire) =>
							fire
								? Effect.promise(() =>
										testDb.pglite.exec(
											"update alert_rule_claims set last_scheduled_at = last_scheduled_at + interval '30 seconds'",
										),
									)
								: Effect.void,
						),
					() => Effect.void,
					() => Effect.void,
					quietLiveness,
				)
				assert.lengthOf(
					Arr.filter(result.incidents, (i) => i.status === "open"),
					GROUPS,
				)
				assert.isTrue(
					Arr.every(result.incidents, (i) => i.holdReason === null && i.heldSince === null),
				)
			}),
	)
})
