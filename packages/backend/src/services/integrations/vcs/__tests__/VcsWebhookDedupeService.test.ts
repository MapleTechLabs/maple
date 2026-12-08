import { afterEach, assert, describe, it } from "@effect/vitest"
import { VcsProviderId } from "@maple/domain/vcs"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import {
	VcsWebhookDedupeService,
	runVcsWebhookDeliveryRetention,
	vcsWebhookDeliveryKeys,
} from "../VcsWebhookDedupeService"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

const github = Schema.decodeSync(VcsProviderId)("github")

const dedupeLayerFor = (testDb: TestDb) => VcsWebhookDedupeService.layer.pipe(Layer.provide(testDb.layer))

const countRows = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ n: number }>(testDb, "SELECT count(*)::int AS n FROM vcs_webhook_deliveries"),
	)

describe("VcsWebhookDedupeService", () => {
	it.effect("claims a delivery once and rejects verbatim replays as duplicate", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const first = yield* dedupe.claim(github, {
				deliveryId: "11111111-1111-1111-8111-111111111111",
				rawBody: '{"action":"opened","number":7}',
			})
			assert.strictEqual(first._tag, "claimed")

			const replay = yield* dedupe.claim(github, {
				deliveryId: "11111111-1111-1111-8111-111111111111",
				rawBody: '{"action":"opened","number":7}',
			})
			assert.strictEqual(replay._tag, "duplicate")
			assert.strictEqual((yield* countRows(testDb))?.n, 2)
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.effect("rejects a replayed signed body even when x-github-delivery is forged or omitted", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const rawBody = '{"ref":"refs/heads/main","after":"abc123"}'

			const first = yield* dedupe.claim(github, {
				deliveryId: "original-delivery-id",
				rawBody,
			})
			assert.strictEqual(first._tag, "claimed")
			assert.strictEqual((yield* countRows(testDb))?.n, 2)

			// Replayed body with a brand new unsigned delivery header is rejected AND does not
			// leave the forged delivery key behind in the table.
			const forged = yield* dedupe.claim(github, {
				deliveryId: "forged-delivery-id",
				rawBody,
			})
			assert.strictEqual(forged._tag, "duplicate")
			assert.strictEqual((yield* countRows(testDb))?.n, 2)

			const omitted = yield* dedupe.claim(github, {
				deliveryId: undefined,
				rawBody,
			})
			assert.strictEqual(omitted._tag, "duplicate")
			assert.strictEqual((yield* countRows(testDb))?.n, 2)
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.effect("rejects a replay that reuses the same delivery id with a different body", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const first = yield* dedupe.claim(github, {
				deliveryId: "same-delivery-id",
				rawBody: '{"event":1}',
			})
			assert.strictEqual(first._tag, "claimed")

			const second = yield* dedupe.claim(github, {
				deliveryId: "same-delivery-id",
				rawBody: '{"event":2}',
			})
			assert.strictEqual(second._tag, "duplicate")
			assert.strictEqual((yield* countRows(testDb))?.n, 2)
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.effect("allows a delivery to be claimed again after release (failed enqueue redelivery)", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const input = {
				deliveryId: "retry-delivery-id",
				rawBody: '{"ref":"refs/heads/main","forced":true}',
			}
			const first = yield* dedupe.claim(github, input)
			assert.strictEqual(first._tag, "claimed")
			if (first._tag !== "claimed") return

			yield* dedupe.release(github, first.keys)
			assert.strictEqual((yield* countRows(testDb))?.n, 0)

			const redelivery = yield* dedupe.claim(github, input)
			assert.strictEqual(redelivery._tag, "claimed")
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.effect("claims atomically under concurrent duplicate deliveries", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const input = {
				deliveryId: "race-delivery-id",
				rawBody: '{"action":"created","comment":{"id":42}}',
			}
			const results = yield* Effect.all([dedupe.claim(github, input), dedupe.claim(github, input)], {
				concurrency: "unbounded",
			})
			assert.deepStrictEqual(Arr.map(results, (r) => r._tag).sort(), ["claimed", "duplicate"])
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it("hashes delivery ids to fixed-length keys so arbitrary header sizes cannot bloat storage", () => {
		const keys = vcsWebhookDeliveryKeys({
			deliveryId: Str.repeat(10_000)("x"),
			rawBody: '{"ok":true}',
		})
		assert.strictEqual(keys.length, 2)
		assert.strictEqual(keys[0]?.length, "body:".length + 64)
		assert.strictEqual(keys[1]?.length, "delivery:".length + 64)
	})

	it.live("prunes only expired delivery rows during retention sweep", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO vcs_webhook_deliveries (provider, delivery_key, expires_at)
					 VALUES ('github', 'body:expired', '2000-01-01T00:00:00Z'),
					        ('github', 'body:fresh', '2099-01-01T00:00:00Z')`,
				),
			)
			yield* runVcsWebhookDeliveryRetention
			const remaining = yield* Effect.promise(() =>
				queryFirstRow<{ delivery_key: string }>(
					testDb,
					"SELECT delivery_key FROM vcs_webhook_deliveries",
				),
			)
			assert.strictEqual(remaining?.delivery_key, "body:fresh")
			assert.strictEqual((yield* countRows(testDb))?.n, 1)
		}).pipe(Effect.provide(testDb.layer))
	})
})
