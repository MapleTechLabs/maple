// SAFETY-FILE: JSON in this test is emitted by the fixture before its fields are asserted.
import { EmailAlertDestinationConfig } from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Number as Num, Array as Arr, Clock, Duration, Effect, Fiber, Ref, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { EmailDeliveryError, type EmailService } from "@maple/backend/platform/EmailService"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import {
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	emptyWarehouseRows,
	insertDeliveryEventRow,
	makeLayer,
	makeWarehouseStub,
	stubEmailService,
} from "./alerts-service-test-support"

const trackedDbs: Array<TestDb> = []

afterEach(() => cleanupTestDbs(trackedDbs))

const fixedTime = 1_710_000_500_000
const SEND_MS = 400

const incidentId = (index: number) => `00000000-0000-4000-8000-${Str.padStart(12, "0")(String(index))}`
const deliveryId = (index: number) => `00000000-0000-4000-9000-${Str.padStart(12, "0")(String(index))}`

interface Send {
	readonly html: string
	readonly subject: string
	readonly startedAt: number
	readonly endedAt: number
}

/** An email provider whose send takes `durationOf(html)`, recording each send it finished. */
const timedEmail = (
	sends: Ref.Ref<ReadonlyArray<Send>>,
	durationOf: (html: string) => number = () => SEND_MS,
	failsOn: (html: string) => boolean = () => false,
): (typeof EmailService)["Service"] => ({
	...stubEmailService(),
	send: (_to, subject, html) =>
		Effect.gen(function* () {
			const startedAt = yield* Clock.currentTimeMillis
			yield* Effect.sleep(Duration.millis(durationOf(html)))
			if (failsOn(html)) return yield* new EmailDeliveryError({ message: "mailbox unavailable" })
			const endedAt = yield* Clock.currentTimeMillis
			yield* Ref.update(sends, (all) => [...all, { html, subject, startedAt, endedAt }])
		}),
})

interface QueuedRow {
	readonly incident: number
	readonly eventType: "trigger" | "resolve"
	readonly scheduledAt: number
}

/** One single-member email destination, open incidents, and their queued rows. */
const seed = (testDb: TestDb, incidents: number, queued: ReadonlyArray<QueuedRow>) =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const orgId = asOrgId("org_delivery_concurrency")
		const userId = asUserId("user_delivery_concurrency")
		const destination = yield* Effect.orDie(
			alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new EmailAlertDestinationConfig({
					type: "email",
					name: "On-call inbox",
					enabled: true,
					memberUserIds: [asUserId("user_ops")],
				}),
			),
		)
		const rule = yield* Effect.orDie(createErrorRateRule(alerts, orgId, userId, destination.id))
		// The rule itself queues nothing this tick.
		yield* Effect.promise(() =>
			executeSql(testDb, "update alert_rules set query_spec_json = $1::jsonb where id = $2", [
				"{}",
				rule.id,
			]),
		)
		yield* Effect.forEach(
			Arr.range(1, incidents),
			(index) =>
				Effect.promise(() =>
					executeSql(
						testDb,
						`insert into alert_incidents (
						   id, org_id, rule_id, incident_key, rule_name, group_key, signal_type,
						   severity, status, comparator, threshold, first_triggered_at,
						   last_triggered_at, dedupe_key, created_at, updated_at
						 ) values (
						   $1, $2, $3, $1, 'Rule', $4, 'error_rate', 'critical', 'open',
						   'gt', 5, now(), now(), $1, now(), now()
						 )`,
						[incidentId(index), orgId, rule.id, `group-${index}`],
					),
				),
			{ discard: true },
		)
		yield* Effect.forEach(
			queued,
			(row, index) =>
				Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: deliveryId(index + 1),
						orgId,
						incidentId: incidentId(row.incident),
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: `${row.eventType}-${row.incident}`,
						eventType: row.eventType,
						attemptNumber: 1,
						status: "queued",
						scheduledAt: row.scheduledAt,
						payloadJson: JSON.stringify({
							eventType: row.eventType,
							incidentId: incidentId(row.incident),
							incidentStatus: "open",
							dedupeKey: incidentId(row.incident),
							observed: { value: 9, sampleCount: 10 },
						}),
					}),
				),
			{ discard: true },
		)
		return alerts
	})

const triggers = (count: number): ReadonlyArray<QueuedRow> =>
	Arr.map(Arr.range(1, count), (incident) => ({
		incident,
		eventType: "trigger",
		scheduledAt: fixedTime - 1_000 + incident,
	}))

/** One scheduler tick, the clock stepped 100ms at a time for a minute. */
const runTick = (alerts: Effect.Success<typeof alertServices>) =>
	Effect.gen(function* () {
		const tick = yield* Effect.forkChild(alerts.runSchedulerTick())
		yield* Effect.forEach(Arr.range(1, 600), () => TestClock.adjust(Duration.millis(100)), {
			discard: true,
		})
		yield* Fiber.join(tick)
	})

const countRows = (testDb: TestDb, where: string) =>
	Effect.promise(() =>
		queryFirstRow<{ count: number }>(
			testDb,
			`select count(*)::int as count from alert_delivery_events where ${where}`,
			[],
		),
	).pipe(Effect.map((row) => row?.count ?? 0))

describe("AlertsService delivery concurrency", () => {
	it.effect("sends a burst to one email destination several rows at a time", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* TestClock.setTime(fixedTime)
			yield* Effect.gen(function* () {
				const alerts = yield* seed(testDb, 50, triggers(50))
				yield* runTick(alerts)
			}).pipe(
				Effect.provide(
					makeLayer(
						testDb,
						makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
						{},
						timedEmail(sends),
					),
				),
			)
			const all = yield* Ref.get(sends)
			assert.strictEqual(all.length, 50)
			// 50 rows at five at a time: ten rounds of 400ms, where one at a time takes 20s.
			const span =
				Num.ReducerMax.combineAll(Arr.map(all, (send) => send.endedAt)) -
				Num.ReducerMin.combineAll(Arr.map(all, (send) => send.startedAt))
			assert.isAtMost(span, (50 / 5) * SEND_MS + SEND_MS)
			assert.strictEqual(yield* countRows(testDb, "status = 'success'"), 50)
		})
	})

	it.effect("sends one incident's rows in queue order while other incidents run beside them", () => {
		const testDb = createTestDb(trackedDbs)
		// Incident 1 opens with a slow send and resolves with a fast one; four others are in between.
		const queued: ReadonlyArray<QueuedRow> = [
			...triggers(5),
			{ incident: 1, eventType: "resolve", scheduledAt: fixedTime - 500 },
		]
		const isIncidentOne = Str.includes("group-1")
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* TestClock.setTime(fixedTime)
			yield* Effect.gen(function* () {
				const alerts = yield* seed(testDb, 5, queued)
				yield* runTick(alerts)
			}).pipe(
				Effect.provide(
					makeLayer(
						testDb,
						makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
						{},
						timedEmail(sends, (html) => (isIncidentOne(html) ? 2_000 : SEND_MS)),
					),
				),
			)
			const all = yield* Ref.get(sends)
			assert.strictEqual(all.length, 6)
			const incidentOne = Arr.filter(all, (send) => isIncidentOne(send.html))
			assert.lengthOf(incidentOne, 2)
			const [opened, resolved] = incidentOne
			assert.notMatch(opened?.subject ?? "", /resolved/i)
			assert.match(resolved?.subject ?? "", /resolved/i)
			assert.isAtMost(opened?.endedAt ?? Infinity, resolved?.startedAt ?? 0)
			// The other incidents did not wait behind incident 1.
			const others = Arr.filter(all, (send) => !isIncidentOne(send.html))
			assert.isTrue(Arr.every(others, (send) => send.endedAt < (opened?.endedAt ?? 0)))
		})
	})

	it.effect("stops starting rows at the drain deadline and leaves the rest queued", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* TestClock.setTime(fixedTime)
			yield* Effect.gen(function* () {
				const alerts = yield* seed(testDb, 50, triggers(50))
				yield* runTick(alerts)
			}).pipe(
				Effect.provide(
					makeLayer(
						testDb,
						makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
						{},
						// Five at a time, 3s each: about 35 start inside the 20s budget.
						timedEmail(sends, () => 3_000),
					),
				),
			)
			const sent = (yield* Ref.get(sends)).length
			assert.isAbove(sent, 25)
			assert.isBelow(sent, 50)
			assert.strictEqual(yield* countRows(testDb, "status = 'success'"), sent)
			assert.strictEqual(
				yield* countRows(testDb, "status = 'queued' and attempt_number = 1 and claimed_by is null"),
				50 - sent,
			)
		})
	})

	it.effect("a failing row does not hold up the others and is queued for its retry", () => {
		const testDb = createTestDb(trackedDbs)
		const fails = Str.includes("group-3")
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* TestClock.setTime(fixedTime)
			yield* Effect.gen(function* () {
				const alerts = yield* seed(testDb, 9, triggers(9))
				yield* runTick(alerts)
			}).pipe(
				Effect.provide(
					makeLayer(
						testDb,
						makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
						{},
						timedEmail(sends, () => SEND_MS, fails),
					),
				),
			)
			assert.strictEqual((yield* Ref.get(sends)).length, 8)
			assert.strictEqual(yield* countRows(testDb, "status = 'success'"), 8)
			assert.strictEqual(
				yield* countRows(testDb, "status = 'failed' and delivery_key = 'trigger-3'"),
				1,
			)
			assert.strictEqual(
				yield* countRows(
					testDb,
					"status = 'queued' and delivery_key = 'trigger-3' and attempt_number = 2",
				),
				1,
			)
		})
	})
})
