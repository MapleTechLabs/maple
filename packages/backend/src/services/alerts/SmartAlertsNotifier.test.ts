import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Clock, ConfigProvider, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, SmartAlertsShadowDecisions } from "@maple/db/tables"
import { AlertDestinationId, OrgId, UserId } from "@maple/domain/http"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { buildChatAlertBlocks } from "./delivery/transports/chat"
import { NotificationDispatcher, type NotificationRequest } from "./NotificationDispatcher"
import {
	SMART_ALERTS_NOTIFY_BUDGET_MS,
	SMART_ALERTS_NOTIFY_WINDOW_MS,
	SmartAlertsNotifier,
	smartAlertsNotification,
} from "./SmartAlertsNotifier"
import { SmartAlertsShadowService, type SmartAlertsShadowReportEvent } from "./SmartAlertsShadowService"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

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

/** The notifier over a dispatcher that records each send and refuses while `refusing` is set. */
const makeHarness = () => {
	const sent: Sent[] = []
	const state = { refusing: false, sendTakesMs: 0 }
	const dispatcher = Layer.succeed(NotificationDispatcher, {
		dispatch: (_orgId, destinationIds, request) =>
			Effect.gen(function* () {
				sent.push({ destinationIds: [...destinationIds], request })
				yield* TestClock.adjust(state.sendTakesMs)
				return {
					delivered: state.refusing ? 0 : destinationIds.length,
					failed: state.refusing ? destinationIds.length : 0,
					destinations: [],
				}
			}),
	})
	const base = Layer.mergeAll(createTestDb(trackedDbs).layer, Env.layer.pipe(Layer.provide(testConfig())))
	const services = SmartAlertsShadowService.layer.pipe(Layer.provideMerge(base))
	const layer = Layer.effect(SmartAlertsNotifier, SmartAlertsNotifier.make).pipe(
		Layer.provide(dispatcher),
		Layer.provideMerge(services),
	)
	return { sent, state, layer }
}

const addDestination = (id: AlertDestinationId, name: string) =>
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
					enabled: true,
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

const notifiedKinds = Effect.gen(function* () {
	const shadow = yield* SmartAlertsShadowService
	const rows = yield* shadow.listDecisions(ORG, { limit: 50, offset: 0 })
	return Arr.sort(
		Arr.flatMap(rows, (row) => (row.notifiedAtMs === null ? [] : [row.decision])),
		(a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0),
	)
})

describe("SmartAlertsNotifier", () => {
	it.effect("sends nothing and stamps nothing while the org has no destination", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 0, failed: 0 })
			assert.deepStrictEqual(sent, [])
			assert.deepStrictEqual(yield* notifiedKinds, [])
		}).pipe(Effect.provide(layer))
	})

	it.effect("sends pages and updates to the page destinations, warnings to theirs, once", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			yield* addDestination(CHANNEL, "Channel")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [PAGER, CHANNEL],
				warningDestinationIds: [CHANNEL],
			})
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 3, failed: 0 })
			assert.deepStrictEqual(
				Arr.map(sent, (call) => [call.request.ruleName, call.destinationIds]),
				[
					["Smart Alerts page for checkout-api", [PAGER, CHANNEL]],
					["Smart Alerts update for checkout-api", [PAGER, CHANNEL]],
					["Smart Alerts warning for maple-ingest", [CHANNEL]],
				],
			)
			// A held decision never notifies, and a sent one is not sent again.
			assert.deepStrictEqual(yield* notifiedKinds, ["page", "update", "warn"])
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 0, failed: 0 })
			assert.strictEqual(sent.length, 3)
		}).pipe(Effect.provide(layer))
	})

	it.effect("leaves a kind with no destination unsent, and sends it once one is set", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 2, failed: 0 })
			assert.deepStrictEqual(yield* notifiedKinds, ["page", "update"])
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [PAGER],
				warningDestinationIds: [PAGER],
			})
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 1, failed: 0 })
			assert.strictEqual(sent.length, 3)
		}).pipe(Effect.provide(layer))
	})

	it.effect("keeps a refused decision unsent and sends it on the next pass", () => {
		const { sent, state, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			state.refusing = true
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 0, failed: 2 })
			assert.deepStrictEqual(yield* notifiedKinds, [])
			state.refusing = false
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 2, failed: 0 })
			// The retry carries the same key, which is what the send ledger dedupes on.
			const keys = Arr.map(sent, (call) => call.request.deliveryKey)
			assert.deepStrictEqual(Arr.take(keys, 2), Arr.drop(keys, 2))
		}).pipe(Effect.provide(layer))
	})

	it.effect("stops starting sends once a pass has used its time, and the next pass takes the rest", () => {
		const { sent, state, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [PAGER],
				warningDestinationIds: [PAGER],
			})
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			// A slow destination: the first send alone uses the whole budget.
			state.sendTakesMs = SMART_ALERTS_NOTIFY_BUDGET_MS
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 1, failed: 0 })
			assert.deepStrictEqual(yield* notifiedKinds, ["page"])
			state.sendTakesMs = 0
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 2, failed: 0 })
			assert.strictEqual(sent.length, 3)
		}).pipe(Effect.provide(layer))
	})

	it.effect("does not send a decision older than the window", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents()
			// The worker's backlog after an outage, or a destination added long after the fact.
			yield* TestClock.setTime(NOW_MS + SMART_ALERTS_NOTIFY_WINDOW_MS)
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 0, failed: 0 })
			assert.deepStrictEqual(sent, [])
		}).pipe(Effect.provide(layer))
	})

	it.effect("stops sending to a destination that was deleted", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(PG.deleteFrom(AlertDestinations).where(($) => [$.id.eq(PAGER)])),
			)
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 0, failed: 0 })
			assert.deepStrictEqual(sent, [])
			const rows = yield* database.execute((db) =>
				db.run(PG.from(SmartAlertsShadowDecisions).select("notifiedAt")),
			)
			assert.isTrue(Arr.every(rows, (row) => row.notifiedAt === null))
		}).pipe(Effect.provide(layer))
	})

	it("words a decision from its stored row, so every attempt sends the same body", () => {
		const row = { minute: NOW_MS - 300000, service: "checkout-api", reason: "severe_errors, http_5xx" }
		const page = smartAlertsNotification(ORG, row, "page", "https://app.maple.test")
		assert.deepStrictEqual(page, smartAlertsNotification(ORG, row, "page", "https://app.maple.test"))
		assert.strictEqual(page.detail, "Severe errors, http 5xx.")
		assert.strictEqual(page.severity, "critical")
		assert.strictEqual(page.linkUrl, "https://app.maple.test/alerts/smart")
		assert.strictEqual(page.occurredAtMs, row.minute)
		const update = smartAlertsNotification(ORG, row, "update", "https://app.maple.test")
		const warning = smartAlertsNotification(ORG, { ...row, reason: "" }, "warn", "https://app.maple.test")
		// A pager keeps a page and its updates as one incident; a warning never joins it.
		assert.strictEqual(update.dedupeKey, page.dedupeKey)
		assert.notStrictEqual(warning.dedupeKey, page.dedupeKey)
		assert.notStrictEqual(update.deliveryKey, page.deliveryKey)
		assert.strictEqual(warning.severity, "warning")
		assert.strictEqual(warning.detail, "Smart Alerts raised a warning for this service.")
	})

	it("reads as a sentence about the service on a chat card", () => {
		const row = { minute: NOW_MS - 300000, service: "checkout-api", reason: "severe_errors, http_5xx" }
		const {
			deliveryKey: _key,
			linkUrl,
			occurredAtMs,
			...request
		} = smartAlertsNotification(ORG, row, "page", "https://app.maple.test")
		// The fields the dispatcher hands a transport for a request with no rule behind it.
		const [card] = buildChatAlertBlocks({
			context: { ...request, thresholdUpper: null, sentAtMs: occurredAtMs },
			templated: null,
			linkUrl,
		})
		assert.include(card?.kind === "alert" ? card.title : "", "Smart Alerts page for checkout-api")
		assert.strictEqual(card?.kind === "alert" ? card.summary : "", "**Severe errors, http 5xx.**")
		assert.deepStrictEqual(card?.kind === "alert" ? Arr.map(card.fields, (field) => field.label) : [], [
			"Severity",
			"Group",
		])
	})
})
