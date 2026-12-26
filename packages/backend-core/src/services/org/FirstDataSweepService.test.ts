import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	DateTime,
	Array as Arr,
	Deferred,
	Effect,
	Fiber,
	Layer,
	Number as Num,
	Order,
	Ref,
	Schema,
} from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/domain/http"
import { testEnvLayer } from "@maple/backend-testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { AdConversionsService } from "@maple/backend-core/ad-conversions/AdConversionsService"
import { FirstDataSweepService } from "@maple/backend-core/org/FirstDataSweepService"
import { OnboardingService } from "@maple/backend-core/org/OnboardingService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { type SignalPresence, SignalPresenceService } from "@maple/backend-core/org/SignalPresenceService"
import {
	type ProductEventInput,
	ProductEventsService,
} from "@maple/backend-core/product-events/ProductEventsService"

const trackedDbs: TestDb[] = []
let emitted: Array<ProductEventInput> = []
afterEach(() => {
	emitted = []
	return cleanupTestDbs(trackedDbs)
})

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const DAY = 86_400_000
const LOGS_FIRST_SEEN = NOW - 3 * 3_600_000
const TRACES_FIRST_SEEN = NOW - 3_600_000

const org = Schema.decodeSync(OrgId)
const WITH_DATA = org("org_sweep_with_data")
const NO_DATA = org("org_sweep_no_data")
const OLD_WITH_DATA = org("org_sweep_old_with_data")
const STAMPED = org("org_sweep_stamped")
/** Sent data from Quick Start before anything wrote its onboarding row. */
const KEY_ONLY = org("org_sweep_key_only")
/** Only ever clicked Quick Start's "Send test trace": the warehouse has that one trace. */
const TEST_TRACE_ONLY = org("org_sweep_test_trace_only")
const KEY_ONLY_CREATED_AT = NOW - 2 * 3_600_000

const present = (signal: SignalPresence["signal"], firstSeen: number): SignalPresence => ({
	signal,
	status: "present",
	count: 10,
	firstSeen,
	lastSeen: NOW,
})

/** Every org but NO_DATA has traces and logs; logs landed first. TEST_TRACE_ONLY has its test trace. */
const signals = Layer.succeed(SignalPresenceService, {
	read: (tenant, options) =>
		Effect.succeed({
			generatedAt: NOW,
			windowStart: NOW - 30 * DAY,
			windowEnd: NOW,
			warehouseAvailable: true,
			signals:
				tenant.orgId === NO_DATA
					? []
					: tenant.orgId === TEST_TRACE_ONLY
						? options?.excludeTestTrace === true
							? []
							: [present("traces", TRACES_FIRST_SEEN)]
						: [present("traces", TRACES_FIRST_SEEN), present("logs", LOGS_FIRST_SEEN)],
		}),
})

interface Hooks {
	/** Runs inside the org's creation time lookup. */
	readonly whileReading?: Effect.Effect<void>
	/** Runs before the event is taken, so after the stamp. */
	readonly whileSending?: Effect.Effect<void>
}

const makeLayer = (testDb: TestDb, { whileReading = Effect.void, whileSending = Effect.void }: Hooks = {}) =>
	Layer.effect(FirstDataSweepService, FirstDataSweepService.make).pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				signals,
				AdConversionsService.layer,
				Layer.succeed(OrganizationService, {
					create: () => Effect.die("create is not used by the first-data sweep"),
					chooseRegion: () => Effect.die("chooseRegion is not used by the first-data sweep"),
					retrieve: (orgId) =>
						Effect.as(whileReading, {
							id: orgId,
							name: null,
							slug: null,
							imageUrl: null,
							createdAtMs: orgId === KEY_ONLY ? KEY_ONLY_CREATED_AT : NOW - 2 * DAY,
						}),
				}),
				OnboardingService.layer.pipe(
					Layer.provide(
						Layer.succeed(ProductEventsService, {
							enabled: true,
							track: (event) =>
								Effect.andThen(
									whileSending,
									Effect.sync(() => void emitted.push(event)),
								),
							trackAll: (events) => Effect.sync(() => void emitted.push(...events)),
						}),
					),
				),
			),
		),
		Layer.provideMerge(testDb.layer),
		Layer.provide(testEnvLayer()),
	)

const seed = (testDb: TestDb, orgId: OrgId, createdAt: number, firstDataAt: number | null) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`INSERT INTO org_onboarding_state (org_id, user_id, demo_data_requested, first_data_received_at, created_at, updated_at)
			 VALUES ($1, $2, false, $3, $4, $4)`,
			[
				orgId,
				`user_of_${orgId}`,
				firstDataAt === null ? null : DateTime.toDateUtc(DateTime.makeUnsafe(firstDataAt)),
				DateTime.toDateUtc(DateTime.makeUnsafe(createdAt)),
			],
		),
	)

const seedIngestKey = (testDb: TestDb, orgId: OrgId, createdAt: number) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`INSERT INTO org_ingest_keys (org_id, public_key, public_key_hash, private_key_ciphertext, private_key_iv,
			   private_key_tag, private_key_hash, public_rotated_at, private_rotated_at, created_at, updated_at,
			   created_by, updated_by)
			 VALUES ($1, $1 || '_pub', $1 || '_pubh', 'c', 'iv', 'tag', $1 || '_privh', $2, $2, $2, $2, 'user_key_maker', 'user_key_maker')`,
			[orgId, DateTime.toDateUtc(DateTime.makeUnsafe(createdAt))],
		),
	)

const stampOf = (testDb: TestDb, orgId: OrgId) =>
	Effect.promise(() =>
		queryFirstRow<{ first_data_received_at: Date | null }>(
			testDb,
			"SELECT first_data_received_at FROM org_onboarding_state WHERE org_id = $1",
			[orgId],
		),
	).pipe(Effect.map((row) => row?.first_data_received_at?.getTime() ?? null))

describe("FirstDataSweepService", () => {
	it.effect("stamps recent orgs whose data landed and emits first_data_received once each", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seed(testDb, WITH_DATA, NOW - 2 * DAY, null)
			yield* seed(testDb, NO_DATA, NOW - 2 * DAY, null)
			yield* seed(testDb, OLD_WITH_DATA, NOW - 45 * DAY, null)
			yield* seed(testDb, STAMPED, NOW - 2 * DAY, NOW - DAY)
			yield* seedIngestKey(testDb, STAMPED, NOW - 2 * DAY)
			yield* seedIngestKey(testDb, KEY_ONLY, KEY_ONLY_CREATED_AT)

			const sweep = yield* FirstDataSweepService
			const first = yield* sweep.runTick()
			assert.deepStrictEqual(first, { candidates: 3, stamped: 2, failures: 0 })
			assert.strictEqual(yield* stampOf(testDb, WITH_DATA), NOW)
			assert.strictEqual(yield* stampOf(testDb, KEY_ONLY), NOW)
			assert.isNull(yield* stampOf(testDb, NO_DATA))
			// Past the window: an abandoned signup is no longer probed.
			assert.isNull(yield* stampOf(testDb, OLD_WITH_DATA))

			// The stamped org drops out, so a second tick emits nothing new.
			const second = yield* sweep.runTick()
			assert.deepStrictEqual(second, { candidates: 1, stamped: 0, failures: 0 })

			assert.deepStrictEqual(
				// Probes run concurrently, so compare in org order.
				Arr.map(
					Arr.sortWith(emitted, (event) => event.groupId ?? "", Order.String),
					(event) => ({
						name: event.name,
						groupId: event.groupId,
						userId: event.userId,
						timestamp: event.timestamp,
						attributes: event.attributes,
					}),
				),
				[
					{
						name: "first_data_received",
						groupId: KEY_ONLY,
						// Who created the ingest key, since no onboarding row names anyone.
						userId: "user_key_maker",
						// The hour-floored first row predates the org, so it is lifted to its creation.
						timestamp: KEY_ONLY_CREATED_AT,
						attributes: { signals: "logs,traces", first_signal: "logs" },
					},
					{
						name: "first_data_received",
						groupId: WITH_DATA,
						userId: `user_of_${WITH_DATA}`,
						// Timed at the earliest row, not at the sweep.
						timestamp: LOGS_FIRST_SEEN,
						attributes: { signals: "logs,traces", first_signal: "logs" },
					},
				],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("emits one event per org when two sweeps run at once", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seed(testDb, WITH_DATA, NOW - 2 * DAY, null)
			yield* seedIngestKey(testDb, KEY_ONLY, KEY_ONLY_CREATED_AT)

			const sweep = yield* FirstDataSweepService
			const both = yield* Effect.all([sweep.runTick(), sweep.runTick()], { concurrency: 2 })
			// Both read the orgs as unstamped, so the stamp itself decides who emits.
			assert.deepStrictEqual(
				Arr.map(both, (result) => result.candidates),
				[2, 2],
			)
			assert.deepStrictEqual(
				Arr.sort(
					Arr.map(emitted, (event) => event.groupId ?? ""),
					Order.String,
				),
				[KEY_ONLY, WITH_DATA],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect(
		"leaves an org unstamped when the lookup is slow, and sends its event on the next sweep",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const reading = yield* Deferred.make<void>()
				const lookups = yield* Ref.make(0)
				const whileReading = Effect.gen(function* () {
					if ((yield* Ref.getAndUpdate(lookups, Num.increment)) > 0) return
					yield* Deferred.succeed(reading, undefined)
					yield* Effect.sleep("31 seconds")
				})
				yield* Effect.gen(function* () {
					yield* TestClock.setTime(NOW)
					yield* seed(testDb, WITH_DATA, NOW - 2 * DAY, null)
					const sweep = yield* FirstDataSweepService
					const slow = yield* Effect.forkChild(sweep.runTick())
					yield* Deferred.await(reading)
					yield* TestClock.adjust("30 seconds")
					assert.deepStrictEqual(yield* Fiber.join(slow), {
						candidates: 1,
						stamped: 0,
						failures: 1,
					})
					assert.isNull(yield* stampOf(testDb, WITH_DATA))
					assert.deepStrictEqual(emitted, [])

					assert.deepStrictEqual(yield* sweep.runTick(), { candidates: 1, stamped: 1, failures: 0 })
					assert.deepStrictEqual(
						Arr.map(emitted, (event) => event.groupId),
						[WITH_DATA],
					)
				}).pipe(Effect.provide(makeLayer(testDb, { whileReading })))
			})
		},
	)

	it.effect("sends the event and records the ad activation when interrupted after the stamp", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const sending = yield* Deferred.make<void>()
			const send = yield* Deferred.make<void>()
			const whileSending = Effect.andThen(Deferred.succeed(sending, undefined), Deferred.await(send))
			yield* Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* seed(testDb, WITH_DATA, NOW - 2 * DAY, null)
				const ads = yield* AdConversionsService
				yield* ads.recordSignup(
					Schema.decodeSync(UserId)(`user_of_${WITH_DATA}`),
					{ type: "gclid", id: "click", clickTime: NOW - 2 * DAY },
					NOW - 2 * DAY,
				)
				const sweep = yield* FirstDataSweepService
				const running = yield* Effect.forkChild(sweep.runTick())
				yield* Deferred.await(sending)
				assert.strictEqual(yield* stampOf(testDb, WITH_DATA), NOW)
				const stopped = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true })
				yield* Deferred.succeed(send, undefined)
				yield* Fiber.join(stopped)
				assert.deepStrictEqual(
					Arr.map(emitted, (event) => event.groupId),
					[WITH_DATA],
				)
				assert.deepStrictEqual(
					Arr.map(yield* ads.listForExport(NOW), (row) => row.conversion),
					["signup", "activated"],
				)
			}).pipe(Effect.provide(makeLayer(testDb, { whileSending })))
		})
	})

	it.effect("names the person of a row created during the lookup", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedIngestKey(testDb, KEY_ONLY, KEY_ONLY_CREATED_AT)
			const sweep = yield* FirstDataSweepService
			assert.deepStrictEqual(yield* sweep.runTick(), { candidates: 1, stamped: 1, failures: 0 })
			assert.deepStrictEqual(
				Arr.map(emitted, (event) => event.userId),
				[`user_of_${KEY_ONLY}`],
			)
		}).pipe(Effect.provide(makeLayer(testDb, { whileReading: seed(testDb, KEY_ONLY, NOW - DAY, null) })))
	})

	it.effect(
		"reads the org's creation time only for an unstamped org, and needs it only for a new row",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* seed(testDb, STAMPED, NOW - 2 * DAY, NOW - DAY)
				yield* seed(testDb, WITH_DATA, NOW - 2 * DAY, null)
				const onboarding = yield* OnboardingService
				const lookups = yield* Ref.make(0)
				const record = (orgId: OrgId) =>
					onboarding.recordFirstDataReceived(
						orgId,
						Effect.as(Ref.update(lookups, Num.increment), null),
						{ signals: ["traces"], firstSeenMs: null, windowStartMs: NOW - 30 * DAY },
						null,
					)
				assert.isFalse(yield* record(STAMPED))
				assert.strictEqual(yield* Ref.get(lookups), 0)
				assert.isFalse(yield* record(KEY_ONLY))
				assert.isNull(yield* stampOf(testDb, KEY_ONLY))
				assert.isTrue(yield* record(WITH_DATA))
				assert.strictEqual(yield* stampOf(testDb, WITH_DATA), NOW)
				assert.strictEqual(emitted.length, 1)
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect("does not count onboarding's test trace as an org's first data", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seed(testDb, TEST_TRACE_ONLY, NOW - 2 * DAY, null)

			const sweep = yield* FirstDataSweepService
			assert.deepStrictEqual(yield* sweep.runTick(), { candidates: 1, stamped: 0, failures: 0 })
			assert.isNull(yield* stampOf(testDb, TEST_TRACE_ONLY))
			assert.deepStrictEqual(emitted, [])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
