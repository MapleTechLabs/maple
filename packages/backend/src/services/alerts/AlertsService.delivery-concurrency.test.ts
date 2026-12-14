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
	makeStatementRecorder,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import {
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	emptyWarehouseRows,
	insertDeliveryEventRow,
	makeLayer,
	makeWarehouseStub,
	stubEmailService,
} from "./alerts-service-test-support"
import { alertAccentColor } from "./alert-formatting"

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
	readonly eventType: "trigger" | "resolve" | "renotify"
	readonly scheduledAt: number
}

/** One single-member email destination, open incidents, and their queued rows. */
const seed = (
	testDb: TestDb,
	incidents: number,
	queued: ReadonlyArray<QueuedRow>,
	destinationKind: "email" | "webhook" = "email",
) =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const orgId = asOrgId("org_delivery_concurrency")
		const userId = asUserId("user_delivery_concurrency")
		const destination = yield* Effect.orDie(
			destinationKind === "webhook"
				? createWebhookDestination(alerts, orgId, userId)
				: alerts.createDestination(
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

/** Reminders never fold into a digest, so a burst of them goes out one email per row. */
const renotifies = (count: number): ReadonlyArray<QueuedRow> =>
	Arr.map(triggers(count), (row) => ({ ...row, eventType: "renotify" }))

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
				const alerts = yield* seed(testDb, 50, renotifies(50))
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
			...triggers(1),
			...Arr.drop(renotifies(5), 1),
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
				const alerts = yield* seed(testDb, 50, renotifies(50))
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
				const alerts = yield* seed(testDb, 9, renotifies(9))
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
				yield* countRows(testDb, "status = 'failed' and delivery_key = 'renotify-3'"),
				1,
			)
			assert.strictEqual(
				yield* countRows(
					testDb,
					"status = 'queued' and delivery_key = 'renotify-3' and attempt_number = 2",
				),
				1,
			)
		})
	})
})

describe("AlertsService email digests", () => {
	const resolves = (from: number, count: number): ReadonlyArray<QueuedRow> =>
		Arr.map(Arr.range(from, from + count - 1), (incident) => ({
			incident,
			eventType: "resolve",
			scheduledAt: fixedTime - 1_000 + incident,
		}))

	const runWith = (
		testDb: TestDb,
		incidents: number,
		queued: ReadonlyArray<QueuedRow>,
		email: (typeof EmailService)["Service"],
		overrides: { readonly fetch?: typeof fetch } = {},
		destinationKind: "email" | "webhook" = "email",
	) =>
		Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			yield* Effect.gen(function* () {
				const alerts = yield* seed(testDb, incidents, queued, destinationKind)
				yield* runTick(alerts)
			}).pipe(
				Effect.provide(
					makeLayer(
						testDb,
						makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
						overrides,
						email,
					),
				),
			)
		})

	it.effect(
		"folds a burst of one rule's opens and resolves to one email destination into one email",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const sends = yield* Ref.make<ReadonlyArray<Send>>([])
				yield* runWith(testDb, 50, [...triggers(30), ...resolves(31, 20)], timedEmail(sends))
				const all = yield* Ref.get(sends)
				assert.lengthOf(all, 1)
				const [digest] = all
				assert.include(digest?.subject ?? "", "30 triggered, 20 resolved")
				// Every incident is listed by its group, with its state.
				assert.isTrue(
					Arr.every(Arr.range(1, 50), (index) =>
						Str.includes(`group-${index}<`)(digest?.html ?? ""),
					),
				)
				assert.include(digest?.html ?? "", "Resolved")
				// Each row still ends delivered on its own, and says it went in the digest.
				assert.strictEqual(
					yield* countRows(
						testDb,
						"status = 'success' and provider_message like '%in a digest of 50'",
					),
					50,
				)
			})
		},
	)

	it.effect("links a deleted rule's digest to the alerts list, as its single all-clears do", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* TestClock.setTime(fixedTime)
			yield* Effect.gen(function* () {
				const alerts = yield* seed(testDb, 6, resolves(1, 6))
				// Rule deletion drops the rule and its incidents but leaves the queued all-clears.
				yield* Effect.promise(() => executeSql(testDb, "delete from alert_incidents"))
				yield* Effect.promise(() => executeSql(testDb, "delete from alert_rules"))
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
			assert.lengthOf(all, 1)
			const html = all[0]?.html ?? ""
			assert.include(html, 'href="http://127.0.0.1:3471/alerts"')
			assert.notInclude(html, "http://127.0.0.1:3471/alerts/")
		})
	})

	it.effect("shows each trigger at the severity it was raised at, as a single email does", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* TestClock.setTime(fixedTime)
			yield* Effect.gen(function* () {
				const alerts = yield* seed(testDb, 6, triggers(6))
				// Raised critical; the incidents have since de-escalated to warning.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update alert_delivery_events
						 set payload_json = jsonb_set(payload_json, '{rule}', '{"severity":"critical"}')`,
					),
				)
				yield* Effect.promise(() =>
					executeSql(testDb, "update alert_incidents set severity = 'warning'"),
				)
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
			assert.lengthOf(all, 1)
			const html = all[0]?.html ?? ""
			assert.include(html, alertAccentColor("trigger", "critical"))
			assert.notInclude(html, alertAccentColor("trigger", "warning"))
		})
	})

	it.effect("sends each row on its own at the threshold and below", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* runWith(testDb, 5, triggers(5), timedEmail(sends))
			assert.lengthOf(yield* Ref.get(sends), 5)
			assert.strictEqual(
				yield* countRows(testDb, "status = 'success' and provider_message not like '%digest%'"),
				5,
			)
		})
	})

	it.effect("leaves a burst to a webhook one delivery per incident", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const posts: Array<string> = []
			const countingFetch: typeof fetch = async () => {
				posts.push("post")
				return new Response("ok", { status: 200 })
			}
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* runWith(testDb, 12, triggers(12), timedEmail(sends), { fetch: countingFetch }, "webhook")
			assert.lengthOf(posts, 12)
			assert.strictEqual(yield* countRows(testDb, "status = 'success'"), 12)
		})
	})

	it.effect("queues every row of a digest that reached nobody for its own retry", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* runWith(
				testDb,
				8,
				triggers(8),
				timedEmail(
					sends,
					() => SEND_MS,
					() => true,
				),
			)
			assert.lengthOf(yield* Ref.get(sends), 0)
			assert.strictEqual(yield* countRows(testDb, "status = 'failed' and attempt_number = 1"), 8)
			assert.strictEqual(yield* countRows(testDb, "status = 'queued' and attempt_number = 2"), 8)
		})
	})

	it.effect("keeps an incident with a reminder in the batch out of the digest, in queue order", () => {
		const testDb = createTestDb(trackedDbs)
		// Incident 1 has a reminder queued before its resolve: both go alone, in order.
		const queued: ReadonlyArray<QueuedRow> = [
			...triggers(8),
			{ incident: 1, eventType: "renotify", scheduledAt: fixedTime - 600 },
			{ incident: 1, eventType: "resolve", scheduledAt: fixedTime - 500 },
		]
		return Effect.gen(function* () {
			const sends = yield* Ref.make<ReadonlyArray<Send>>([])
			yield* runWith(testDb, 8, queued, timedEmail(sends))
			const all = yield* Ref.get(sends)
			// One digest for incidents 2-8, then incident 1's three rows on their own.
			assert.lengthOf(all, 4)
			const incidentOne = Arr.filter(all, (send) => Str.includes("group-1<")(send.html))
			assert.lengthOf(incidentOne, 3)
			assert.match(incidentOne[2]?.subject ?? "", /resolved/i)
			// The digest is its own lane, so it goes out while incident 1's rows do.
			const digest = Arr.findFirst(all, (send) => Str.includes("group-2<")(send.html))
			assert.isTrue(digest._tag === "Some" && digest.value.startedAt < (incidentOne[0]?.endedAt ?? 0))
			assert.strictEqual(yield* countRows(testDb, "status = 'success'"), 10)
		})
	})

	/** An email provider that runs `during` inside each send, as a concurrent writer would. */
	const emailDuring = (during: Effect.Effect<void>): (typeof EmailService)["Service"] => ({
		...stubEmailService(),
		send: () => during,
	})

	/** One tick over `queued`, recording the statements it ran. */
	const recordedTick = (
		testDb: TestDb,
		incidents: number,
		queued: ReadonlyArray<QueuedRow>,
		email: (typeof EmailService)["Service"],
	) =>
		Effect.gen(function* () {
			const recorder = makeStatementRecorder()
			yield* TestClock.setTime(fixedTime)
			yield* Effect.gen(function* () {
				const alerts = yield* seed(testDb, incidents, queued)
				yield* runTick(alerts).pipe(Effect.withTracer(recorder.tracer))
			}).pipe(
				Effect.provide(
					makeLayer(
						testDb,
						makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
						{},
						email,
					),
				),
			)
			return (pattern: RegExp) => Arr.filter(recorder.statements(), (sql) => pattern.test(sql)).length
		})

	const incidentRow = (testDb: TestDb, index: number) =>
		Effect.promise(() =>
			queryFirstRow<{ notified: boolean; eventType: string | null }>(
				testDb,
				`select last_notified_at is not null as notified, last_delivered_event_type as "eventType"
				 from alert_incidents where id = $1`,
				[incidentId(index)],
			),
		)

	it.effect("records a digest's outcome on every row and incident in one write each, not per row", () => {
		const testDb = createTestDb(trackedDbs)
		// Incident 1 opens and resolves inside the digest, so it ends on its resolve.
		const queued: ReadonlyArray<QueuedRow> = [
			...triggers(30),
			{ incident: 1, eventType: "resolve", scheduledAt: fixedTime - 500 },
		]
		return Effect.gen(function* () {
			const count = yield* recordedTick(testDb, 30, queued, stubEmailService())
			assert.strictEqual(
				yield* countRows(
					testDb,
					"status = 'success' and claimed_by is null and provider_message like '%in a digest of 31'",
				),
				31,
			)
			// Every row carries the digest's one claim time.
			const attempts = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					"select count(distinct attempted_at)::int as count from alert_delivery_events",
					[],
				),
			)
			assert.strictEqual(attempts?.count, 1)
			assert.deepStrictEqual(yield* incidentRow(testDb, 1), { notified: true, eventType: "resolve" })
			const others = yield* Effect.forEach(Arr.range(2, 30), (index) => incidentRow(testDb, index))
			assert.isTrue(Arr.every(others, (row) => row?.notified === true && row.eventType === "trigger"))
			// One claim, one success write, and one incident write per event type.
			assert.strictEqual(count(/^UPDATE "alert_delivery_events" SET "status" = \$1, "claimed_at"/), 1)
			assert.strictEqual(count(/^UPDATE "alert_delivery_events" SET "attempted_at"/), 1)
			assert.strictEqual(count(/^UPDATE "alert_incidents"/), 2)
		})
	})

	it.effect("queues the all-clear for digest pages whose incident resolved during the send", () => {
		const testDb = createTestDb(trackedDbs)
		const resolveFirstThree = Effect.promise(() =>
			executeSql(
				testDb,
				"update alert_incidents set status = 'resolved', resolved_at = now() where id = any($1::text[])",
				[[incidentId(1), incidentId(2), incidentId(3)]],
			),
		)
		return Effect.gen(function* () {
			const count = yield* recordedTick(testDb, 10, triggers(10), emailDuring(resolveFirstThree))
			assert.strictEqual(yield* countRows(testDb, "status = 'success' and event_type = 'trigger'"), 10)
			const allClears = yield* Effect.promise(() =>
				queryFirstRow<{ ids: ReadonlyArray<string> }>(
					testDb,
					`select coalesce(array_agg(incident_id order by incident_id), '{}') as ids
					 from alert_delivery_events where event_type = 'resolve' and status = 'queued'`,
					[],
				),
			)
			assert.deepStrictEqual(allClears?.ids, [incidentId(1), incidentId(2), incidentId(3)])
			// One read for the digest's late pages, each resolved incident's own lock, and one for the
			// incident write: not one per row. None of the digest-wide locks wait.
			assert.strictEqual(count(/^SELECT.*FROM "alert_incidents".*FOR UPDATE/s), 5)
			assert.strictEqual(count(/^SELECT.*FROM "alert_incidents".*FOR UPDATE SKIP LOCKED/s), 2)
		})
	})

	it.effect("leaves a digest row another worker reclaimed during the send to that worker", () => {
		const testDb = createTestDb(trackedDbs)
		const reclaimSecond = Effect.promise(() =>
			executeSql(testDb, "update alert_delivery_events set claimed_by = 'other-worker' where id = $1", [
				deliveryId(2),
			]),
		)
		return Effect.gen(function* () {
			yield* recordedTick(testDb, 8, triggers(8), emailDuring(reclaimSecond))
			assert.strictEqual(
				yield* countRows(
					testDb,
					`id = '${deliveryId(2)}' and status = 'processing' and claimed_by = 'other-worker'`,
				),
				1,
			)
			assert.strictEqual(yield* countRows(testDb, "status = 'success'"), 7)
			assert.deepStrictEqual(yield* incidentRow(testDb, 2), { notified: false, eventType: null })
			assert.deepStrictEqual(yield* incidentRow(testDb, 3), { notified: true, eventType: "trigger" })
		})
	})
})
