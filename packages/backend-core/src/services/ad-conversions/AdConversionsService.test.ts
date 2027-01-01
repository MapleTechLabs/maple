import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, DateTime, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/domain/http"
import { testEnvLayer } from "@maple/backend-testing/env-test-support"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { OnboardingService } from "@maple/backend-core/org/OnboardingService"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"
import { AdConversionsService } from "./AdConversionsService"

import { buildGoogleAdsConversionsCsv } from "./google-ads-csv"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const DAY = 86_400_000
const NOW = 1_764_000_000_000
const ADA = Schema.decodeSync(UserId)("user_ada")

const ORG = Schema.decodeSync(OrgId)("org_ada")

const layerFor = (testDb: TestDb) =>
	Layer.mergeAll(AdConversionsService.layer, OnboardingService.layer).pipe(
		Layer.provideMerge(Layer.mergeAll(testDb.layer, ProductEventsService.noop, testEnvLayer())),
	)

const BOB = Schema.decodeSync(UserId)("user_bob")
const SIGNED_UP = NOW - DAY
const FIRST_DATA = NOW - DAY / 2
const FIRST_DATA_SEEN = { signals: ["traces"], firstSeenMs: null, windowStartMs: NOW - DAY }

/** An org whose ingest key `userId` created. */
const seedKey = (testDb: TestDb, userId: UserId) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`INSERT INTO org_ingest_keys (org_id, public_key, public_key_hash, private_key_ciphertext, private_key_iv,
			   private_key_tag, private_key_hash, public_rotated_at, private_rotated_at, created_at, updated_at,
			   created_by, updated_by)
			 VALUES ($1, 'pub', 'pubh', 'c', 'iv', 'tag', 'privh', $2, $2, $2, $2, $3, $3)`,
			[ORG, DateTime.toDateUtc(DateTime.makeUnsafe(SIGNED_UP)), userId],
		),
	)

const signUp = (userId: UserId, clickId = `click_${userId}`) =>
	AdConversionsService.use((ads) =>
		ads.recordSignup(userId, { type: "gclid", id: clickId, clickTime: SIGNED_UP }, SIGNED_UP),
	)

/** The org's first data, attributed to `userId` when its row names no one. */
const receiveFirstData = (userId: UserId | null, at = FIRST_DATA) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(at)
		const onboarding = yield* OnboardingService
		assert.isTrue(
			yield* onboarding.recordFirstDataReceived(
				ORG,
				Effect.succeed(SIGNED_UP),
				FIRST_DATA_SEEN,
				userId,
			),
		)
	})

const nameOnRow = (userId: UserId) =>
	OnboardingService.use((onboarding) =>
		onboarding.ensureRow(ORG, userId, undefined, { createdAt: SIGNED_UP }),
	)

const conversions = AdConversionsService.use((ads) => ads.listForExport(NOW)).pipe(
	Effect.map(Arr.map((row) => `${row.conversion} ${row.clickId} ${row.convertedAt}`)),
)
const signupOf = (userId: UserId) => `signup click_${userId} ${SIGNED_UP}`
const activationOf = (userId: UserId, at = FIRST_DATA) => `activated click_${userId} ${at}`

const csvAt = (nowMs: number) =>
	Effect.gen(function* () {
		const ads = yield* AdConversionsService
		return buildGoogleAdsConversionsCsv(yield* ads.listForExport(nowMs))
	})

describe("AdConversionsService", () => {
	it.effect("records the org creator's activation when the org first receives data", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const ads = yield* AdConversionsService
			yield* ads.recordSignup(ADA, { type: "gclid", id: "Cj0K_ada", clickTime: NOW - DAY }, NOW - DAY)
			const onboarding = yield* OnboardingService
			yield* onboarding.ensureRow(ORG, ADA, undefined, { createdAt: NOW - DAY })
			const firstData = { signals: ["traces"], firstSeenMs: null, windowStartMs: NOW - DAY }
			assert.isTrue(
				yield* onboarding.recordFirstDataReceived(ORG, Effect.succeed(NOW - DAY), firstData, null),
			)
			assert.include(yield* csvAt(NOW), "Cj0K_ada,Activated (server),2025-11-24 16:00:00+0000,,")
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect("adds the activation at sign-up when the row's user already has first data", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* nameOnRow(ADA)
			yield* receiveFirstData(null)
			assert.deepStrictEqual(yield* conversions, [])
			yield* signUp(ADA)
			assert.deepStrictEqual(yield* conversions, [signupOf(ADA), activationOf(ADA)])
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect("dates the activation no earlier than the sign-up", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* nameOnRow(ADA)
			yield* receiveFirstData(null, SIGNED_UP - 1000)
			yield* signUp(ADA)
			assert.sameMembers([...(yield* conversions)], [signupOf(ADA), activationOf(ADA, SIGNED_UP)])
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect("credits the ingest key's creator when the row names no one", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* seedKey(testDb, ADA)
			yield* receiveFirstData(ADA)
			yield* signUp(BOB)
			yield* signUp(ADA)
			assert.sameMembers([...(yield* conversions)], [signupOf(BOB), signupOf(ADA), activationOf(ADA)])
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect("does not credit the key's creator when the row names someone else", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* seedKey(testDb, BOB)
			yield* nameOnRow(ADA)
			yield* receiveFirstData(BOB)
			yield* signUp(BOB)
			assert.deepStrictEqual(yield* conversions, [signupOf(BOB)])
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect("records only the sign-up while there is no first data", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* seedKey(testDb, ADA)
			yield* nameOnRow(ADA)
			yield* signUp(ADA)
			assert.deepStrictEqual(yield* conversions, [signupOf(ADA)])
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect("stores nothing for a deleted user whose org has first data", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* nameOnRow(ADA)
			yield* receiveFirstData(null)
			yield* AdConversionsService.use((ads) => ads.forgetUser(ADA))
			yield* signUp(ADA)
			assert.deepStrictEqual(yield* conversions, [])
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect("adds a missing activation on a repeated webhook, from the stored click and only once", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* nameOnRow(ADA)
			yield* signUp(ADA)
			yield* receiveFirstData(null)
			// The state older sign-ups are in: the org is stamped, but the activation never landed.
			yield* Effect.promise(() =>
				executeSql(testDb, "DELETE FROM ad_conversions WHERE conversion = 'activated'", []),
			)
			yield* signUp(ADA, "another_click")
			yield* signUp(ADA, "another_click")
			assert.deepStrictEqual(yield* conversions, [signupOf(ADA), activationOf(ADA)])
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect.each([
		["the first-data read", "ALTER TABLE org_onboarding_state RENAME TO org_onboarding_state_gone"],
		[
			"the activation write",
			"ALTER TABLE ad_conversions ADD CONSTRAINT no_activation CHECK (conversion <> 'activated')",
		],
	] as const)("keeps the sign-up when %s fails", ([, breakIt]) => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* nameOnRow(ADA)
			yield* receiveFirstData(null)
			yield* Effect.promise(() => executeSql(testDb, breakIt, []))
			yield* signUp(ADA)
			assert.deepStrictEqual(yield* conversions, [signupOf(ADA)])
		}).pipe(Effect.provide(layerFor(testDb)))
	})

	it.effect.each(["sign-up first", "first data first", "both at once"] as const)(
		"records one activation: %s",
		(order) => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				yield* nameOnRow(ADA)
				const both = [signUp(ADA), receiveFirstData(null)]
				yield* Effect.all(order === "first data first" ? Arr.reverse(both) : both, {
					concurrency: order === "both at once" ? 2 : 1,
				})
				assert.deepStrictEqual(yield* conversions, [signupOf(ADA), activationOf(ADA)])
			}).pipe(Effect.provide(layerFor(testDb)))
		},
	)
})
