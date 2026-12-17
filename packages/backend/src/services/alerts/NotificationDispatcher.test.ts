import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDeliverySends, AlertDestinations, ErrorNotificationDeliveries } from "@maple/db/tables"
import {
	Array as Arr,
	Clock,
	ConfigProvider,
	DateTime,
	Effect,
	Layer,
	Option,
	Schema,
	String as Str,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { AlertValidationError } from "@maple/domain/http"
import { parseSecretKeyring, sealSecret } from "@maple/backend/platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend/platform/secret-slots"
import { makeErrorDatabaseExecute } from "@maple/backend/services/errors/error-persistence"
import { makeErrorNotificationOutbox } from "@maple/backend/services/errors/error-notification-outbox"
import { requestBodyText } from "@maple/backend/services/warehouse/warehouse-driver-test-support"
import { AlertDestinationId, ChatWorkspaceId, OrgId } from "@maple/domain/http"
import { ProductId } from "@maple/domain/product"
import { Database, DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { EmailSender } from "@maple/backend/platform/bindings"
import { EmailService } from "@maple/backend/platform/EmailService"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AlertDestinationDelivery } from "./AlertDestinationDelivery"
import { AlertRuntime } from "./AlertRuntime"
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
		const delivery = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
		)
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(delivery),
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
		const delivery = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
		)
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(delivery),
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
		const delivery = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
		)
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(delivery),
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
			const delivery = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
				Layer.provide(ChatAlertPoster.layer),
				Layer.provide(LinearIssueTracker.layer),
				Layer.provide(Layer.succeed(EmailService, emailStub)),
				Layer.provide(FetchHttpClient.layer),
				Layer.provide(OrgProductService.fixed()),
			)
			const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
				Layer.provide(delivery),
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
		const delivery = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
		)
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(delivery),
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
		const delivery = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
			Layer.provide(poster),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(Layer.succeed(EmailService, emailStub)),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed()),
		)
		const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
			Layer.provide(delivery),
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

	it.effect(
		"rebases links onto the org product, keeps chatUrl equal to linkUrl, and brands email deliveries",
		() => {
			const testDb = createTestDb(createdDbs)
			const webhookId = asDestinationId("00000000-0000-4000-8000-000000000011")
			const pagerDutyId = asDestinationId("00000000-0000-4000-8000-000000000012")
			const emailId = asDestinationId("00000000-0000-4000-8000-000000000013")
			const productBaseUrl = "https://console.acme-cloud.example"
			const productId = Schema.decodeSync(ProductId)("acme")
			const WebhookLinksSchema = Schema.fromJsonString(
				Schema.Struct({ linkUrl: Schema.String, chatUrl: Schema.String }),
			)
			const PagerDutyLinksSchema = Schema.fromJsonString(
				Schema.Struct({
					payload: Schema.Struct({
						custom_details: Schema.Struct({ linkUrl: Schema.String, chatUrl: Schema.String }),
					}),
					links: Schema.Array(Schema.Struct({ href: Schema.String, text: Schema.String })),
				}),
			)
			const httpBodies: Array<{ readonly url: string; readonly body: string }> = []
			const receiver: typeof fetch = async (input, init) => {
				const url = input instanceof Request ? input.url : String(input)
				httpBodies.push({
					url,
					body: requestBodyText(init?.body),
				})
				return new Response(JSON.stringify({ status: "success", dedup_key: "k" }), { status: 202 })
			}
			const sentEmails: Array<{
				readonly to: string
				readonly subject: string
				readonly html: string
				readonly fromName: string | undefined
			}> = []
			const delivery = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
				Layer.provide(ChatAlertPoster.layer),
				Layer.provide(LinearIssueTracker.layer),
				Layer.provide(
					Layer.succeed(EmailService, {
						isConfigured: true,
						send: (to, subject, html, options) =>
							Effect.sync(() => {
								sentEmails.push({ to, subject, html, fromName: options?.fromName })
							}),
					}),
				),
				Layer.provide(FetchHttpClient.layer),
				Layer.provide(
					OrgProductService.fixed({
						productId,
						name: "Acme Cloud",
						baseUrl: productBaseUrl,
						fromName: "Acme Cloud Alerts",
						emailMarkUrl: "https://cdn.acme-cloud.example/mark.png",
					}),
				),
			)
			const layer = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
				Layer.provide(delivery),
				Layer.provideMerge(testDb.layer),
				Layer.provideMerge(EnvTestLive),
				Layer.provide(testConfig()),
				Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, receiver)),
			)
			return Effect.gen(function* () {
				const database = yield* Database
				const keyring = yield* parseSecretKeyring(
					{ primary: Buffer.alloc(32, 1).toString("base64"), decryptOnly: Option.none() },
					sealError,
				)
				const now = yield* Clock.currentTimeMillis
				const seed = (
					id: typeof webhookId,
					name: string,
					type: string,
					publicConfig: Record<string, unknown>,
					secretConfig: unknown,
				) =>
					Effect.gen(function* () {
						const sealed = yield* sealSecret(
							keyring,
							alertDestinationSecretSlot,
							{ orgId: ORG, id },
							JSON.stringify(secretConfig),
							sealError,
						)
						yield* database.execute((db) =>
							db.run(
								PG.insertInto(AlertDestinations).values({
									id,
									orgId: ORG,
									name,
									type,
									enabled: true,
									configJson: publicConfig,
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
				yield* seed(
					webhookId,
					"Webhook",
					"webhook",
					{ summary: "POST receiver.example.com", channelLabel: null },
					{ type: "webhook", url: "https://receiver.example.com/hook", signingSecret: null },
				)
				yield* seed(
					pagerDutyId,
					"PagerDuty",
					"pagerduty",
					{ summary: "PagerDuty", channelLabel: null },
					{ type: "pagerduty", integrationKey: Str.repeat(32)("b") },
				)
				yield* seed(
					emailId,
					"Email",
					"email",
					{ summary: "ops@acme.test", channelLabel: null },
					{ type: "email", members: [{ userId: "user_1", email: "ops@acme.test", name: "Ops" }] },
				)

				const dispatcher = yield* NotificationDispatcher
				const result = yield* dispatcher.dispatch(ORG, [webhookId, pagerDutyId, emailId], {
					...request,
					linkUrl: "http://127.0.0.1:3471/errors/issues/issue_42",
				})
				assert.strictEqual(result.delivered, 3)
				assert.strictEqual(result.failed, 0)

				const expectedUrl = `${productBaseUrl}/errors/issues/issue_42`
				const webhookBody = Arr.findFirst(httpBodies, (entry) =>
					Str.includes("receiver.example.com")(entry.url),
				)
				if (Option.isNone(webhookBody)) assert.fail("expected webhook request")
				const webhookPayload = Schema.decodeSync(WebhookLinksSchema)(webhookBody.value.body)
				assert.strictEqual(webhookPayload.linkUrl, expectedUrl)
				assert.strictEqual(webhookPayload.chatUrl, expectedUrl)

				const pdBody = Arr.findFirst(httpBodies, (entry) => Str.includes("pagerduty.com")(entry.url))
				if (Option.isNone(pdBody)) assert.fail("expected pagerduty request")
				const pd = Schema.decodeSync(PagerDutyLinksSchema)(pdBody.value.body)
				assert.strictEqual(pd.payload.custom_details.linkUrl, expectedUrl)
				assert.strictEqual(pd.payload.custom_details.chatUrl, expectedUrl)
				assert.strictEqual(pd.links[0]?.text, "Open in Acme Cloud")

				assert.lengthOf(sentEmails, 1)
				assert.strictEqual(sentEmails[0]?.fromName, "Acme Cloud Alerts")
				assert.include(sentEmails[0]?.html ?? "", expectedUrl)
				assert.include(sentEmails[0]?.html ?? "", "Acme Cloud")
			}).pipe(Effect.provide(layer))
		},
	)

	it.live(
		"isolates hydration failures to per-destination failed rows and honors AlertRuntime timeout overrides via NotificationDispatcher.layer",
		() => {
			const testDb = createTestDb(createdDbs)
			const badDecryptId = asDestinationId("00000000-0000-4000-8000-000000000021")
			const badConfigId = asDestinationId("00000000-0000-4000-8000-000000000022")
			const slowWebhookId = asDestinationId("00000000-0000-4000-8000-000000000023")
			const slowFetch: typeof fetch = (_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(new DOMException("Aborted", "AbortError"))
					})
				})
			const shortRuntime = Layer.succeed(AlertRuntime, {
				now: Clock.currentTimeMillis,
				makeUuid: () => "00000000-0000-4000-8000-000000000099",
				deliveryTimeoutMs: () => 25,
				schedulerTickBudgetMs: () => 25_000,
				schedulerEvalTimeoutMs: () => 15_000,
				schedulerSpreadMs: () => 0,
			})
			const layer = NotificationDispatcher.layer.pipe(
				Layer.provide(FetchHttpClient.layer),
				Layer.provide(EmailSender.none),
				Layer.provideMerge(testDb.layer),
				Layer.provideMerge(EnvTestLive),
				Layer.provide(testConfig()),
				Layer.provide(shortRuntime),
				Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, slowFetch)),
			)
			return Effect.gen(function* () {
				const database = yield* Database
				const keyring = yield* parseSecretKeyring(
					{ primary: Buffer.alloc(32, 1).toString("base64"), decryptOnly: Option.none() },
					sealError,
				)
				const now = yield* Clock.currentTimeMillis
				const sealedSlow = yield* sealSecret(
					keyring,
					alertDestinationSecretSlot,
					{ orgId: ORG, id: slowWebhookId },
					JSON.stringify({
						type: "webhook",
						url: "https://93.184.216.34/slow",
						signingSecret: null,
					}),
					sealError,
				)
				const sealedBadConfig = yield* sealSecret(
					keyring,
					alertDestinationSecretSlot,
					{ orgId: ORG, id: badConfigId },
					JSON.stringify({
						type: "webhook",
						url: "https://receiver.example.com/hook",
						signingSecret: null,
					}),
					sealError,
				)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(AlertDestinations).values([
							{
								id: badDecryptId,
								orgId: ORG,
								name: "Bad decrypt",
								type: "webhook",
								enabled: true,
								configJson: { summary: "POST receiver.example.com", channelLabel: null },
								secretCiphertext: "not-valid-ciphertext",
								secretIv: sealedSlow.iv,
								secretTag: sealedSlow.tag,
								createdAt: now,
								updatedAt: now,
								createdBy: "test",
								updatedBy: "test",
							},
							{
								id: badConfigId,
								orgId: ORG,
								name: "Bad config",
								type: "webhook",
								enabled: true,
								configJson: { missingSummary: true },
								secretCiphertext: sealedBadConfig.ciphertext,
								secretIv: sealedBadConfig.iv,
								secretTag: sealedBadConfig.tag,
								createdAt: now,
								updatedAt: now,
								createdBy: "test",
								updatedBy: "test",
							},
							{
								id: slowWebhookId,
								orgId: ORG,
								name: "Slow webhook",
								type: "webhook",
								enabled: true,
								configJson: { summary: "POST 93.184.216.34", channelLabel: null },
								secretCiphertext: sealedSlow.ciphertext,
								secretIv: sealedSlow.iv,
								secretTag: sealedSlow.tag,
								createdAt: now,
								updatedAt: now,
								createdBy: "test",
								updatedBy: "test",
							},
						]),
					),
				)

				const dispatcher = yield* NotificationDispatcher
				const result = yield* dispatcher.dispatch(
					ORG,
					[badDecryptId, badConfigId, slowWebhookId],
					request,
				)
				assert.strictEqual(result.delivered, 0)
				assert.strictEqual(result.failed, 3)
				assert.strictEqual(result.destinations[0]?.status, "failed")
				assert.strictEqual(result.destinations[0]?.error, "Failed to decrypt destination secret")
				assert.strictEqual(result.destinations[1]?.status, "failed")
				assert.strictEqual(result.destinations[1]?.error, "Stored destination config is invalid")
				assert.strictEqual(result.destinations[2]?.status, "failed")
				assert.include(result.destinations[2]?.error ?? "", "25ms")
			}).pipe(Effect.provide(layer))
		},
	)
})
