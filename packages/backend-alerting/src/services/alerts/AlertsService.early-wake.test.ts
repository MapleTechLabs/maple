import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Deferred, Effect, HashMap, Number as Num, Ref, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	AlertRuleUpsertRequest,
	EmailAlertDestinationConfig,
	type AlertDestinationId,
	type OrgId,
} from "@maple/domain/http"
import { AlertDestinationId as DestinationId } from "@maple/primitives"
import { AlertingClusterWake, type AlertingClusterTrigger } from "@maple/backend-platform/cluster-wake"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { queryFirstRow, useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { AlertDeliveryService } from "./AlertDeliveryService"
import { admitEarlyWakes } from "./alert-delivery-wakes"
import {
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	DEFAULT_CLOCK_EPOCH_MS,
	insertDeliveryEventRow,
	makeLayer,
	makeWarehouseStub,
	stubEmailService,
	tracesRow,
	type AlertServices,
} from "./alerts-service-test-support"

const freshDb = useFreshTestDb()
const userId = asUserId("user_early_wake")

type DeliveryWake = Extract<AlertingClusterTrigger, { _tag: "AlertDeliveryDestination" }>

const breaching = (count: number) =>
	makeWarehouseStub({
		tracesAggregateRows: Arr.makeBy(count, (index) =>
			tracesRow({ groupName: `svc-${index}`, count: 200, errorRate: 42, estimatedSpanCount: 200 }),
		),
	})

/** A webhook that counts the notifications it was sent. */
const countingFetch = () => {
	const sent: Array<string> = []
	const fetchImpl: typeof fetch = async (input) => {
		sent.push(String(input))
		return new Response("ok", { status: 200 })
	}
	return { sent, fetchImpl }
}

const createRule = (
	alerts: AlertServices,
	orgId: OrgId,
	destinationId: AlertDestinationId,
	overrides: Partial<ConstructorParameters<typeof AlertRuleUpsertRequest>[0]> = {},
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
			consecutiveBreachesRequired: 1,
			consecutiveHealthyRequired: 1,
			renotifyIntervalMinutes: 30,
			destinationIds: [destinationId],
			...overrides,
		}),
	)

/** Runs a tick whose delivery wakes go to `onWake`, as the deployed cluster would receive them. */
const tickWith = (
	alerts: AlertServices,
	onWake: (wake: DeliveryWake) => Effect.Effect<boolean>,
	lane: "standard" | "long_query" = "standard",
) =>
	alerts.runSchedulerTick(lane).pipe(
		Effect.provideService(AlertingClusterWake, {
			trigger: (trigger) =>
				trigger._tag === "AlertDeliveryDestination" ? onWake(trigger) : Effect.succeed(true),
		}),
	)

const drain = Effect.map(
	AlertDeliveryService,
	(delivery) => (wake: DeliveryWake) =>
		delivery
			.drainDestination(wake.orgId, wake.destinationId, wake.ruleId)
			.pipe(Effect.orDie, Effect.as(true)),
)

const countDeliveries = (testDb: TestDb, where: string) =>
	Effect.promise(() =>
		queryFirstRow<{ count: number }>(
			testDb,
			`select count(*)::int as count from alert_delivery_events where ${where}`,
			[],
		),
	).pipe(Effect.map((row) => row?.count ?? 0))

describe("AlertsService early delivery wakes", () => {
	it.live("delivers a fast rule's alert while a slow rule in the same tick still runs", () => {
		const testDb = freshDb()
		const { sent, fetchImpl } = countingFetch()
		const slowOrg = asOrgId("org_early_wake_slow")
		const fastOrg = asOrgId("org_early_wake_fast")
		const delivered = Deferred.makeUnsafe<void>()
		const events: Array<string> = []
		const stub = breaching(1)
		// The slow org's query answers only once the fast org's alert is out.
		const gated = <A, E, R>(orgId: string, query: Effect.Effect<A, E, R>) =>
			orgId === slowOrg
				? Deferred.await(delivered).pipe(
						Effect.timeoutOrElse({
							duration: "5 seconds",
							orElse: () => Effect.sync(() => void events.push("gave up waiting")),
						}),
						Effect.andThen(Effect.sync(() => events.push("slow query answered"))),
						Effect.andThen(query),
					)
				: query
		const warehouse: WarehouseQueryServiceApi = {
			...stub,
			compiledQuery: (tenant, ...rest) => gated(tenant.orgId, stub.compiledQuery(tenant, ...rest)),
			compiledQueryWithCapabilities: (tenant, ...rest) =>
				gated(tenant.orgId, stub.compiledQueryWithCapabilities(tenant, ...rest)),
		}
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const deliver = yield* drain
			yield* Effect.forEach([slowOrg, fastOrg], (orgId) =>
				Effect.flatMap(createWebhookDestination(alerts, orgId, userId), (destination) =>
					createRule(alerts, orgId, destination.id),
				),
			)

			yield* tickWith(alerts, (wake) =>
				deliver(wake).pipe(
					Effect.tap(() =>
						wake.orgId === fastOrg
							? Effect.sync(() => events.push("fast alert delivered")).pipe(
									Effect.andThen(Deferred.succeed(delivered, undefined)),
								)
							: Effect.void,
					),
				),
			)

			assert.deepStrictEqual(Arr.take(events, 2), ["fast alert delivered", "slow query answered"])
			assert.lengthOf(sent, 2)
		}).pipe(Effect.provide(makeLayer(testDb, warehouse, { fetch: fetchImpl })))
	})

	it.live("sends a 50-group burst of one rule as one digest", () => {
		const testDb = freshDb()
		const emails: Array<{ to: string; subject: string; html: string }> = []
		const orgId = asOrgId("org_early_wake_burst")
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const deliver = yield* drain
			const destination = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new EmailAlertDestinationConfig({
					type: "email",
					name: "On-call inbox",
					enabled: true,
					memberUserIds: [asUserId("user_ops")],
				}),
			)
			const rule = yield* createRule(alerts, orgId, destination.id)
			const wakes = yield* Ref.make(
				Arr.empty<{ readonly wake: DeliveryWake; readonly queued: number }>(),
			)

			yield* tickWith(alerts, (wake) =>
				countDeliveries(testDb, "status = 'queued'").pipe(
					Effect.flatMap((queued) => Ref.update(wakes, Arr.append({ wake, queued }))),
					Effect.as(true),
				),
			)

			// One early wake, after the rule's last group committed, then the one at the tick's end.
			const received = yield* Ref.get(wakes)
			assert.deepStrictEqual(
				Arr.map(received, ({ wake, queued }) => [wake.ruleId, queued]),
				[
					[rule.id, 50],
					[undefined, 50],
				],
			)
			yield* Effect.forEach(received, ({ wake }) => deliver(wake))
			assert.lengthOf(emails, 1)
			assert.include(emails[0]?.subject ?? "", "50 triggered")
			assert.strictEqual(
				yield* countDeliveries(
					testDb,
					"status = 'success' and provider_message like '%in a digest of 50'",
				),
				50,
			)
		}).pipe(Effect.provide(makeLayer(testDb, breaching(50), {}, stubEmailService(emails))))
	})

	it.live("leaves another rule's queued rows alone, so its own burst is not split", () => {
		const testDb = freshDb()
		const { sent, fetchImpl } = countingFetch()
		const orgId = asOrgId("org_early_wake_scope")
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const delivery = yield* AlertDeliveryService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const done = yield* createErrorRateRule(alerts, orgId, userId, destination.id, "Done")
			const running = yield* createErrorRateRule(alerts, orgId, userId, destination.id, "Still running")
			yield* Effect.forEach([done, running], (rule, index) =>
				Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: `00000000-0000-4000-9000-00000000000${index}`,
						orgId,
						incidentId: null,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: `scope-${index}`,
						eventType: "test",
						attemptNumber: 1,
						status: "queued",
						scheduledAt: 1_000,
						payloadJson: "{}",
					}),
				),
			)

			yield* delivery.drainDestination(orgId, destination.id, done.id)

			assert.lengthOf(sent, 1)
			assert.strictEqual(
				yield* countDeliveries(testDb, `status = 'queued' and rule_id = '${running.id}'`),
				1,
			)
		}).pipe(Effect.provide(makeLayer(testDb, breaching(1), { fetch: fetchImpl })))
	})

	it.effect("retries an early send that failed after the next tick's spread, not inside it", () => {
		const testDb = freshDb()
		const failing: typeof fetch = async () => new Response("busy", { status: 503 })
		const orgId = asOrgId("org_early_wake_retry")
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const delivery = yield* AlertDeliveryService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createRule(alerts, orgId, destination.id)
			yield* tickWith(alerts, () => Effect.succeed(true))

			const early = yield* delivery.drainDestination(orgId, destination.id, rule.id)
			const whole = yield* delivery.drainDestination(orgId, destination.id)

			assert.isNotNull(whole.nextAtMs)
			assert.strictEqual(early.nextAtMs, Num.sum(whole.nextAtMs ?? 0, 15_000))
		}).pipe(
			Effect.provide(
				makeLayer(testDb, breaching(1), { fetch: failing, schedulerSpreadMs: () => 15_000 }),
			),
		)
	})

	it.live("sends once when a destination is woken early, twice at once, and again later", () => {
		const testDb = freshDb()
		const { sent, fetchImpl } = countingFetch()
		const orgId = asOrgId("org_early_wake_double")
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const deliver = yield* drain
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createRule(alerts, orgId, destination.id)

			yield* tickWith(alerts, (wake) =>
				Effect.all([deliver(wake), deliver(wake)], { concurrency: "unbounded" }).pipe(
					Effect.as(true),
				),
			)
			yield* deliver({ _tag: "AlertDeliveryDestination", orgId, destinationId: destination.id })

			assert.lengthOf(sent, 1)
			assert.strictEqual(yield* countDeliveries(testDb, "status = 'success'"), 1)
		}).pipe(Effect.provide(makeLayer(testDb, breaching(1), { fetch: fetchImpl })))
	})

	it.effect("sends the all-clear after its alert, and never an alert whose incident has resolved", () => {
		const testDb = freshDb()
		const eventTypes: Array<string> = []
		const fetchImpl: typeof fetch = async (_input, init) => {
			eventTypes.push(/"eventType":"(\w+)"/.exec(String(init?.body))?.[1] ?? "unknown")
			return new Response("ok", { status: 200 })
		}
		const orgId = asOrgId("org_early_wake_order")
		const rowsAt = (errorRate: number) => [
			tracesRow({ groupName: "svc", count: 200, errorRate, estimatedSpanCount: 200 }),
		]
		const state = { tracesAggregateRows: rowsAt(42) }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const deliver = yield* drain
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createRule(alerts, orgId, destination.id)
			const tickAt = (errorRate: number, onWake: (wake: DeliveryWake) => Effect.Effect<boolean>) =>
				Effect.gen(function* () {
					state.tracesAggregateRows = rowsAt(errorRate)
					yield* tickWith(alerts, onWake)
					yield* TestClock.adjust("1 minute")
				})

			yield* tickAt(42, deliver)
			yield* tickAt(1, deliver)
			assert.deepStrictEqual(eventTypes, ["trigger", "resolve"])

			// Past the flap window, every wake of the next alert is lost: it is still queued when
			// the rule recovers.
			yield* TestClock.adjust("1 hour")
			yield* tickAt(42, () => Effect.succeed(false))
			assert.strictEqual(yield* countDeliveries(testDb, "status = 'queued'"), 1)
			yield* tickAt(1, deliver)
			assert.lengthOf(
				Arr.filter(eventTypes, (type) => type === "trigger"),
				1,
			)
			assert.strictEqual(yield* countDeliveries(testDb, "status = 'queued'"), 0)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: fetchImpl })))
	})

	it.live("keeps the tick whole when an early wake crashes, and delivers at its end", () => {
		const testDb = freshDb()
		const { sent, fetchImpl } = countingFetch()
		const orgId = asOrgId("org_early_wake_crash")
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const deliver = yield* drain
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createRule(alerts, orgId, destination.id)

			const early = yield* Ref.make(0)

			const tick = yield* tickWith(alerts, (wake) =>
				wake.ruleId === undefined
					? deliver(wake)
					: Effect.andThen(Ref.update(early, Num.increment), Effect.die("cluster unreachable")),
			)

			assert.strictEqual(yield* Ref.get(early), 1)

			assert.strictEqual(tick.evaluatedCount, 1)
			assert.strictEqual(tick.evaluationFailureCount, 0)
			assert.strictEqual(tick.deliveryFailureCount, 0)
			assert.lengthOf(sent, 1)
		}).pipe(Effect.provide(makeLayer(testDb, breaching(1), { fetch: fetchImpl })))
	})

	it.live("gives up on an early wake that hangs, and delivers at the tick's end", () => {
		const testDb = freshDb()
		const { sent, fetchImpl } = countingFetch()
		const orgId = asOrgId("org_early_wake_hang")
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const deliver = yield* drain
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createRule(alerts, orgId, destination.id)

			const early = yield* Ref.make(0)

			const tick = yield* tickWith(alerts, (wake) =>
				wake.ruleId === undefined
					? deliver(wake)
					: Effect.andThen(Ref.update(early, Num.increment), Effect.never),
			)

			assert.strictEqual(yield* Ref.get(early), 1)

			assert.strictEqual(tick.evaluationFailureCount, 0)
			assert.lengthOf(sent, 1)
		}).pipe(Effect.provide(makeLayer(testDb, breaching(1), { fetch: fetchImpl })))
	})

	it.live("delivers a long-query rule's alert from its own lane", () => {
		const testDb = freshDb()
		const { sent, fetchImpl } = countingFetch()
		const orgId = asOrgId("org_early_wake_long")
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const deliver = yield* drain
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createRule(alerts, orgId, destination.id, {
				name: "Long raw query",
				signalType: "raw_query",
				groupBy: null,
				rawQuerySql:
					"SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				minimumSampleCount: 0,
				evaluationIntervalMinutes: 5,
			})

			const tick = yield* tickWith(alerts, deliver, "long_query")

			assert.strictEqual(tick.evaluatedCount, 1)
			assert.lengthOf(sent, 1)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ rawQueryRows: [{ value: 9, samples: 100 }] }), {
					fetch: fetchImpl,
				}),
			),
		)
	})
})

describe("admitEarlyWakes", () => {
	const destination = (index: number) =>
		DestinationId.make(`00000000-0000-4000-8000-${Str.padStart(12, "0")(String(index))}`)
	const [one, two] = [destination(1), destination(2)]

	it("wakes once per destination, whatever a rule queued for it", () => {
		const [admitted, early] = admitEarlyWakes(HashMap.empty(), [one, two, one, one, one])
		assert.deepStrictEqual(admitted, [one, two])
		assert.strictEqual(HashMap.getUnsafe(early, one), 4)
	})

	it("leaves later rules' rows for the end of the tick once a destination would get a digest", () => {
		const [, first] = admitEarlyWakes(HashMap.empty(), [one])
		const [again, second] = admitEarlyWakes(first, [one, one])
		assert.deepStrictEqual(again, [one])
		const [past, third] = admitEarlyWakes(second, [one, two])
		assert.deepStrictEqual(past, [two])
		assert.strictEqual(HashMap.getUnsafe(third, one), 3)
	})

	it("stops at 50 destinations a tick", () => {
		const [admitted, early] = admitEarlyWakes(HashMap.empty(), Arr.makeBy(60, destination))
		assert.lengthOf(admitted, 50)
		assert.deepStrictEqual(admitEarlyWakes(early, [destination(59)])[0], [])
	})
})
