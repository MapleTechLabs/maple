// SAFETY-FILE: JSON in this test is emitted by the fixture before its fields are asserted.
// The send ledger in the delivery worker: written after a send, read by a reclaim before sending.
import { EmailAlertDestinationConfig } from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import type { QueryOptions, Results } from "@electric-sql/pglite"
import { Array as Arr, Effect, Fiber, Layer, Order, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDatabaseFromInstance } from "@maple/backend-testing/DatabasePgliteLive"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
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
import { refuseLedgerWrites } from "@maple/backend-notifications/delivery/delivery-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const NOW = 1_710_000_500_000
const INCIDENT_ID = "00000000-0000-4000-8000-000000000a01"
const DELIVERY_ID = "00000000-0000-4000-8000-000000000a02"
const DELIVERY_KEY = "ledger-page"
const MEMBERS = ["lead@acme.test", "oncall@acme.test", "ops@acme.test"]

const warehouse = () => makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows })

/** An open incident with one queued page to a three-member email destination. */
const seedPage = (testDb: TestDb) =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const orgId = asOrgId("org_ledger")
		const userId = asUserId("user_ledger")
		const destination = yield* Effect.orDie(
			alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new EmailAlertDestinationConfig({
					type: "email",
					name: "On-call inbox",
					enabled: true,
					memberUserIds: [asUserId("user_ops"), asUserId("user_oncall"), asUserId("user_lead")],
				}),
			),
		)
		const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
		yield* Effect.promise(async () => {
			await executeSql(testDb, "update alert_rules set query_spec_json = '{}'::jsonb where id = $1", [
				rule.id,
			])
			await executeSql(
				testDb,
				`insert into alert_incidents (
				   id, org_id, rule_id, incident_key, rule_name, group_key, signal_type,
				   severity, status, comparator, threshold, first_triggered_at,
				   last_triggered_at, dedupe_key, created_at, updated_at
				 ) values (
				   $1, $2, $3, $1, 'Rule', 'checkout', 'error_rate', 'critical', 'open',
				   'gt', 5, now(), now(), $4, now(), now()
				 )`,
				[INCIDENT_ID, orgId, rule.id, DELIVERY_KEY],
			)
			await insertDeliveryEventRow(testDb, {
				id: DELIVERY_ID,
				orgId,
				incidentId: INCIDENT_ID,
				ruleId: rule.id,
				destinationId: destination.id,
				deliveryKey: DELIVERY_KEY,
				eventType: "trigger",
				attemptNumber: 1,
				status: "queued",
				scheduledAt: NOW - 10,
				payloadJson: JSON.stringify({
					eventType: "trigger",
					incidentId: INCIDENT_ID,
					incidentStatus: "open",
					dedupeKey: DELIVERY_KEY,
					observed: { value: 9, sampleCount: 10 },
				}),
			})
		})
		return { alerts, orgId, destinationId: destination.id }
	})

/** The row as a worker that died or stalled after claiming it leaves it: its lease has run out. */
const leaveClaimExpired = (testDb: TestDb, ids: ReadonlyArray<string>) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`update alert_delivery_events
			 set status = 'processing', claimed_by = 'stalled-worker',
			     claimed_at = to_timestamp($1::float8 / 1000), claim_expires_at = to_timestamp($2::float8 / 1000)
			 where id = any($3::text[])`,
			[NOW - 60_000, NOW - 30_000, ids],
		),
	)

/** Sent under the stalled claim of `leaveClaimExpired`, which landed 15s later. */
const recordInLedger = (
	testDb: TestDb,
	orgId: string,
	destinationId: string,
	deliveryKey: string,
	resolveIfLate = true,
) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`insert into alert_delivery_sends (org_id, destination_id, delivery_key, attempted_at, sent_at, provider_message, resolve_if_late)
			 values ($1, $2, $3, to_timestamp($4::float8 / 1000), to_timestamp($5::float8 / 1000), 'Emailed 3 members', $6)`,
			[orgId, destinationId, deliveryKey, NOW - 60_000, NOW - 45_000, resolveIfLate],
		),
	)

/** Six more open incidents of the seeded page's rule, each with a queued page: a digest of seven. */
const seedDigestPages = (testDb: TestDb) =>
	Effect.forEach(
		Arr.range(1, 6),
		(index) =>
			Effect.promise(() =>
				executeSql(
					testDb,
					`with page as (select * from alert_delivery_events where id = $1)
					 , incident as (
					   insert into alert_incidents (
					     id, org_id, rule_id, incident_key, rule_name, group_key, signal_type,
					     severity, status, comparator, threshold, first_triggered_at,
					     last_triggered_at, dedupe_key, created_at, updated_at
					   ) select $2, org_id, rule_id, $2, 'Rule', $3, 'error_rate', 'critical', 'open',
					     'gt', 5, now(), now(), $2, now(), now() from page
					   returning id
					 )
					 insert into alert_delivery_events (
					   id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
					   attempt_number, status, scheduled_at, payload_json, created_at, updated_at
					 ) select $4, org_id, $2, rule_id, destination_id, $3, 'trigger', 1, 'queued',
					   scheduled_at, payload_json, created_at, updated_at from page`,
					[
						DELIVERY_ID,
						`00000000-0000-4000-8000-000000000b0${index}`,
						`digest-${index}`,
						`00000000-0000-4000-8000-000000000c0${index}`,
					],
				),
			),
		{ discard: true },
	)

/**
 * PGlite where the first statement `holds` matches waits until `release`, and statements `refuses`
 * matches fail while `gate.refusing` is set. Statements `locks` matches wait while `gate.locked`
 * is set, as on a row lock, until `unlock`. Each `execute` gets its own client, as a pool would,
 * so a held statement blocks only itself.
 */
const holdingDatabase = (
	testDb: TestDb,
	holds: (sql: string, params: ReadonlyArray<unknown>) => boolean,
	refuses: (sql: string) => boolean = () => false,
	locks: (sql: string, params: ReadonlyArray<unknown>) => boolean = () => false,
) => {
	const waiting: Array<() => void> = []
	const gate = {
		armed: true,
		held: false,
		refusing: false,
		release: () => {},
		locked: false,
		blocked: 0,
		unlock: () => {
			gate.locked = false
			Arr.forEach(waiting.splice(0), (wake) => wake())
		},
	}
	const query = <T>(
		sql: string,
		params: Array<unknown> = [],
		options?: QueryOptions,
	): Promise<Results<T>> => {
		const run = () => testDb.pglite.query<T>(sql, params, options)
		if (gate.refusing && refuses(sql)) return Promise.reject(new Error("connection reset"))
		if (gate.locked && locks(sql, params))
			return new Promise<Results<T>>((resolve) => {
				waiting.push(() => resolve(run()))
				gate.blocked += 1
			})
		if (!gate.armed || !holds(sql, params)) return run()
		gate.armed = false
		return new Promise<Results<T>>((resolve) => {
			gate.release = () => resolve(run())
			gate.held = true
		})
	}
	// Only `query` is exposed: @effect/sql-pglite's connection calls nothing else.
	const proxy = new Proxy(testDb.pglite, {
		get: (_, property) => (property === "query" ? query : undefined),
	})
	const layer = Layer.effect(
		Database,
		Effect.gen(function* () {
			yield* Effect.promise(() => testDb.pglite.waitReady)
			return Database.of({
				execute: (fn) =>
					Effect.scoped(
						Effect.flatMap(Effect.orDie(makeDatabaseFromInstance(proxy)), (live) =>
							live.execute(fn),
						),
					),
			})
		}),
	)
	return { gate, testDb: { ...testDb, layer } }
}

/** The write that records the seeded page as sent, whatever order its columns are set in. */
const isSuccessWrite = (sql: string, params: ReadonlyArray<unknown>) =>
	Str.startsWith('UPDATE "alert_delivery_events"')(sql) &&
	Arr.contains(params, DELIVERY_ID) &&
	Arr.contains(params, "success")

/** Waits, on the real event loop, until `ready` holds, and fails the test if it never does. */
const until = (ready: () => boolean, failure: string) =>
	Effect.suspend(() =>
		ready() ? Effect.succeed(true) : Effect.as(TestClock.withLive(Effect.sleep("2 millis")), false),
	).pipe(
		Effect.repeat({ until: (ok) => ok, times: 2_500 }),
		Effect.tap((ok) => Effect.sync(() => assert.isTrue(ok, failure))),
	)

const settle = TestClock.withLive(Effect.sleep("10 millis"))

const deliveryRows = (testDb: TestDb) =>
	Effect.promise(() =>
		testDb.pglite.query<{ delivery_key: string; status: string; provider_message: string | null }>(
			"select delivery_key, status, provider_message from alert_delivery_events order by delivery_key, attempt_number",
		),
	).pipe(Effect.map((result) => result.rows))

const ledgerKeys = (testDb: TestDb) =>
	Effect.promise(() =>
		testDb.pglite.query<{ delivery_key: string }>(
			"select delivery_key from alert_delivery_sends order by delivery_key",
		),
	).pipe(Effect.map((result) => Arr.map(result.rows, (row) => row.delivery_key)))

const sentTo = (sent: ReadonlyArray<{ readonly to: string }>) =>
	Arr.sort(
		Arr.map(sent, (email) => email.to),
		Order.String,
	)

describe("AlertsService send ledger", () => {
	it.effect("a delivered email is written to the ledger", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts } = yield* seedPage(testDb)
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(sentTo(sent), MEMBERS)
			assert.deepStrictEqual(yield* ledgerKeys(testDb), [DELIVERY_KEY])
			assert.deepStrictEqual(yield* deliveryRows(testDb), [
				{ delivery_key: DELIVERY_KEY, status: "success", provider_message: "Emailed 3 members" },
			])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, stubEmailService(sent))))
	})

	it.effect("a reclaimed delivery found in the ledger is recorded as sent, not emailed again", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts, orgId, destinationId } = yield* seedPage(testDb)
			// The first worker emailed everyone and wrote the ledger; its success write never landed.
			yield* leaveClaimExpired(testDb, [DELIVERY_ID])
			yield* recordInLedger(testDb, orgId, destinationId, DELIVERY_KEY)
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(sent, [])
			assert.deepStrictEqual(yield* deliveryRows(testDb), [
				{ delivery_key: DELIVERY_KEY, status: "success", provider_message: "Emailed 3 members" },
			])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, stubEmailService(sent))))
	})

	it.effect("residual: a reclaimed delivery missing from the ledger is emailed again", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts } = yield* seedPage(testDb)
			// The first worker may have died after the send and before its ledger write: at least once.
			yield* leaveClaimExpired(testDb, [DELIVERY_ID])
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(sentTo(sent), MEMBERS)
			assert.deepStrictEqual(yield* ledgerKeys(testDb), [DELIVERY_KEY])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, stubEmailService(sent))))
	})

	it.effect("a ledger write that fails does not fail the delivery or send it again", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts } = yield* seedPage(testDb)
			yield* Effect.promise(() => refuseLedgerWrites(testDb))
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(sentTo(sent), MEMBERS)
			assert.deepStrictEqual(yield* ledgerKeys(testDb), [])
			assert.deepStrictEqual(yield* deliveryRows(testDb), [
				{ delivery_key: DELIVERY_KEY, status: "success", provider_message: "Emailed 3 members" },
			])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, stubEmailService(sent))))
	})

	it.effect("a reclaimed digest records its already sent rows and emails the rest once", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts, orgId, destinationId } = yield* seedPage(testDb)
			yield* seedDigestPages(testDb)
			// The seeded page went out earlier and its success write stalled; the six never did.
			yield* leaveClaimExpired(testDb, [DELIVERY_ID])
			yield* recordInLedger(testDb, orgId, destinationId, DELIVERY_KEY)
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(sentTo(sent), MEMBERS)
			const rows = yield* deliveryRows(testDb)
			assert.deepStrictEqual(
				Arr.map(rows, (row) => [row.delivery_key, row.status, row.provider_message]),
				[
					...Arr.map(Arr.range(1, 6), (index) => [
						`digest-${index}`,
						"success",
						"Emailed 3 members in a digest of 6",
					]),
					[DELIVERY_KEY, "success", "Emailed 3 members"],
				],
			)
			assert.deepStrictEqual(yield* ledgerKeys(testDb), [
				...Arr.map(Arr.range(1, 6), (index) => `digest-${index}`),
				DELIVERY_KEY,
			])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, stubEmailService(sent))))
	})

	it.effect("a recovered all-clear keeps its first attempt time, so a later page still gets one", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		const RESOLVE_ID = "00000000-0000-4000-8000-000000000a03"
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts, orgId, destinationId } = yield* seedPage(testDb)
			// The all-clear went out at NOW - 60s and its success write stalled. The page then
			// landed late at NOW - 5s, after the incident resolved: that all-clear did not cover it.
			yield* Effect.promise(async () => {
				await executeSql(
					testDb,
					`update alert_incidents set status = 'resolved', resolved_at = to_timestamp($2::float8 / 1000)
					 where id = $1`,
					[INCIDENT_ID, NOW - 50_000],
				)
				await executeSql(
					testDb,
					`insert into alert_delivery_events (
					   id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
					   attempt_number, status, scheduled_at, payload_json, created_at, updated_at
					 ) select $2, org_id, incident_id, rule_id, destination_id, 'ledger-resolve', 'resolve', 1,
					   'queued', to_timestamp($3::float8 / 1000),
					   jsonb_set(payload_json, '{eventType}', '"resolve"'),
					   to_timestamp($3::float8 / 1000), to_timestamp($3::float8 / 1000)
					 from alert_delivery_events where id = $1`,
					[DELIVERY_ID, RESOLVE_ID, NOW - 70_000],
				)
				await executeSql(
					testDb,
					`update alert_delivery_events
					 set status = 'success', attempted_at = to_timestamp($2::float8 / 1000),
					     updated_at = to_timestamp($3::float8 / 1000), provider_message = 'Emailed 3 members'
					 where id = $1`,
					[DELIVERY_ID, NOW - 8_000, NOW - 5_000],
				)
			})
			yield* leaveClaimExpired(testDb, [RESOLVE_ID])
			yield* recordInLedger(testDb, orgId, destinationId, "ledger-resolve")
			// Reclaims the all-clear and records it from the ledger, sending nothing.
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(sent, [])
			const recovered = yield* Effect.promise(() =>
				testDb.pglite.query<{ status: string; attempted_ms: number }>(
					"select status, (extract(epoch from attempted_at) * 1000)::float8 as attempted_ms from alert_delivery_events where id = $1",
					[RESOLVE_ID],
				),
			)
			assert.deepStrictEqual(recovered.rows, [{ status: "success", attempted_ms: NOW - 60_000 }])
			// Once the page settles, the repair sees no all-clear after it and queues one.
			yield* TestClock.setTime(NOW + 60_000)
			yield* alerts.runSchedulerTick()
			const resolves = yield* Effect.promise(() =>
				testDb.pglite.query<{ n: number }>(
					"select count(*)::int as n from alert_delivery_events where incident_id = $1 and event_type = 'resolve'",
					[INCIDENT_ID],
				),
			)
			assert.deepStrictEqual(resolves.rows, [{ n: 2 }])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, stubEmailService(sent))))
	})

	it.effect("a slow recovery in a reclaimed digest does not run out the unsent rows' lease", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		// The recovered row's success write stalls past the 30s lease.
		const held = holdingDatabase(testDb, isSuccessWrite)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts, orgId, destinationId } = yield* seedPage(testDb)
			yield* seedDigestPages(testDb)
			yield* leaveClaimExpired(testDb, [DELIVERY_ID])
			yield* recordInLedger(testDb, orgId, destinationId, DELIVERY_KEY)
			const tick = yield* Effect.forkChild(alerts.runSchedulerTick())
			yield* until(() => held.gate.held, "no statement reached the test's gate")
			yield* Effect.forEach(
				Arr.range(1, 4),
				() => Effect.andThen(TestClock.adjust("10 seconds"), settle),
				{ discard: true },
			)
			held.gate.release()
			yield* Fiber.join(tick)
			assert.deepStrictEqual(sentTo(sent), MEMBERS)
			const rows = yield* deliveryRows(testDb)
			assert.deepStrictEqual(
				Arr.map(rows, (row) => row.status),
				Arr.replicate("success", 7),
			)
		}).pipe(Effect.provide(makeLayer(held.testDb, warehouse(), {}, stubEmailService(sent))))
	})

	it.effect("a row lock on a recovered digest row does not block the unsent rows' renewal", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		// The ledger read is slow, and the recovered row is locked, as by the stalled worker's
		// open write: every update that touches it waits for the lock.
		const held = holdingDatabase(
			testDb,
			(sql) => Str.startsWith("SELECT")(sql) && Str.includes('FROM "alert_delivery_sends"')(sql),
			undefined,
			(sql, params) =>
				Str.startsWith('UPDATE "alert_delivery_events"')(sql) && Arr.contains(params, DELIVERY_ID),
		)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts, orgId, destinationId } = yield* seedPage(testDb)
			yield* seedDigestPages(testDb)
			yield* leaveClaimExpired(testDb, [DELIVERY_ID])
			yield* recordInLedger(testDb, orgId, destinationId, DELIVERY_KEY)
			const tick = yield* Effect.forkChild(alerts.runSchedulerTick())
			yield* until(() => held.gate.held, "no statement reached the test's gate")
			held.gate.locked = true
			yield* Effect.andThen(TestClock.adjust("10 seconds"), settle)
			held.gate.release()
			// The recovery's success write waits on the lock past the claim's 30s lease.
			yield* until(() => held.gate.blocked > 0, "no write waited on the row lock")
			yield* Effect.forEach(
				Arr.range(1, 4),
				() => Effect.andThen(TestClock.adjust("10 seconds"), settle),
				{ discard: true },
			)
			held.gate.unlock()
			yield* Fiber.join(tick)
			assert.deepStrictEqual(sentTo(sent), MEMBERS)
			const rows = yield* deliveryRows(testDb)
			assert.deepStrictEqual(
				Arr.map(rows, (row) => row.status),
				Arr.replicate("success", 7),
			)
		}).pipe(Effect.provide(makeLayer(held.testDb, warehouse(), {}, stubEmailService(sent))))
	})

	it.effect("a digest row another worker reclaimed is not sent on the other rows' renewal", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		const RECLAIMED_ID = "00000000-0000-4000-8000-000000000c01"
		const held = holdingDatabase(
			testDb,
			isSuccessWrite,
			Str.startsWith('UPDATE "alert_delivery_events" SET "claim_expires_at"'),
		)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts, orgId, destinationId } = yield* seedPage(testDb)
			yield* seedDigestPages(testDb)
			yield* leaveClaimExpired(testDb, [DELIVERY_ID])
			yield* recordInLedger(testDb, orgId, destinationId, DELIVERY_KEY)
			// Renewal fails while the recovery stalls, so every claim of the digest runs out.
			held.gate.refusing = true
			const tick = yield* Effect.forkChild(alerts.runSchedulerTick())
			yield* until(() => held.gate.held, "no statement reached the test's gate")
			yield* Effect.forEach(
				Arr.range(1, 4),
				() => Effect.andThen(TestClock.adjust("10 seconds"), settle),
				{ discard: true },
			)
			// Another worker's drain reclaims one row; this worker then renews the other five.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`update alert_delivery_events
					 set claimed_by = 'other-worker', claimed_at = to_timestamp($2::float8 / 1000),
					     claim_expires_at = to_timestamp($3::float8 / 1000)
					 where id = $1`,
					[RECLAIMED_ID, NOW + 40_000, NOW + 70_000],
				),
			)
			held.gate.refusing = false
			yield* Effect.andThen(TestClock.adjust("10 seconds"), settle)
			held.gate.release()
			yield* Fiber.join(tick)
			assert.deepStrictEqual(sent, [])
			const reclaimed = yield* Effect.promise(() =>
				testDb.pglite.query<{ status: string; claimed_by: string | null }>(
					"select status, claimed_by from alert_delivery_events where id = $1",
					[RECLAIMED_ID],
				),
			)
			assert.deepStrictEqual(reclaimed.rows, [{ status: "processing", claimed_by: "other-worker" }])
		}).pipe(Effect.provide(makeLayer(held.testDb, warehouse(), {}, stubEmailService(sent))))
	})

	// The ticket landed at NOW - 45s after a claim at NOW - 60s. The
	// displayed close time can disagree with what the sender actually saw.
	for (const { scenario, resolveIfLate, closedAt, expected, skipped } of [
		{
			scenario: "a skipped Linear notification",
			resolveIfLate: true,
			closedAt: NOW,
			skipped: true,
			expected: 0,
		},
		{
			scenario: "a ticket filed resolved before a clamped close time",
			resolveIfLate: false,
			closedAt: NOW,
			expected: 0,
		},
		{
			scenario: "a ticket filed open before a clock rollback",
			resolveIfLate: true,
			closedAt: NOW - 90_000,
			expected: 1,
		},
		{
			scenario: "an unrecorded send after the close",
			resolveIfLate: null,
			closedAt: NOW - 90_000,
			expected: 0,
		},
		{
			scenario: "an unrecorded send during the close",
			resolveIfLate: null,
			closedAt: NOW - 50_000,
			expected: 1,
		},
	]) {
		it.effect(`repairs Linear deliveries according to the send decision for ${scenario}`, () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				const { alerts, orgId, destinationId } = yield* seedPage(testDb)
				yield* Effect.promise(async () => {
					await executeSql(
						testDb,
						"update alert_destinations set type = 'linear', config_json = '{}'::jsonb where id = $1",
						[destinationId],
					)
					await executeSql(
						testDb,
						`update alert_incidents set status = 'resolved', first_triggered_at = to_timestamp($2::float8 / 1000),
						 resolved_at = to_timestamp($3::float8 / 1000) where id = $1`,
						[INCIDENT_ID, resolveIfLate === false ? closedAt : NOW - 120_000, closedAt],
					)
					await executeSql(
						testDb,
						`update alert_delivery_events set status = $4, attempted_at = to_timestamp($2::float8 / 1000),
						 updated_at = to_timestamp($3::float8 / 1000) where id = $1`,
						[DELIVERY_ID, NOW - 60_000, NOW - 45_000, skipped ? "skipped" : "success"],
					)
				})
				if (resolveIfLate !== null)
					yield* recordInLedger(testDb, orgId, destinationId, DELIVERY_KEY, resolveIfLate)
				yield* alerts.runSchedulerTick()
				yield* TestClock.setTime(NOW + 60_000)
				yield* alerts.runSchedulerTick()
				const resolves = yield* Effect.promise(() =>
					testDb.pglite.query<{ n: number }>(
						"select count(distinct delivery_key)::int as n from alert_delivery_events where incident_id = $1 and event_type = 'resolve'",
						[INCIDENT_ID],
					),
				)
				assert.deepStrictEqual(resolves.rows, [{ n: expected }])
			}).pipe(Effect.provide(makeLayer(testDb, warehouse())))
		})
	}

	it.effect("a recovered late ticket, filed resolved, queues no all-clear", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<{ to: string; subject: string; html: string }> = []
		const LINEAR_ID = "00000000-0000-4000-8000-000000000a04"
		const TICKET_ID = "00000000-0000-4000-8000-000000000a05"
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const { alerts, orgId } = yield* seedPage(testDb)
			// The incident resolved before the ticket's claim; the ticket was filed already resolved.
			yield* Effect.promise(async () => {
				await executeSql(
					testDb,
					`update alert_incidents set status = 'resolved', resolved_at = to_timestamp($2::float8 / 1000)
					 where id = $1`,
					[INCIDENT_ID, NOW - 90_000],
				)
				await executeSql(
					testDb,
					`insert into alert_destinations (id, org_id, name, type, config_json, secret_ciphertext, secret_iv, secret_tag, created_at, updated_at, created_by, updated_by)
					 values ($1, $2, 'Tickets', 'linear', '{}'::jsonb, '', '', '', now(), now(), 'u', 'u')`,
					[LINEAR_ID, orgId],
				)
				await executeSql(
					testDb,
					`update alert_delivery_events set id = $2, destination_id = $3, delivery_key = 'ledger-ticket'
					 where id = $1`,
					[DELIVERY_ID, TICKET_ID, LINEAR_ID],
				)
			})
			yield* leaveClaimExpired(testDb, [TICKET_ID])
			yield* recordInLedger(testDb, orgId, LINEAR_ID, "ledger-ticket", false)
			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(sent, [])
			const rows = yield* Effect.promise(() =>
				testDb.pglite.query<{ event_type: string; status: string }>(
					"select event_type, status from alert_delivery_events where incident_id = $1 order by event_type",
					[INCIDENT_ID],
				),
			)
			assert.deepStrictEqual(rows.rows, [{ event_type: "trigger", status: "success" }])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, stubEmailService(sent))))
	})
})
