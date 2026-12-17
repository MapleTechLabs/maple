import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDeliverySends, AlertDestinations, ErrorNotificationDeliveries } from "@maple/db/tables"
import { Array as Arr, Clock, ConfigProvider, DateTime, Effect, Layer, Option, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { AlertValidationError } from "@maple/domain/http"
import { parseSecretKeyring, sealSecret } from "@maple/backend/platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend/platform/secret-slots"
import { makeErrorDatabaseExecute } from "@maple/backend/services/errors/error-persistence"
import { makeErrorNotificationOutbox } from "@maple/backend/services/errors/error-notification-outbox"
import { requestBodyText } from "@maple/backend/services/warehouse/warehouse-driver-test-support"
import { AlertDestinationId, ChatWorkspaceId, OrgId } from "@maple/domain/http"
import { Database, DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { EmailService } from "@maple/backend/platform/EmailService"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { LinearIssueTracker } from "./LinearIssueTracker"
import { NotificationDispatcher, type NotificationRequest } from "./NotificationDispatcher"

const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3476",
			MCP_PORT: "3477",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const emailStub: (typeof EmailService)["Service"] = {
	isConfigured: true,
	send: () => Effect.void,
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asDestinationId = Schema.decodeUnknownSync(AlertDestinationId)
const ORG = asOrgId("org_dispatcher_test")
const DESTINATION_ID = asDestinationId("00000000-0000-4000-8000-000000000001")

const request: NotificationRequest = {
	deliveryKey: "org_dispatcher_test:dest:delivery",
	ruleId: "rule_1",
	ruleName: "Checkout error rate",
	groupKey: null,
	signalType: "error_rate",
	severity: "critical",
	comparator: "gt",
	threshold: 0.05,
	eventType: "trigger",
	incidentId: null,
	incidentStatus: "open",
	dedupeKey: "org_dispatcher_test:rule_1",
	windowMinutes: 5,
	value: 0.08,
	sampleCount: 1200,
	linkUrl: "https://web.localhost/alerts",
	occurredAtMs: 1_710_000_000_000,
}

describe("NotificationDispatcher.dispatch", () => {
	it.effect("reports a destination-lookup failure as failed, not missing", () => {
		// A transient database error must keep the consumers' retry machinery in
		// play — "missing" is terminal to the escalation outbox and error
		// notification queue, which would silently drop the notification.
		const failingDb = Layer.succeed(Database, {
			execute: () => Effect.fail(new DatabaseError({ message: "connection reset", cause: null })),
		})
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
			Layer.provideMerge(failingDb),
			Layer.provideMerge(EnvTestLive),
			Layer.provide(testConfig()),
		)
		return Effect.gen(function* () {
			const dispatcher = yield* NotificationDispatcher
			const result = yield* dispatcher.dispatch(ORG, [DESTINATION_ID], request)

			assert.strictEqual(result.delivered, 0)
			assert.strictEqual(result.failed, 1)
			assert.strictEqual(result.destinations[0]?.status, "failed")
			assert.strictEqual(result.destinations[0]?.error, "destination_lookup_failed")
		}).pipe(Effect.provide(layer))
	})

	it.effect("still reports a genuinely absent destination as missing", () => {
		const testDb = createTestDb(createdDbs)
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
			Layer.provideMerge(testDb.layer),
			Layer.provideMerge(EnvTestLive),
			Layer.provide(testConfig()),
		)
		return Effect.gen(function* () {
			const dispatcher = yield* NotificationDispatcher
			const result = yield* dispatcher.dispatch(ORG, [DESTINATION_ID], request)

			assert.strictEqual(result.delivered, 0)
			// Missing is not a delivery failure: the row does not exist, so there
			// is nothing a retry could reach.
			assert.strictEqual(result.failed, 0)
			assert.strictEqual(result.destinations[0]?.status, "missing")
			assert.strictEqual(result.destinations[0]?.error, "destination_missing")
		}).pipe(Effect.provide(layer))
	})
})

describe("NotificationDispatcher behind the error notification outbox", () => {
	const sealError = (message: string) => new AlertValidationError({ message, details: [] })

	/** A webhook destination sealed with the key `testConfig` gives the dispatcher. */
	const seedWebhook = Effect.gen(function* () {
		const database = yield* Database
		const keyring = yield* parseSecretKeyring(
			{ primary: Buffer.alloc(32, 1).toString("base64"), decryptOnly: Option.none() },
			sealError,
		)
		const sealed = yield* sealSecret(
			keyring,
			alertDestinationSecretSlot,
			{ orgId: ORG, id: DESTINATION_ID },
			JSON.stringify({
				type: "webhook",
				url: "https://receiver.example.com/hook",
				signingSecret: null,
			}),
			sealError,
		)
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertDestinations).values({
					id: DESTINATION_ID,
					orgId: ORG,
					name: "Receiver",
					type: "webhook",
					enabled: true,
					configJson: { summary: "POST receiver.example.com", channelLabel: null },
					secretCiphertext: sealed.ciphertext,
					secretIv: sealed.iv,
					secretTag: sealed.tag,
					createdAt: now,
					updatedAt: now,
					createdBy: "test",
					updatedBy: "test",
				}),
			),
		)
	})

	it.effect("resends the first body under the same idempotency key after a lost response", () => {
		const testDb = createTestDb(createdDbs)
		/** Binds each key to its first body and refuses another, as an IETF Idempotency-Key receiver. */
		const bodies = new Map<string, string>()
		const attempts: Array<{ readonly key: string; readonly body: string }> = []
		const conflicts: Array<string> = []
		const receiver: typeof fetch = async (_input, init) => {
			const key = new Headers(init?.headers).get("idempotency-key") ?? ""
			const body = requestBodyText(init?.body)
			attempts.push({ key, body })
			const first = bodies.get(key)
			if (first !== undefined && first !== body) {
				conflicts.push(key)
				return new Response("key reused with another body", { status: 422 })
			}
			bodies.set(key, body)
			// The first attempt lands, but its answer never reaches Maple.
			return new Response(attempts.length === 1 ? "lost" : "ok", {
				status: attempts.length === 1 ? 503 : 200,
			})
		}
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
			Layer.provideMerge(testDb.layer),
			Layer.provideMerge(EnvTestLive),
			Layer.provide(testConfig()),
			Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, receiver)),
		)
		return Effect.gen(function* () {
			yield* seedWebhook
			const database = yield* Database
			const queuedAt = yield* Clock.currentTimeMillis
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationDeliveries).values({
						id: randomUUID(),
						orgId: ORG,
						destinationId: DESTINATION_ID,
						deliveryKey: "err:org_dispatcher_test:issue_1:open",
						payloadJson: {
							kind: "open",
							issueId: "issue_1",
							incidentId: "incident_1",
							serviceName: "checkout",
							exceptionType: "TypeError",
							severity: "critical",
							threshold: 1,
							count: 3,
						},
						status: "queued",
						attemptCount: 0,
						scheduledAt: queuedAt,
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
						attemptedAt: null,
						errorMessage: null,
						createdAt: queuedAt,
						updatedAt: queuedAt,
					}),
				),
			)
			const drain = makeErrorNotificationOutbox(
				makeErrorDatabaseExecute(database, "ErrorsService"),
				yield* NotificationDispatcher,
				(id) => `https://app.example.com/errors/issues/${id}`,
			)

			yield* drain()
			// Past the retry backoff, so the clock a send-time `sentAt` would read has moved on.
			yield* TestClock.adjust("5 minutes")
			yield* drain()

			assert.lengthOf(attempts, 2)
			assert.deepStrictEqual(conflicts, [])
			assert.strictEqual(attempts[1]?.key, attempts[0]?.key)
			assert.strictEqual(attempts[1]?.body, attempts[0]?.body)
			const sentAt: unknown = JSON.parse(attempts[0]?.body ?? "{}").sentAt
			assert.strictEqual(sentAt, DateTime.formatIso(DateTime.makeUnsafe(queuedAt)))
			const rows = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select()),
			)
			assert.strictEqual(rows[0]?.status, "success")
		}).pipe(Effect.provide(layer))
	})

	it.effect(
		"a retried notice whose send already landed is recorded from the send ledger, not resent",
		() => {
			const testDb = createTestDb(createdDbs)
			const keys: Array<string> = []
			const receiver: typeof fetch = async (_input, init) => {
				keys.push(new Headers(init?.headers).get("idempotency-key") ?? "")
				return new Response("ok", { status: 200 })
			}
			const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
				Layer.provide(ChatAlertPoster.layer),
				Layer.provide(LinearIssueTracker.layer),
				Layer.provide(Layer.succeed(EmailService, emailStub)),
				Layer.provide(FetchHttpClient.layer),
				Layer.provide(OrgProductService.fixed()),
				Layer.provideMerge(testDb.layer),
				Layer.provideMerge(EnvTestLive),
				Layer.provide(testConfig()),
				Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, receiver)),
			)
			return Effect.gen(function* () {
				yield* seedWebhook
				const dispatcher = yield* NotificationDispatcher
				const database = yield* Database
				// The caller's success write was lost after the first send, so it dispatches again.
				const first = yield* dispatcher.dispatch(ORG, [DESTINATION_ID], request)
				const retried = yield* dispatcher.dispatch(ORG, [DESTINATION_ID], request)
				const other = yield* dispatcher.dispatch(ORG, [DESTINATION_ID], {
					...request,
					deliveryKey: "org_dispatcher_test:dest:another",
				})

				assert.strictEqual(first.delivered, 1)
				assert.strictEqual(retried.delivered, 1)
				assert.strictEqual(other.delivered, 1)
				assert.lengthOf(keys, 2)
				const ledger = yield* database.execute((db) =>
					db.run(PG.from(AlertDeliverySends).select("deliveryKey", "responseCode")),
				)
				assert.sameMembers(
					Arr.map(ledger, (row) => row.deliveryKey),
					[request.deliveryKey, "org_dispatcher_test:dest:another"],
				)
				assert.isTrue(Arr.every(ledger, (row) => row.responseCode === 200))
			}).pipe(Effect.provide(layer))
		},
	)

	it.effect("a failed send writes no ledger row, so the retry sends it", () => {
		const testDb = createTestDb(createdDbs)
		let calls = 0
		const receiver: typeof fetch = async () => {
			calls += 1
			return new Response("busy", { status: calls === 1 ? 503 : 200 })
		}
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
			Layer.provideMerge(testDb.layer),
			Layer.provideMerge(EnvTestLive),
			Layer.provide(testConfig()),
			Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, receiver)),
		)
		return Effect.gen(function* () {
			yield* seedWebhook
			const dispatcher = yield* NotificationDispatcher
			const failed = yield* dispatcher.dispatch(ORG, [DESTINATION_ID], request)
			const retried = yield* dispatcher.dispatch(ORG, [DESTINATION_ID], request)

			assert.strictEqual(failed.failed, 1)
			assert.strictEqual(retried.delivered, 1)
			assert.strictEqual(calls, 2)
		}).pipe(Effect.provide(layer))
	})

	it.effect("counts a destination that sends nothing as skipped, and keeps no record of a send", () => {
		const testDb = createTestDb(createdDbs)
		const workspaceId = Schema.decodeSync(ChatWorkspaceId)("44444444-4444-4444-8444-444444444444")
		let posts = 0
		// A chat workspace with alert notifications switched off posts nothing.
		const poster = Layer.succeed(ChatAlertPoster, {
			post: () =>
				Effect.sync(() => {
					posts += 1
					return { connectorName: "Test Chat", messageId: null }
				}),
			postDirect: () => Effect.die("no person is paged here"),
			findChannel: () => Effect.die("no channel is looked up here"),
		})
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(poster),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
			Layer.provideMerge(testDb.layer),
			Layer.provideMerge(EnvTestLive),
			Layer.provide(testConfig()),
		)
		return Effect.gen(function* () {
			const database = yield* Database
			const keyring = yield* parseSecretKeyring(
				{ primary: Buffer.alloc(32, 1).toString("base64"), decryptOnly: Option.none() },
				sealError,
			)
			const sealed = yield* sealSecret(
				keyring,
				alertDestinationSecretSlot,
				{ orgId: ORG, id: DESTINATION_ID },
				JSON.stringify({ type: "chat", workspaceId, channelId: "C123", channelName: "alerts" }),
				sealError,
			)
			const now = yield* Clock.currentTimeMillis
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertDestinations).values({
						id: DESTINATION_ID,
						orgId: ORG,
						name: "Alerts channel",
						type: "chat",
						enabled: true,
						configJson: {
							summary: "Acme",
							channelLabel: "#alerts",
							chatConnector: "testchat",
							chatWorkspaceId: workspaceId,
						},
						secretCiphertext: sealed.ciphertext,
						secretIv: sealed.iv,
						secretTag: sealed.tag,
						createdAt: now,
						updatedAt: now,
						createdBy: "test",
						updatedBy: "test",
					}),
				),
			)
			const dispatcher = yield* NotificationDispatcher
			const first = yield* dispatcher.dispatch(ORG, [DESTINATION_ID], request)
			assert.deepInclude(first, { delivered: 1, failed: 0, skipped: 1 })
			assert.strictEqual(first.destinations[0]?.skipped, true)
			// Nothing was sent, so a second call asks the destination again instead of reading a ledger row.
			yield* dispatcher.dispatch(ORG, [DESTINATION_ID], request)
			assert.strictEqual(posts, 2)
			const ledger = yield* database.execute((db) => db.run(PG.from(AlertDeliverySends).select()))
			assert.deepStrictEqual(ledger, [])
		}).pipe(Effect.provide(layer))
	})
})
