import { assert, describe, it } from "@effect/vitest"
import {
	Array as Arr,
	Clock,
	ConfigProvider,
	Effect,
	Fiber,
	Layer,
	Option,
	Schema,
	String as Str,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDeliveryEvents, AlertDestinations, AlertIncidents, AlertSilences } from "@maple/db/tables"
import {
	AlertDestinationId,
	AlertIncidentId,
	AlertSilenceId,
	AlertValidationError,
	OrgId,
	UserId,
} from "@maple/domain/http"
import type { SmartAlertsEvidence } from "@maple/domain/smart-alerts-shadow"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { EmailService } from "@maple/backend-platform/EmailService"
import { Env } from "@maple/backend-platform/Env"
import { parseSecretKeyring, sealSecret } from "@maple/backend-platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend-platform/secret-slots"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { requestBodyText } from "@maple/backend-core/warehouse/warehouse-driver-test-support"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"

import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { AlertDestinationDelivery } from "@maple/backend-notifications/AlertDestinationDelivery"
import { ChatAlertPoster } from "@maple/backend-notifications/ChatAlertPoster"

import { LinearIssueTracker } from "@maple/backend-notifications/LinearIssueTracker"
import {
	NotificationDispatcher,
	type NotificationRequest,
} from "@maple/backend-notifications/NotificationDispatcher"
import {
	SMART_ALERTS_NOTIFY_LEASE_MS,
	SmartAlertsNotifier,
	evidenceSentence,
	smartAlertsNotification,
} from "./SmartAlertsNotifier"
import { AlertChatCardService } from "./AlertChatCardService"
import { makeWarehouseStubByContext } from "./alerts-service-test-support"
import { stubWarehouseRows } from "./alerts-warehouse-test-support"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import {
	WarehouseQueryService,
	type WarehouseQueryServiceApi,
} from "@maple/backend-core/warehouse/WarehouseQueryService"
import { SmartAlertsShadowService, type SmartAlertsShadowReportEvent } from "./SmartAlertsShadowService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_shadow")
const USER = Schema.decodeSync(UserId)("user_admin")
const asDestinationId = Schema.decodeSync(AlertDestinationId)
const PAGER = asDestinationId("00000000-0000-4000-8000-000000000001")
const CHANNEL = asDestinationId("00000000-0000-4000-8000-000000000002")

// 2026-12-17T00:00:00Z, on a minute boundary.
const NOW_MS = 1797465600000
const NOW = NOW_MS / 1000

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

interface Sent {
	readonly destinationIds: ReadonlyArray<string>
	readonly request: NotificationRequest
}

interface HarnessState {
	/** How many of a send's destinations refuse it; `"all"` for every one. */
	refusing: number | "all"
	/** The time a send finishes at, for a destination that is slow to answer. */
	sendEndsAtMs: number | null
	hanging: boolean
	/** Every destination answers that it sends nothing, as a chat workspace with alerts off does. */
	/** Every destination that did not refuse sends nothing (`true`), or this many of them. */
	skipping: boolean | number
	/** The id a chat destination answers with for the message it posted. */
	messageId: string | null
}

const NOTHING = { sent: 0, failed: 0, expired: 0 }

/** What a card is made from besides the decision itself. */
const cardLayer = (warehouse: WarehouseQueryServiceApi) =>
	Layer.mergeAll(OrgProductService.fixed(), Layer.succeed(WarehouseQueryService, warehouse))

/** The notifier over a dispatcher that records each send and answers as `state` says. */
const makeHarness = (warehouse: WarehouseQueryServiceApi = makeWarehouseStubByContext({})) => {
	const sent: Sent[] = []
	const state: HarnessState = {
		refusing: 0,
		sendEndsAtMs: null,
		hanging: false,
		skipping: false,
		messageId: null,
	}
	const dispatcher = Layer.succeed(NotificationDispatcher, {
		dispatch: (_orgId, destinationIds, request) =>
			Effect.gen(function* () {
				sent.push({ destinationIds: [...destinationIds], request })
				if (state.hanging) return yield* Effect.never
				if (state.sendEndsAtMs !== null) yield* TestClock.setTime(state.sendEndsAtMs)
				const failed = state.refusing === "all" ? destinationIds.length : state.refusing
				return {
					delivered: destinationIds.length - failed,
					failed,
					...(state.skipping === false
						? undefined
						: {
								skipped:
									state.skipping === true ? destinationIds.length - failed : state.skipping,
							}),
					destinations:
						state.messageId === null
							? []
							: Arr.map(destinationIds, (destinationId) => ({
									destinationId,
									destinationType: "chat" as const,
									destinationName: "#alerts",
									status: "delivered" as const,
									error: null,
									providerReference: state.messageId,
								})),
				}
			}),
	})
	const base = Layer.mergeAll(freshDb().layer, Env.layer.pipe(Layer.provideMerge(testConfig())))
	const services = SmartAlertsShadowService.layer.pipe(Layer.provideMerge(base))
	const layer = Layer.effect(SmartAlertsNotifier, SmartAlertsNotifier.make).pipe(
		Layer.provide(Layer.mergeAll(dispatcher, cardLayer(warehouse))),
		Layer.provideMerge(services),
	)
	return { sent, state, layer }
}

const addDestination = (id: AlertDestinationId, name: string, enabled = true) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertDestinations).values({
					id,
					orgId: ORG,
					name,
					type: "webhook",
					enabled,
					configJson: { url: "https://example.test/hook" },
					secretCiphertext: "test",
					secretIv: "test",
					secretTag: "test",
					createdAt: now,
					updatedAt: now,
					createdBy: "user_test",
					updatedBy: "user_test",
				}),
			),
		)
	})

const EVENTS: ReadonlyArray<SmartAlertsShadowReportEvent> = [
	{ minute: NOW - 300, decision: "page", service: "checkout-api", reason: "severe_errors, http_5xx" },
	{ minute: NOW - 240, decision: "update", service: "checkout-api", reason: "request_errors" },
	{ minute: NOW - 240, decision: "warn", service: "maple-ingest", reason: "latency" },
	{ minute: NOW - 180, decision: "held", service: "maple-ingest", reason: "service_cooldown" },
]

const reportEvents = (events: ReadonlyArray<SmartAlertsShadowReportEvent> = EVENTS) =>
	Effect.flatMap(SmartAlertsShadowService, (shadow) =>
		shadow.recordReport(ORG, {
			through: NOW - 120,
			warmupMinutes: 120,
			version: "25.0.0-shadow.1",
			events,
		}),
	)

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const notifiedKinds = Effect.gen(function* () {
	const shadow = yield* SmartAlertsShadowService
	const rows = yield* shadow.listDecisions(ORG, { limit: 50, offset: 0 })
	return Arr.sort(
		Arr.flatMap(rows, (row) => (row.notifiedAtMs === null ? [] : [row.decision])),
		byText,
	)
})

/** The sends so far by name: a pass sends several decisions at once, in no fixed order. */
const sentNames = (sent: ReadonlyArray<Sent>) =>
	Arr.sort(
		Arr.map(sent, (call) => call.request.ruleName),
		byText,
	)

/** Waits in real time, for work the test clock does not drive. */
const until = (ready: () => boolean): Effect.Effect<void> =>
	Effect.suspend(() =>
		ready()
			? Effect.void
			: Effect.flatMap(
					Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5))),
					() => until(ready),
				),
	)

describe("SmartAlertsNotifier", () => {
	it.effect("sends nothing and stamps nothing while the org has no destination", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.deepStrictEqual(sent, [])
			assert.deepStrictEqual(yield* notifiedKinds, [])
		}).pipe(Effect.provide(layer))
	})

	it.effect("takes a page ahead of an update of the same minute when a pass is full", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents([
				...Arr.makeBy(9, (index) => ({
					minute: NOW - 600,
					decision: "page" as const,
					service: `service-${index}`,
					reason: "severe_errors",
				})),
				{ minute: NOW - 300, decision: "update", service: "checkout-api", reason: "request_errors" },
				{ minute: NOW - 300, decision: "page", service: "checkout-api", reason: "severe_errors" },
			])
			const notifier = yield* SmartAlertsNotifier
			// The tenth decision picks the service, and the pass then takes both of its decisions.
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 11 })
			const names = Arr.map(sent, ({ request }) => request.ruleName)
			const pageAt = names.indexOf("Maple AI Alerts page for checkout-api")
			assert.isTrue(pageAt >= 0 && pageAt < names.indexOf("Maple AI Alerts update for checkout-api"))
		}).pipe(Effect.provide(layer))
	})

	it.effect("holds an update back behind a part-sent page that a full batch left out", () => {
		const { sent, state, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			yield* addDestination(CHANNEL, "Channel")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [PAGER, CHANNEL],
				warningDestinationIds: [],
			})
			yield* reportEvents([
				{ minute: NOW - 600, decision: "page", service: "checkout-api", reason: "severe_errors" },
			])
			const notifier = yield* SmartAlertsNotifier
			state.refusing = 1
			yield* notifier.notifyPending(ORG)
			state.refusing = 0
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			// Ten unsent decisions fill the batch, so the part-sent page is not among those it picks.
			yield* reportEvents([
				{ minute: NOW - 540, decision: "update", service: "checkout-api", reason: "request_errors" },
				...Arr.makeBy(9, (index) => ({
					minute: NOW - 300,
					decision: "page" as const,
					service: `service-${index}`,
					reason: "severe_errors",
				})),
			])
			state.hanging = true
			const slow = yield* Effect.forkChild(notifier.notifyPending(ORG))
			yield* until(() => sent.length === 4)
			assert.strictEqual(sent[1]?.request.ruleName, "Maple AI Alerts page for checkout-api")
			// The page's retry is in flight: a second pass must not send its update past it.
			state.hanging = false
			yield* notifier.notifyPending(ORG)
			assert.notInclude(sentNames(sent), "Maple AI Alerts update for checkout-api")
			yield* TestClock.adjust("20 seconds")
			yield* Fiber.join(slow)
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			const before = sent.length
			yield* notifier.notifyPending(ORG)
			const names = Arr.map(Arr.drop(sent, before), ({ request }) => request.ruleName)
			const pageAt = names.indexOf("Maple AI Alerts page for checkout-api")
			assert.isTrue(pageAt >= 0 && pageAt < names.indexOf("Maple AI Alerts update for checkout-api"))
		}).pipe(Effect.provide(layer))
	})

	it("builds keys that are short, plain ASCII and free of the org's own text", () => {
		{
			const base = "https://app.maple.test"
			const minute = NOW_MS - 300000
			const hostile = {
				minute,
				service: `checkout\r\nx-injected: 1 ${Str.repeat(190)("é")}`,
				reason: "a:b",
			}
			const request = smartAlertsNotification(ORG, hostile, "page", minute, base)
			Arr.forEach([request.deliveryKey, request.dedupeKey], (key) => {
				assert.match(key, /^[0-9A-Za-z:_-]+$/u)
				assert.isBelow(key.length, 120)
				assert.notInclude(key, "checkout")
			})
			// Text that would run together when joined still gives different keys.
			const left = smartAlertsNotification(
				ORG,
				{ minute, service: "a", reason: "b:c" },
				"page",
				minute,
				base,
			)
			const right = smartAlertsNotification(
				ORG,
				{ minute, service: "a:b", reason: "c" },
				"page",
				minute,
				base,
			)
			assert.notStrictEqual(left.deliveryKey, right.deliveryKey)
		}
		{
			// says how far off the service was when the worker sent evidence
			const evidence: SmartAlertsEvidence = {
				metric: "p95 latency",
				value: 1840,
				sampleCount: 120,
				unit: "ms",
				baseline: 560,
				windowMinutes: 5,
				target: "GET /sync",
			}
			const row = {
				minute: NOW_MS - 300000,
				service: "maple-vcs-sync",
				reason: "latency",
				evidenceJson: evidence,
			}
			const base = "https://app.maple.test"
			assert.strictEqual(
				smartAlertsNotification(ORG, row, "warn", row.minute, base).detail,
				"P95 latency was 1,840ms on GET /sync over 5m across 120 samples, 3.3x its 560ms baseline.",
			)
			assert.strictEqual(
				evidenceSentence({ metric: "error rate", value: 0.042, unit: "ratio", baseline: 0 }),
				"Error rate was 4.2%, against a 0% baseline.",
			)
			assert.strictEqual(
				evidenceSentence({
					metric: "request rate",
					value: 0,
					unit: "per_minute",
					baseline: 1098,
					windowMinutes: 5,
				}),
				"Request rate was 0 rpm over 5m, against a 1,098 rpm baseline.",
			)
			assert.strictEqual(
				evidenceSentence({ metric: "throughput", value: 1200, unit: "per_minute" }),
				"Throughput was 1,200 rpm.",
			)
			// No evidence: the reason code stays the sentence.
			assert.strictEqual(
				smartAlertsNotification(ORG, { ...row, evidenceJson: null }, "warn", row.minute, base).detail,
				"Latency.",
			)
		}
	})

	it.effect("respects active silences, holds updates when acknowledged, and logs delivery events", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [PAGER],
				warningDestinationIds: [],
			})
			const database = yield* Database
			// Active silence covering checkout-api prevents dispatch and records a silenced delivery event.
			const silenceId = Schema.decodeSync(AlertSilenceId)("11111111-1111-4111-8111-111111111111")
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertSilences).values({
						id: silenceId,
						orgId: ORG,
						reason: "Deploy maintenance",
						matchersJson: { services: ["checkout-api"] },
						startsAt: NOW_MS - 60_000,
						endsAt: NOW_MS + 600_000,
						maintenanceWindowId: null,
						createdBy: USER,
						updatedBy: USER,
						createdAt: NOW_MS,
						updatedAt: NOW_MS,
					}),
				),
			)
			yield* reportEvents([
				{ minute: NOW - 180, decision: "page", service: "checkout-api", reason: "severe_errors" },
				{ minute: NOW - 180, decision: "page", service: "billing-api", reason: "severe_errors" },
			])
			const notifier = yield* SmartAlertsNotifier
			const firstPass = yield* notifier.notifyPending(ORG)
			assert.deepStrictEqual(firstPass, { sent: 1, failed: 0, expired: 0 })
			assert.strictEqual(sent.length, 1)
			assert.strictEqual(sent[0]?.request.groupKey, "billing-api")
			assert.isNotNull(sent[0]?.request.incidentId)
			assert.include(sent[0]?.request.linkUrl ?? "", "/alerts/incidents/")

			const deliveries = yield* database.execute((db) =>
				db.run(
					PG.from(AlertDeliveryEvents)
						.select("status", "silenceId", "incidentId")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.isTrue(Arr.some(deliveries, (d) => d.status === "silenced" && d.silenceId === silenceId))
			assert.isTrue(Arr.some(deliveries, (d) => d.status === "success" && d.incidentId !== null))

			// Acknowledge billing-api incident: a follow-up update is held without sending.
			yield* database.execute((db) =>
				db.run(
					PG.update(AlertIncidents)
						.set({
							acknowledgedAt: NOW_MS,
							acknowledgedByUserId: USER,
							acknowledgedByName: "Admin",
							acknowledgedVia: "web",
						})
						.where(($) => [$.orgId.eq(ORG), $.groupKey.eq("billing-api")]),
				),
			)
			yield* reportEvents([
				{ minute: NOW - 120, decision: "update", service: "billing-api", reason: "still_failing" },
			])
			const secondPass = yield* notifier.notifyPending(ORG)
			assert.deepStrictEqual(secondPass, NOTHING)
			assert.strictEqual(sent.length, 1)
		}).pipe(Effect.provide(layer))
	})
})

describe("the card a chat gets", () => {
	const evidence: SmartAlertsEvidence = {
		metric: "database p90 latency",
		signal: "database_latency",
		value: 1031,
		unit: "ms",
		baseline: 85.5,
		windowMinutes: 1,
		sampleCount: 734,
	}
	const sendOne = Effect.gen(function* () {
		yield* TestClock.setTime(NOW_MS)
		yield* addDestination(CHANNEL, "#alerts")
		const shadow = yield* SmartAlertsShadowService
		yield* shadow.saveSettings(ORG, USER, {
			pageDestinationIds: [CHANNEL],
			warningDestinationIds: [],
		})
		yield* reportEvents([
			{ minute: NOW - 180, decision: "page", service: "checkout-api", reason: "database", evidence },
		])
		return yield* SmartAlertsNotifier
	})

	it.effect("is redrawn as it was posted once someone acknowledges the incident", () => {
		const { sent, state, layer } = makeHarness(
			makeWarehouseStubByContext({
				smartAlertContributors: [
					{
						name: "SELECT orders",
						blamed: 0,
						calls: 312,
						failures: 0,
						slowCalls: 300,
						p90Ms: 1240,
						usualP90Ms: 91,
						usualCalls: 5000,
					},
				],
			}),
		)
		state.messageId = "message-1"
		return Effect.gen(function* () {
			const notifier = yield* sendOne
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 1, failed: 0, expired: 0 })
			const { card, incidentId, linkUrl } = sent[0]?.request ?? {}
			assert.include(card?.title ?? "", "checkout-api: database 12x slower than usual")
			assert.isTrue(Arr.some(card?.fields ?? [], (field) => Str.includes("SELECT orders")(field.value)))

			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(AlertIncidents)
						.set({
							acknowledgedAt: NOW_MS,
							acknowledgedByUserId: USER,
							acknowledgedByName: "Admin",
							acknowledgedVia: "discord",
						})
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			const cards = yield* AlertChatCardService
			const redrawn = yield* cards.cardForMessage(
				ORG,
				Schema.decodeSync(AlertIncidentId)(incidentId ?? ""),
				"message-1",
			)
			const block = Option.getOrThrow(redrawn)[0]
			if (block?.kind !== "alert") throw new Error("expected an alert card")
			assert.strictEqual(block.title, card?.title)
			assert.strictEqual(block.summary, card?.summary)
			assert.deepStrictEqual(block.fields, card?.fields)
			assert.strictEqual(block.links[0]?.url, linkUrl)
			assert.strictEqual(block.acknowledge?.acknowledgedBy, "Admin")
		}).pipe(Effect.provide(AlertChatCardService.layer.pipe(Layer.provideMerge(layer))))
	})

	it.effect("goes out without its details when the warehouse does not answer in time", () => {
		const hanging = makeWarehouseServiceStub({ ...stubWarehouseRows(() => Effect.never) })
		const { sent, layer } = makeHarness(hanging)
		return Effect.gen(function* () {
			const notifier = yield* sendOne
			const pass = yield* Effect.forkChild(notifier.notifyPending(ORG))
			// The reads only start once the decision is claimed in the database.
			yield* Effect.repeat(
				Effect.andThen(
					Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve))),
					TestClock.adjust("100 millis"),
				),
				{ until: () => sent.length > 0, times: 2000 },
			)
			assert.deepStrictEqual(yield* Fiber.join(pass), { sent: 1, failed: 0, expired: 0 })
			assert.deepStrictEqual(
				Arr.map(sent[0]?.request.card?.fields ?? [], (field) => field.label),
				["Severity"],
			)
			assert.include(sent[0]?.request.card?.summary ?? "", "1,031ms")
		}).pipe(Effect.provide(layer))
	})
})

describe("SmartAlertsNotifier through the real dispatcher", () => {
	const GOOD_URL = "https://good.example.com/hook"
	const BAD_URL = "https://bad.example.com/hook"
	const sealError = (message: string) => new AlertValidationError({ message, details: [] })

	/** A webhook destination sealed with the key `testConfig` gives the dispatcher. */
	const seedWebhook = (id: AlertDestinationId, url: string) =>
		Effect.gen(function* () {
			const database = yield* Database
			const keyring = yield* parseSecretKeyring(
				{ primary: Buffer.alloc(32, 1).toString("base64"), decryptOnly: Option.none() },
				sealError,
			)
			const sealed = yield* sealSecret(
				keyring,
				alertDestinationSecretSlot,
				{ orgId: ORG, id },
				JSON.stringify({ type: "webhook", url, signingSecret: null }),
				sealError,
			)
			const now = yield* Clock.currentTimeMillis
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertDestinations).values({
						id,
						orgId: ORG,
						name: url,
						type: "webhook",
						enabled: true,
						configJson: { summary: `POST ${url}`, channelLabel: null },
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

	it.effect(
		"delivers a decision with a hostile service name, and retries only the destination that refused",
		() => {
			const received: Array<{ readonly url: string; readonly key: string; readonly body: string }> = []
			const receiver: typeof fetch = async (input, init) => {
				const url = input instanceof Request ? input.url : String(input)
				received.push({
					url,
					key: new Headers(init?.headers).get("x-maple-delivery-key") ?? "",
					body: requestBodyText(init?.body),
				})
				return new Response("", { status: url === GOOD_URL ? 200 : 500 })
			}
			const base = Layer.mergeAll(freshDb().layer, EnvTestLive)
			const delivery = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
				Layer.provide(ChatAlertPoster.layer),
				Layer.provide(LinearIssueTracker.layer),
				Layer.provide(Layer.succeed(EmailService, { isConfigured: true, send: () => Effect.void })),
				Layer.provide(FetchHttpClient.layer),
				Layer.provide(OrgProductService.fixed()),
				Layer.provide(Layer.succeed(FetchHttpClient.Fetch, receiver)),
			)
			const dispatcher = Layer.effect(NotificationDispatcher, NotificationDispatcher.make).pipe(
				Layer.provide(delivery),
			)
			const layer = Layer.effect(SmartAlertsNotifier, SmartAlertsNotifier.make).pipe(
				Layer.provide(Layer.mergeAll(dispatcher, cardLayer(makeWarehouseStubByContext({})))),
				Layer.provideMerge(SmartAlertsShadowService.layer),
				Layer.provideMerge(base),
				Layer.provide(testConfig()),
			)
			const service = "checkout\r\nx-injected: 1 ünïcode:svc"
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				yield* seedWebhook(PAGER, GOOD_URL)
				yield* seedWebhook(CHANNEL, BAD_URL)
				const shadow = yield* SmartAlertsShadowService
				yield* shadow.saveSettings(ORG, USER, {
					pageDestinationIds: [PAGER, CHANNEL],
					warningDestinationIds: [],
				})
				yield* reportEvents([
					{ minute: NOW - 300, decision: "page", service, reason: "severe_errors" },
				])
				const notifier = yield* SmartAlertsNotifier
				assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 1, failed: 1, expired: 0 })
				const goodCalls = () => Arr.filter(received, (call) => call.url === GOOD_URL)
				const good = goodCalls()
				assert.strictEqual(good.length, 1)
				assert.match(good[0]?.key ?? "", /^[0-9A-Za-z:_-]+$/u)
				const body: unknown = JSON.parse(good[0]?.body ?? "{}")
				assert.deepInclude(body, { detail: "Severe errors.", eventType: "trigger" })
				assert.include(good[0]?.body ?? "", "Maple AI Alerts page for checkout")
				// Stamped once one took it. The next pass tries the other again and repeats nothing to the first.
				assert.deepStrictEqual(yield* notifiedKinds, ["page"])
				const attempts = received.length
				yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
				assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, failed: 1 })
				assert.isAbove(received.length, attempts)
				assert.strictEqual(goodCalls().length, 1)
			}).pipe(Effect.provide(layer))
		},
	)
})
