import { afterEach, assert, describe, it } from "@effect/vitest"
import { VcsProviderId } from "@maple/domain/vcs"
import { Effect, Layer, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import {
	VCS_WEBHOOK_CLAIM_LEASE_MS,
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

// Mirrors the route: claim, then confirm after a successful enqueue.
const accept = (input: { readonly deliveryId: string | undefined; readonly rawBody: string }) =>
	Effect.gen(function* () {
		const dedupe = yield* VcsWebhookDedupeService
		const claimed = yield* dedupe.claim(github, input)
		if (claimed._tag === "fresh") yield* dedupe.confirm(github, claimed.keys)
		return claimed._tag
	})

describe("VcsWebhookDedupeService", () => {
	it.effect("accepts a delivery once and reports verbatim replays as duplicate", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const input = {
				deliveryId: "11111111-1111-1111-8111-111111111111",
				rawBody: '{"action":"opened"}',
			}
			assert.strictEqual(yield* accept(input), "fresh")
			assert.strictEqual(yield* accept(input), "duplicate")
			assert.strictEqual((yield* countRows(testDb))?.n, 2)
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.effect(
		"reports a replayed signed body as duplicate even when x-github-delivery is forged or omitted",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const rawBody = '{"ref":"refs/heads/main","after":"abc123"}'
				assert.strictEqual(yield* accept({ deliveryId: "original-delivery-id", rawBody }), "fresh")
				// A forged header on a replayed body is rejected and leaves no row behind.
				assert.strictEqual(yield* accept({ deliveryId: "forged-delivery-id", rawBody }), "duplicate")
				assert.strictEqual(yield* accept({ deliveryId: undefined, rawBody }), "duplicate")
				assert.strictEqual((yield* countRows(testDb))?.n, 2)
			}).pipe(Effect.provide(dedupeLayerFor(testDb)))
		},
	)

	it.effect("reports a reused delivery id with a different body as duplicate", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			assert.strictEqual(
				yield* accept({ deliveryId: "same-delivery-id", rawBody: '{"event":1}' }),
				"fresh",
			)
			assert.strictEqual(
				yield* accept({ deliveryId: "same-delivery-id", rawBody: '{"event":2}' }),
				"duplicate",
			)
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.effect("lets only one of two in-flight claims of the same delivery through", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const input = { deliveryId: "race-delivery-id", rawBody: '{"race":true}' }
			const first = yield* dedupe.claim(github, input)
			assert.strictEqual(first._tag, "fresh")
			assert.strictEqual((yield* dedupe.claim(github, input))._tag, "duplicate")
			// A forged header on the same body takes no key with it.
			assert.strictEqual(
				(yield* dedupe.claim(github, { ...input, deliveryId: "other-id" }))._tag,
				"duplicate",
			)
			assert.strictEqual((yield* countRows(testDb))?.n, 2)
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.effect("accepts a delivery again once its claim is released (failed enqueue, exhausted job)", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const input = { deliveryId: "retry-delivery-id", rawBody: '{"forced":true}' }
			const claimed = yield* dedupe.claim(github, input)
			if (claimed._tag !== "fresh") return assert.fail("first claim was not fresh")
			yield* dedupe.release(github, claimed.keys)
			assert.strictEqual((yield* countRows(testDb))?.n, 0)
			assert.strictEqual(yield* accept(input), "fresh")
			assert.strictEqual(yield* accept(input), "duplicate")
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.effect("holds an unconfirmed claim only for the lease, a confirmed one for the TTL", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const crashed = { deliveryId: "crashed", rawBody: '{"crashed":true}' }
			const confirmed = { deliveryId: "confirmed", rawBody: '{"confirmed":true}' }
			assert.strictEqual((yield* dedupe.claim(github, crashed))._tag, "fresh")
			assert.strictEqual(yield* accept(confirmed), "fresh")
			yield* TestClock.adjust(VCS_WEBHOOK_CLAIM_LEASE_MS + 1)
			assert.strictEqual((yield* dedupe.claim(github, crashed))._tag, "fresh")
			assert.strictEqual((yield* dedupe.claim(github, confirmed))._tag, "duplicate")
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.live("ignores expired rows the sweep has not pruned yet", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const input = { deliveryId: undefined, rawBody: '{"expired":true}' }
			const [bodyKey] = vcsWebhookDeliveryKeys(input)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO vcs_webhook_deliveries (provider, delivery_key, expires_at)
					 VALUES ('github', '${bodyKey}', '2000-01-01T00:00:00Z')`,
				),
			)
			assert.strictEqual(yield* accept(input), "fresh")
			assert.strictEqual(yield* accept(input), "duplicate")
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

	it.live("sweeps more than one batch of expired rows in a single tick", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO vcs_webhook_deliveries (provider, delivery_key, expires_at)
					 SELECT 'github', 'body:' || g, '2000-01-01T00:00:00Z' FROM generate_series(1, 12000) g`,
				),
			)
			yield* runVcsWebhookDeliveryRetention
			assert.strictEqual((yield* countRows(testDb))?.n, 0)
		}).pipe(Effect.provide(testDb.layer))
	})
})
