import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/domain/http"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { OnboardingService } from "@maple/backend/services/org/OnboardingService"
import { ProductEventsService } from "@maple/backend/services/product-events/ProductEventsService"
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
		Layer.provideMerge(Layer.mergeAll(testDb.layer, ProductEventsService.noop)),
	)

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
})
