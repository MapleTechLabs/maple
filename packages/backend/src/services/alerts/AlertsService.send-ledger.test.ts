// SAFETY-FILE: JSON in this test is emitted by the fixture before its fields are asserted.
// The send ledger in the delivery worker: written after a send, read by a reclaim before sending.
import { EmailAlertDestinationConfig } from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Order } from "effect"
import { TestClock } from "effect/testing"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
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
import { refuseLedgerWrites } from "./delivery/delivery-test-support"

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
const recordInLedger = (testDb: TestDb, orgId: string, destinationId: string, deliveryKey: string) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`insert into alert_delivery_sends (org_id, destination_id, delivery_key, attempted_at, sent_at, provider_message)
			 values ($1, $2, $3, to_timestamp($4::float8 / 1000), to_timestamp($5::float8 / 1000), 'Emailed 3 members')`,
			[orgId, destinationId, deliveryKey, NOW - 60_000, NOW - 45_000],
		),
	)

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
			// Six more open incidents of the rule, each with a queued page: one digest of seven.
			yield* Effect.forEach(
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
})
