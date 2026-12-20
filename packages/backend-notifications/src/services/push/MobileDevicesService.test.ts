import { afterEach, assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { LiveActivities, MobileDevices } from "@maple/db/tables"
import { OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { LiveActivitiesService } from "./LiveActivitiesService"
import { MobileDevicesService } from "./MobileDevicesService"

const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const ORG = OrgId.make("org_push_test")
const OTHER_ORG = OrgId.make("org_push_other")
const USER = UserId.make("user_push_test")
const OTHER_USER = UserId.make("user_push_other")
const REGISTERED_MS = Date.UTC(2026, 6, 6, 9, 0, 0)
const PUSHED_MS = REGISTERED_MS + 60_000

const makeLayer = () =>
	Layer.mergeAll(MobileDevicesService.layer, LiveActivitiesService.layer).pipe(
		Layer.provideMerge(createTestDb(createdDbs).layer),
	)

const register = (orgId: OrgId, token: string) =>
	Effect.gen(function* () {
		const devices = yield* MobileDevicesService
		return yield* devices.register(orgId, USER, {
			platform: "ios",
			token,
			environment: "production",
			bundleId: "com.maple.mobile",
		})
	})

/** `lastPushedAt` by token, read from the table: the service does not expose it. */
const lastPushedByToken = Effect.gen(function* () {
	const database = yield* Database
	const rows = yield* database.execute((db) =>
		db.run(PG.from(MobileDevices).select("token", "lastPushedAt").orderBy(["token", "asc"])),
	)
	return Arr.map(rows, (row) => [row.token, row.lastPushedAt] as const)
})

describe("MobileDevicesService.markPushed", () => {
	it.effect("stamps every named device of the org and no other row", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(REGISTERED_MS)
			const devices = yield* MobileDevicesService
			const first = yield* register(ORG, "token-a")
			const second = yield* register(ORG, "token-b")
			yield* register(ORG, "token-c")
			const foreign = yield* register(OTHER_ORG, "token-d")

			yield* TestClock.setTime(PUSHED_MS)
			// The other org's device id is named too: the write stays inside the org.
			yield* devices.markPushed(ORG, [first.id, second.id, foreign.id])

			assert.deepStrictEqual(yield* lastPushedByToken, [
				["token-a", PUSHED_MS],
				["token-b", PUSHED_MS],
				["token-c", null],
				["token-d", null],
			])
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("writes nothing for an empty list", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(REGISTERED_MS)
			const devices = yield* MobileDevicesService
			yield* register(ORG, "token-a")

			yield* TestClock.setTime(PUSHED_MS)
			yield* devices.markPushed(ORG, [])

			assert.deepStrictEqual(yield* lastPushedByToken, [["token-a", null]])
		}).pipe(Effect.provide(makeLayer())),
	)
})

describe("MobileDevicesService.register", () => {
	it.effect("handles concurrent cold-start registrations without unique-constraint failure", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(REGISTERED_MS)
			const devices = yield* MobileDevicesService
			const base = {
				platform: "ios" as const,
				token: "cold-start-token",
				environment: "production" as const,
				bundleId: "com.maple.mobile",
			}
			const [first, second] = yield* Effect.all(
				[
					devices.register(ORG, USER, { ...base, preferences: { criticalIncidents: false } }),
					devices.register(ORG, USER, { ...base, preferences: { warningIncidents: true } }),
				],
				{ concurrency: "unbounded" },
			)
			assert.strictEqual(first.id, second.id)
			const stored = yield* devices.find(ORG, "ios", "cold-start-token")
			assert.isNotNull(stored)
			assert.strictEqual(stored?.preferences.criticalIncidents, false)
			assert.strictEqual(stored?.preferences.warningIncidents, true)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("preserves both partial preference updates under concurrency", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(REGISTERED_MS)
			const devices = yield* MobileDevicesService
			const base = {
				platform: "ios" as const,
				token: "prefs-token",
				environment: "production" as const,
				bundleId: "com.maple.mobile",
			}
			yield* devices.register(ORG, USER, base)

			yield* Effect.all(
				[
					devices.register(ORG, USER, { ...base, preferences: { criticalIncidents: false } }),
					devices.register(ORG, USER, { ...base, preferences: { resolvedIncidents: true } }),
				],
				{ concurrency: "unbounded" },
			)

			const stored = yield* devices.find(ORG, "ios", "prefs-token")
			assert.isNotNull(stored)
			assert.strictEqual(stored?.preferences.criticalIncidents, false)
			assert.strictEqual(stored?.preferences.resolvedIncidents, true)
			assert.strictEqual(stored?.preferences.warningIncidents, false)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect(
		"resets prior preferences while keeping active Live Activities open when a shared device changes user",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(REGISTERED_MS)
				const devices = yield* MobileDevicesService
				const activities = yield* LiveActivitiesService
				const database = yield* Database
				const base = {
					platform: "ios" as const,
					token: "shared-phone-token",
					environment: "production" as const,
					bundleId: "com.maple.mobile",
				}

				const userOneDevice = yield* devices.register(ORG, USER, {
					...base,
					preferences: { criticalIncidents: false, warningIncidents: true, newErrorIssues: true },
				})
				yield* activities.register({
					orgId: ORG,
					deviceId: userOneDevice.id,
					incidentId: "inc-1",
					activityId: "act-1",
					pushToken: "live-token-1",
				})

				yield* TestClock.setTime(PUSHED_MS)
				const handedOver = yield* devices.register(ORG, OTHER_USER, {
					...base,
					preferences: { resolvedIncidents: true },
				})

				assert.strictEqual(handedOver.id, userOneDevice.id)
				assert.strictEqual(handedOver.userId, OTHER_USER)
				// Prior user's custom preferences are cleared; defaults apply unless overridden by the new user.
				assert.strictEqual(handedOver.preferences.criticalIncidents, true)
				assert.strictEqual(handedOver.preferences.warningIncidents, false)
				assert.strictEqual(handedOver.preferences.newErrorIssues, false)
				assert.strictEqual(handedOver.preferences.resolvedIncidents, true)

				// Active Live Activities remain open so incident resolution can dismiss them via APNs.
				const active = yield* activities.listActive(ORG, "inc-1")
				assert.strictEqual(active.length, 1)
				assert.strictEqual(active[0]?.deviceId, userOneDevice.id)
				const rows = yield* database.execute((db) =>
					db.run(
						PG.from(LiveActivities)
							.select("endedAt", "endedReason")
							.where(($) => [$.deviceId.eq(userOneDevice.id)]),
					),
				)
				assert.deepStrictEqual(rows, [{ endedAt: null, endedReason: null }])
			}).pipe(Effect.provide(makeLayer())),
	)
})

describe("MobileDevicesService.disable", () => {
	it.effect("ignores a stale disable when the registration was updated mid-send", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(REGISTERED_MS)
			const devices = yield* MobileDevicesService
			const initial = yield* devices.register(ORG, USER, {
				platform: "ios",
				token: "rotated-env-token",
				environment: "sandbox",
				bundleId: "com.maple.mobile.dev",
			})

			// The app re-registers with a newer timestamp and environment while the stale send is in flight.
			yield* TestClock.setTime(PUSHED_MS)
			const refreshed = yield* devices.register(ORG, USER, {
				platform: "ios",
				token: "rotated-env-token",
				environment: "production",
				bundleId: "com.maple.mobile",
			})
			assert.strictEqual(refreshed.id, initial.id)
			assert.strictEqual(refreshed.updatedAtMs, PUSHED_MS)

			// Stale APNs `unregistered` response carries the pre-update snapshot and must not disable it.
			yield* devices.disable(ORG, initial.id, "BadDeviceToken", {
				token: initial.token,
				environment: initial.environment,
				bundleId: initial.bundleId,
				updatedAt: initial.updatedAtMs,
			})
			const afterStale = yield* devices.find(ORG, "ios", "rotated-env-token")
			assert.isNotNull(afterStale)
			assert.isTrue(afterStale?.enabled)

			// A disable matching the current snapshot disables the device.
			yield* devices.disable(ORG, refreshed.id, "Unregistered", {
				token: refreshed.token,
				environment: refreshed.environment,
				bundleId: refreshed.bundleId,
				updatedAt: refreshed.updatedAtMs,
			})
			const afterMatch = yield* devices.find(ORG, "ios", "rotated-env-token")
			assert.isNotNull(afterMatch)
			assert.isFalse(afterMatch?.enabled)
		}).pipe(Effect.provide(makeLayer())),
	)
})
