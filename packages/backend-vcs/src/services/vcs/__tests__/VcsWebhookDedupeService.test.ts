import { assert, describe, it } from "@effect/vitest"
import { VcsProviderId } from "@maple/domain/vcs"
import { Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import {
	VCS_WEBHOOK_CLAIM_LEASE_MS,
	VcsWebhookDedupeService,
	runVcsWebhookDeliveryRetention,
	vcsWebhookDeliveryKey,
} from "../VcsWebhookDedupeService"

const freshDb = useFreshTestDb()

const github = Schema.decodeSync(VcsProviderId)("github")

const dedupeLayerFor = (testDb: TestDb) => VcsWebhookDedupeService.layer.pipe(Layer.provide(testDb.layer))

const countRows = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ n: number }>(testDb, "SELECT count(*)::int AS n FROM vcs_webhook_deliveries"),
	)

// Mirrors the route: claim, then confirm after a successful enqueue.
const accept = (rawBody: string) =>
	Effect.gen(function* () {
		const dedupe = yield* VcsWebhookDedupeService
		const claimed = yield* dedupe.claim(github, rawBody)
		if (claimed._tag === "fresh") yield* dedupe.confirm(github, claimed.keys)
		return claimed._tag
	})

describe("VcsWebhookDedupeService", () => {
	it.effect("accepts a delivery once and reports verbatim replays as duplicate", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const input = '{"action":"opened"}'
					assert.strictEqual(yield* accept(input), "fresh")
					assert.strictEqual(yield* accept(input), "duplicate")
					assert.strictEqual((yield* countRows(testDb))?.n, 1)
				}).pipe(Effect.provide(dedupeLayerFor(testDb)))
			}
			{
				// lets only one of two in-flight claims of the same delivery through
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const dedupe = yield* VcsWebhookDedupeService
					const input = '{"race":true}'
					const first = yield* dedupe.claim(github, input)
					assert.strictEqual(first._tag, "fresh")
					assert.strictEqual((yield* dedupe.claim(github, input))._tag, "duplicate")
					assert.strictEqual((yield* countRows(testDb))?.n, 1)
				}).pipe(Effect.provide(dedupeLayerFor(testDb)))
			}
			{
				// accepts a delivery again once its claim is released (failed enqueue, exhausted job)
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const dedupe = yield* VcsWebhookDedupeService
					const input = '{"forced":true}'
					const claimed = yield* dedupe.claim(github, input)
					if (claimed._tag !== "fresh") return assert.fail("first claim was not fresh")
					yield* dedupe.release(github, claimed.keys)
					assert.strictEqual((yield* countRows(testDb))?.n, 0)
					assert.strictEqual(yield* accept(input), "fresh")
					assert.strictEqual(yield* accept(input), "duplicate")
				}).pipe(Effect.provide(dedupeLayerFor(testDb)))
			}
		}),
	)

	it.effect("holds an unconfirmed claim only for the lease, a confirmed one for the TTL", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const dedupe = yield* VcsWebhookDedupeService
			const crashed = '{"crashed":true}'
			const confirmed = '{"confirmed":true}'
			assert.strictEqual((yield* dedupe.claim(github, crashed))._tag, "fresh")
			assert.strictEqual(yield* accept(confirmed), "fresh")
			yield* TestClock.adjust(VCS_WEBHOOK_CLAIM_LEASE_MS + 1)
			assert.strictEqual((yield* dedupe.claim(github, crashed))._tag, "fresh")
			assert.strictEqual((yield* dedupe.claim(github, confirmed))._tag, "duplicate")
		}).pipe(Effect.provide(dedupeLayerFor(testDb)))
	})

	it.live("ignores expired rows the sweep has not pruned yet", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const input = '{"expired":true}'
			const bodyKey = vcsWebhookDeliveryKey(input)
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

	it.live("prunes only expired delivery rows during retention sweep", () => {
		const testDb = freshDb()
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
		const testDb = freshDb()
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
