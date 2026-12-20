import { AlertDestinationId, OrgId } from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Schema } from "effect"
import { makeRecordingTracer, spansNamed } from "@maple/backend-testing/recording-tracer"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { makePersistenceError } from "../alert-persistence"
import { refuseLedgerWrites } from "./delivery-test-support"
import { makeDeliverySendLedger, SEND_LEDGER_RETENTION_MS } from "./send-ledger"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const NOW = 1_710_000_500_000
const orgA = Schema.decodeSync(OrgId)("org_ledger_a")
const orgB = Schema.decodeSync(OrgId)("org_ledger_b")
const destination = Schema.decodeSync(AlertDestinationId)("00000000-0000-4000-8000-000000000901")
const otherDestination = Schema.decodeSync(AlertDestinationId)("00000000-0000-4000-8000-000000000902")
const sent = { providerMessage: "Emailed 3 members", providerReference: null, responseCode: null }
const at = (sentAt: number) => ({ attemptedAt: sentAt - 1_000, sentAt, resolveIfLate: true })

const withLedger = <A, E>(
	testDb: TestDb,
	use: (ledger: ReturnType<typeof makeDeliverySendLedger>) => Effect.Effect<A, E>,
) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* Effect.promise(() => seedDestination(testDb))
		return yield* use(
			makeDeliverySendLedger(makeDbExecute(database, "AlertsService", makePersistenceError)),
		)
	}).pipe(Effect.provide(testDb.layer))

/** Ledger rows reference their destination, so every test starts with two. */
const seedDestination = (testDb: TestDb) =>
	executeSql(
		testDb,
		`insert into alert_destinations (id, org_id, name, type, config_json, secret_ciphertext, secret_iv, secret_tag, created_at, updated_at, created_by, updated_by)
		 values ($1, $3, 'Inbox', 'email', '{}'::jsonb, '', '', '', now(), now(), 'u', 'u'),
		        ($2, $3, 'Other inbox', 'email', '{}'::jsonb, '', '', '', now(), now(), 'u', 'u')`,
		[destination, otherDestination, orgA],
	)

/** A delivery attempt of `deliveryKey` to `destination`, in `status`. */
const seedDelivery = (testDb: TestDb, orgId: OrgId, deliveryKey: string, status: string, attempt = 1) =>
	executeSql(
		testDb,
		`insert into alert_delivery_events (id, org_id, rule_id, destination_id, delivery_key, event_type, attempt_number, status, scheduled_at, payload_json, created_at, updated_at)
		 values (gen_random_uuid()::text, $1, 'rule', $2, $3, 'trigger', $4, $5, now(), '{}'::jsonb, now(), now())`,
		[orgId, destination, deliveryKey, attempt, status],
	)

/** An error notice of `deliveryKey` to `destination` in the outbox, in `status`. */
const seedErrorNotice = (testDb: TestDb, deliveryKey: string, status: string) =>
	executeSql(
		testDb,
		`insert into error_notification_deliveries (id, org_id, destination_id, delivery_key, payload_json, status, scheduled_at, created_at, updated_at)
		 values (gen_random_uuid()::text, $1, $2, $3, '{}'::jsonb, $4, now(), now(), now())`,
		[orgA, destination, deliveryKey, status],
	)

const countRows = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ n: number }>(testDb, "select count(*)::int as n from alert_delivery_sends"),
	).pipe(Effect.map((row) => row?.n ?? -1))

describe("send ledger", () => {
	it.effect("reads back what was recorded, for its own org and destination only", () => {
		const testDb = createTestDb(trackedDbs)
		return withLedger(testDb, (ledger) =>
			Effect.gen(function* () {
				yield* ledger.recordSent(
					{ orgId: orgA, destinationId: destination, deliveryKeys: ["k1", "k2"] },
					{ attemptedAt: NOW - 2_000, sentAt: NOW, resolveIfLate: false },
					sent,
				)
				const own = yield* ledger.sentFor({
					orgId: orgA,
					destinationId: destination,
					deliveryKeys: ["k1", "k3"],
				})
				assert.deepStrictEqual([...own.keys()], ["k1"])
				assert.strictEqual(own.get("k1")?.providerMessage, "Emailed 3 members")
				assert.strictEqual(own.get("k1")?.sentAt, NOW)
				assert.strictEqual(own.get("k1")?.attemptedAt, NOW - 2_000)
				assert.strictEqual(own.get("k1")?.resolveIfLate, false)
				const otherDestinationRows = yield* ledger.sentFor({
					orgId: orgA,
					destinationId: otherDestination,
					deliveryKeys: ["k1"],
				})
				assert.strictEqual(otherDestinationRows.size, 0)
				const otherOrg = yield* ledger.sentFor({
					orgId: orgB,
					destinationId: destination,
					deliveryKeys: ["k1"],
				})
				assert.strictEqual(otherOrg.size, 0)
			}),
		)
	})

	it.effect("keeps the first send when a delivery is recorded twice", () => {
		const testDb = createTestDb(trackedDbs)
		return withLedger(testDb, (ledger) =>
			Effect.gen(function* () {
				const target = { orgId: orgA, destinationId: destination, deliveryKeys: ["k1"] } as const
				yield* ledger.recordSent(target, at(NOW), sent)
				yield* ledger.recordSent(target, at(NOW + 5_000), { ...sent, providerMessage: "second" })
				const rows = yield* ledger.sentFor(target)
				assert.strictEqual(rows.get("k1")?.providerMessage, "Emailed 3 members")
				assert.strictEqual(yield* countRows(testDb), 1)
			}),
		)
	})

	it.effect("never fails when the write is refused: the send already landed", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* Effect.promise(() => refuseLedgerWrites(testDb))
			yield* withLedger(testDb, (ledger) =>
				ledger.recordSent(
					{ orgId: orgA, destinationId: destination, deliveryKeys: ["k1"] },
					at(NOW),
					sent,
				),
			)
			assert.strictEqual(yield* countRows(testDb), 0)
		})
	})

	it.effect("marks the write's span as not written when it is refused", () => {
		const testDb = createTestDb(trackedDbs)
		const { spans, tracer } = makeRecordingTracer()
		return Effect.gen(function* () {
			const target = { orgId: orgA, destinationId: destination, deliveryKeys: ["k1"] } as const
			yield* withLedger(testDb, (ledger) =>
				Effect.gen(function* () {
					yield* ledger.recordSent(target, at(NOW), sent)
					yield* Effect.promise(() => refuseLedgerWrites(testDb))
					yield* ledger.recordSent({ ...target, deliveryKeys: ["k2"] }, at(NOW), sent)
				}),
			)
			const written = Array.from(spansNamed(spans, "AlertsService.recordSent"), (span) =>
				span.attributes.get("maple.delivery.ledger_written"),
			)
			assert.deepStrictEqual(written, [undefined, false])
		}).pipe(Effect.withTracer(tracer))
	})

	it.effect("keeps an expired row while its delivery can still be reclaimed", () => {
		const testDb = createTestDb(trackedDbs)
		return withLedger(testDb, (ledger) =>
			Effect.gen(function* () {
				const old = NOW - SEND_LEDGER_RETENTION_MS - Duration.toMillis(Duration.days(1))
				yield* Effect.promise(async () => {
					await seedDelivery(testDb, orgA, "processing", "processing")
					await seedDelivery(testDb, orgA, "retrying", "failed")
					await seedDelivery(testDb, orgA, "retrying", "queued", 2)
					await seedDelivery(testDb, orgA, "settled", "success")
					// Another org's pending delivery under the same key does not hold this org's row.
					await seedDelivery(testDb, orgB, "other-org", "queued")
				})
				yield* ledger.recordSent(
					{
						orgId: orgA,
						destinationId: destination,
						deliveryKeys: ["processing", "retrying", "settled", "other-org", "gone"],
					},
					at(old),
					sent,
				)
				assert.strictEqual(yield* ledger.prune(NOW), 3)
				const left = yield* ledger.sentFor({
					orgId: orgA,
					destinationId: destination,
					deliveryKeys: ["processing", "retrying", "settled", "other-org", "gone"],
				})
				assert.deepStrictEqual([...left.keys()].sort(), ["processing", "retrying"])
			}),
		)
	})

	it.effect("keeps an expired row while its error notice is still in the outbox", () => {
		const testDb = createTestDb(trackedDbs)
		return withLedger(testDb, (ledger) =>
			Effect.gen(function* () {
				const old = NOW - SEND_LEDGER_RETENTION_MS - Duration.toMillis(Duration.days(1))
				yield* Effect.promise(async () => {
					await seedErrorNotice(testDb, "err:queued", "queued")
					await seedErrorNotice(testDb, "err:processing", "processing")
					await seedErrorNotice(testDb, "err:sent", "success")
				})
				const target = {
					orgId: orgA,
					destinationId: destination,
					deliveryKeys: ["err:queued", "err:processing", "err:sent"],
				} as const
				yield* ledger.recordSent(target, at(old), sent)
				assert.strictEqual(yield* ledger.prune(NOW), 1)
				const left = yield* ledger.sentFor(target)
				assert.deepStrictEqual([...left.keys()].sort(), ["err:processing", "err:queued"])
			}),
		)
	})

	it.effect("prunes rows past the retention and keeps newer ones", () => {
		const testDb = createTestDb(trackedDbs)
		return withLedger(testDb, (ledger) =>
			Effect.gen(function* () {
				const old = NOW - SEND_LEDGER_RETENTION_MS - Duration.toMillis(Duration.minutes(1))
				yield* ledger.recordSent(
					{ orgId: orgA, destinationId: destination, deliveryKeys: ["old"] },
					at(old),
					sent,
				)
				yield* ledger.recordSent(
					{ orgId: orgB, destinationId: destination, deliveryKeys: ["old"] },
					at(old),
					sent,
				)
				yield* ledger.recordSent(
					{ orgId: orgA, destinationId: destination, deliveryKeys: ["recent"] },
					at(NOW - Duration.toMillis(Duration.days(1))),
					sent,
				)
				assert.strictEqual(yield* ledger.prune(NOW), 2)
				const left = yield* ledger.sentFor({
					orgId: orgA,
					destinationId: destination,
					deliveryKeys: ["old", "recent"],
				})
				assert.deepStrictEqual([...left.keys()], ["recent"])
				assert.strictEqual(yield* ledger.prune(NOW), 0)
			}),
		)
	})

	it.effect("writes nothing for a deleted destination and drops rows with it", () => {
		const testDb = createTestDb(trackedDbs)
		return withLedger(testDb, (ledger) =>
			Effect.gen(function* () {
				const target = { orgId: orgA, destinationId: destination, deliveryKeys: ["k1"] } as const
				yield* ledger.recordSent(target, at(NOW), sent)
				// The org purge deletes the destination; the cascade takes its ledger rows.
				yield* Effect.promise(() =>
					executeSql(testDb, "delete from alert_destinations where id = $1", [destination]),
				)
				assert.strictEqual(yield* countRows(testDb), 0)
				// A send that returns after the purge is refused and still does not fail.
				yield* ledger.recordSent({ ...target, deliveryKeys: ["k2"] }, at(NOW + 1_000), sent)
				assert.strictEqual(yield* countRows(testDb), 0)
			}),
		)
	})
})
