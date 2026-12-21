import { afterEach, assert, describe, it } from "@effect/vitest"
import { Clock, ConfigProvider, Context, Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { EmailSender } from "@maple/backend-platform/bindings"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { cleanupTestDbs, createTestDb, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { AlertDeliveryService } from "./AlertDeliveryService"
import {
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	emptyWarehouseRows,
	insertDeliveryEventRow,
	makeLayer,
	makeWarehouseStub,
	okFetch,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

const fixedTime = 1_710_000_500_000
const orgId = asOrgId("org_delivery_service")
const userId = asUserId("user_delivery_service")
const PAGE_ID = "00000000-0000-4000-8000-000000000901"

/** The production layer over a database, the env, the cache and fetch: no warehouse and no rule evaluation. */
const deliveryLive = (testDb: TestDb, fetchImpl: typeof fetch) =>
	AlertDeliveryService.layer.pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				testDb.layer,
				EnvTestLive,
				EmailSender.none,
				EdgeCacheServiceLive,
				FetchHttpClient.layer,
			),
		),
		Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetchImpl)),
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					MAPLE_AUTH_MODE: "self_hosted",
					MAPLE_ROOT_PASSWORD: "test-root-password",
					MAPLE_DEFAULT_ORG_ID: "default",
					TINYBIRD_HOST: "https://maple-managed.tinybird.co",
					TINYBIRD_TOKEN: "managed-token",
					MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
					MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
					MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
					MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
				}),
			),
		),
	)

/** One webhook page due now, written through the services that own destinations and rules. */
const seedDuePage = (testDb: TestDb) =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const destination = yield* createWebhookDestination(alerts, orgId, userId)
		const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
		yield* Effect.promise(() =>
			insertDeliveryEventRow(testDb, {
				id: PAGE_ID,
				orgId,
				incidentId: null,
				ruleId: rule.id,
				destinationId: destination.id,
				deliveryKey: "delivery-service-page",
				eventType: "test",
				attemptNumber: 1,
				status: "queued",
				scheduledAt: fixedTime - 10,
				payloadJson: JSON.stringify({ eventType: "test", dedupeKey: "delivery-service-page" }),
			}),
		)
		return destination.id
	}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }))))

describe("AlertDeliveryService", () => {
	it.effect("drains a destination with no warehouse service available", () => {
		const testDb = createTestDb(trackedDbs)
		const posted: Array<string> = []
		const recordingFetch: typeof fetch = async (input, init) => {
			posted.push(new Request(input, init).url)
			return okFetch(input, init)
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const destinationId = yield* seedDuePage(testDb)
			yield* Effect.gen(function* () {
				const services = yield* Effect.context()
				assert.isTrue(Option.isNone(Context.getOption(services, WarehouseQueryService)))
				const delivery = yield* AlertDeliveryService
				assert.deepStrictEqual(yield* delivery.listDueDestinations(), [{ orgId, destinationId }])
				assert.deepStrictEqual(yield* delivery.drainDestination(orgId, destinationId), {
					nextAtMs: null,
				})
			}).pipe(Effect.provide(deliveryLive(testDb, recordingFetch)))
			assert.deepStrictEqual(posted, ["https://example.com/maple-alerts"])
			const row = yield* Effect.promise(() =>
				queryFirstRow<{ status: string }>(
					testDb,
					"select status from alert_delivery_events where id = $1",
					[PAGE_ID],
				),
			)
			assert.strictEqual(row?.status, "success")
		})
	})

	it.effect("queues a retry of a refused page and answers when it is due", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const destinationId = yield* seedDuePage(testDb)
			const { nextAtMs } = yield* AlertDeliveryService.use((delivery) =>
				delivery.drainDestination(orgId, destinationId),
			).pipe(Effect.provide(deliveryLive(testDb, async () => new Response("down", { status: 503 }))))
			assert.isAbove(nextAtMs ?? 0, yield* Clock.currentTimeMillis)
			const retry = yield* Effect.promise(() =>
				queryFirstRow<{ status: string; payload_json: unknown }>(
					testDb,
					"select status, payload_json from alert_delivery_events where delivery_key = $1 and attempt_number = 2",
					["delivery-service-page"],
				),
			)
			assert.strictEqual(retry?.status, "queued")
			assert.deepStrictEqual(retry?.payload_json, {
				eventType: "test",
				dedupeKey: "delivery-service-page",
			})
		})
	})
})
