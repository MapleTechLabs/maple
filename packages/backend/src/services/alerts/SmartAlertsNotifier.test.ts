import { afterEach, assert, describe, it } from "@effect/vitest"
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
import { AlertDestinations, SmartAlertsShadowDecisions } from "@maple/db/tables"
import { AlertDestinationId, AlertValidationError, OrgId, UserId } from "@maple/domain/http"
import type { SmartAlertsEvidence } from "@maple/domain/smart-alerts-shadow"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { EmailService } from "@maple/backend/platform/EmailService"
import { Env } from "@maple/backend/platform/Env"
import { parseSecretKeyring, sealSecret } from "@maple/backend/platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend/platform/secret-slots"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { requestBodyText } from "@maple/backend/services/warehouse/warehouse-driver-test-support"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import { makeRecordingTracer } from "@maple/backend/testing/recording-tracer"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AlertDestinationDelivery } from "./AlertDestinationDelivery"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { buildChatAlertBlocks } from "./delivery/transports/chat"
import { LinearIssueTracker } from "./LinearIssueTracker"
import { NotificationDispatcher, type NotificationRequest } from "./NotificationDispatcher"
import {
	SMART_ALERTS_NOTIFY_BUDGET_MS,
	SMART_ALERTS_NOTIFY_LEASE_MS,
	SMART_ALERTS_NOTIFY_WINDOW_MS,
	SmartAlertsNotifier,
	evidenceSentence,
	sendOutcome,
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

interface HarnessState {
	/** How many of a send's destinations refuse it; `"all"` for every one. */
	refusing: number | "all"
	/** The time a send finishes at, for a destination that is slow to answer. */
	sendEndsAtMs: number | null
	hanging: boolean
	/** Every destination answers that it sends nothing, as a chat workspace with alerts off does. */
	/** Every destination that did not refuse sends nothing (`true`), or this many of them. */
	skipping: boolean | number
}

const NOTHING = { sent: 0, failed: 0, expired: 0 }

/** The notifier over a dispatcher that records each send and answers as `state` says. */
const makeHarness = () => {
	const sent: Sent[] = []
	const state: HarnessState = {
		refusing: 0,
		sendEndsAtMs: null,
		hanging: false,
		skipping: false,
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
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 3 })
			assert.deepStrictEqual(
				Arr.sort(
					Arr.map(
						sent,
						(call) => `${call.request.ruleName} > ${Arr.join(call.destinationIds, ",")}`,
					),
					byText,
				),
				[
					`Smart Alerts page for checkout-api > ${PAGER},${CHANNEL}`,
					`Smart Alerts update for checkout-api > ${PAGER},${CHANNEL}`,
					`Smart Alerts warning for maple-ingest > ${CHANNEL}`,
				],
			)
			// A service's page goes out before its update, though the update is the newer one.
			const pageRules = Arr.filter(
				Arr.map(sent, (call) => call.request.ruleName),
				Str.includes("checkout-api"),
			)
			assert.deepStrictEqual(pageRules, [
				"Smart Alerts page for checkout-api",
				"Smart Alerts update for checkout-api",
			])
			// A held decision never notifies, and a sent one is not sent again.
			assert.deepStrictEqual(yield* notifiedKinds, ["page", "update", "warn"])
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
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
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 2 })
			assert.deepStrictEqual(yield* notifiedKinds, ["page", "update"])
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [PAGER],
				warningDestinationIds: [PAGER],
			})
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 1 })
			assert.strictEqual(sent.length, 3)
		}).pipe(Effect.provide(layer))
	})

	it.effect("keeps a decision nobody took unsent, and tries it again once its claim has run out", () => {
		const { sent, state, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			state.refusing = "all"
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, failed: 2 })
			assert.deepStrictEqual(yield* notifiedKinds, [])
			state.refusing = 0
			// Still claimed: a pass that overlaps the failed one leaves them alone.
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 2 })
			// The retry carries the same key, which is what the send ledger dedupes on.
			const keys = Arr.sort(
				Arr.map(sent, (call) => call.request.deliveryKey),
				byText,
			)
			assert.strictEqual(keys.length, 4)
			assert.strictEqual(Arr.dedupe(keys).length, 2)
		}).pipe(Effect.provide(layer))
	})

	it.effect("stamps a decision the first destination took, and keeps trying the one that refused", () => {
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
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			state.refusing = 1
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 2, failed: 2, expired: 0 })
			assert.deepStrictEqual(yield* notifiedKinds, ["page", "update"])
			// Still refusing a minute on: tried again, and not counted as sent a second time.
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, failed: 2 })
			state.refusing = 0
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.strictEqual(sent.length, 6)
			// Every destination has it now, so it is left alone.
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.strictEqual(sent.length, 6)
		}).pipe(Effect.provide(layer))
	})

	it.effect("sends what nobody has seen ahead of another try at a destination that refused", () => {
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
			const page = (service: string, minute: number): SmartAlertsShadowReportEvent => ({
				minute,
				decision: "page",
				service,
				reason: "severe_errors",
			})
			// Twelve part-sent pages, more than one batch holds.
			yield* reportEvents(Arr.makeBy(12, (index) => page(`old-${index}`, NOW - 300)))
			const notifier = yield* SmartAlertsNotifier
			state.refusing = 1
			yield* notifier.notifyPending(ORG)
			yield* notifier.notifyPending(ORG)
			assert.strictEqual(sent.length, 12)
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			// An older minute than theirs, so only being unsent puts it first.
			yield* reportEvents([page("fresh", NOW - 360)])
			yield* notifier.notifyPending(ORG)
			assert.include(
				Arr.map(Arr.drop(sent, 12), (call) => call.request.ruleName),
				"Smart Alerts page for fresh",
			)
		}).pipe(Effect.provide(layer))
	})

	it.effect("leaves a decision unsent while its only destination chooses to send nothing", () => {
		const { sent, state, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(CHANNEL, "Channel")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [],
				warningDestinationIds: [CHANNEL],
			})
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			state.skipping = true
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.strictEqual(sent.length, 1)
			assert.deepStrictEqual(yield* notifiedKinds, [])
			// Its switch is turned on: the warning goes out on a later report.
			state.skipping = false
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 1 })
			assert.deepStrictEqual(yield* notifiedKinds, ["warn"])
		}).pipe(Effect.provide(layer))
	})

	it.effect("stamps a decision one destination took, and keeps asking the one that sent nothing", () => {
		const { sent, state, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			yield* addDestination(CHANNEL, "Channel")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [],
				warningDestinationIds: [PAGER, CHANNEL],
			})
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			state.skipping = 1
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 1 })
			assert.deepStrictEqual(yield* notifiedKinds, ["warn"])
			// The one that sent nothing is asked again, and the decision is not counted twice.
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.strictEqual(sent.length, 2)
			// Its switch is turned on: it takes the warning and the decision is settled.
			state.skipping = false
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.strictEqual(sent.length, 3)
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.strictEqual(sent.length, 3)
		}).pipe(Effect.provide(layer))
	})

	it.effect("opens a span for each send and none for a pass that sends nothing", () => {
		const { layer } = makeHarness()
		const { spans, tracer } = makeRecordingTracer()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			const notifier = yield* SmartAlertsNotifier
			// As the report route runs it: untraced, so the minute's polling is not scored as traffic.
			const pass = notifier
				.notifyPending(ORG)
				.pipe(Effect.withTracerEnabled(false), Effect.withTracer(tracer))
			yield* pass
			assert.deepStrictEqual(spans, [])
			yield* reportEvents()
			assert.deepStrictEqual(yield* pass, { ...NOTHING, sent: 2 })
			assert.deepStrictEqual(
				Arr.map(spans, (span) => span.name),
				["SmartAlertsNotifier.send", "SmartAlertsNotifier.send"],
			)
			assert.deepStrictEqual(
				Arr.map(spans, (span) => span.attributes.get("maple.smart_alerts.decision")),
				["page", "update"],
			)
			assert.deepStrictEqual(
				Arr.map(spans, (span) => span.attributes.get("maple.delivery.outcome")),
				["delivered", "delivered"],
			)
		}).pipe(Effect.provide(layer))
	})

	it("names how a send ended, and tells a destination that is gone from one that skipped", () => {
		const outcomeOf = (delivered: number, failed: number, skipped: number) =>
			sendOutcome(Option.some({ delivered, failed, skipped }))
		assert.strictEqual(sendOutcome(Option.none()), "timeout")
		assert.strictEqual(sendOutcome(Option.some({ delivered: 2, failed: 0 })), "delivered")
		assert.strictEqual(outcomeOf(1, 1, 0), "partial")
		assert.strictEqual(outcomeOf(0, 1, 0), "failed")
		assert.strictEqual(outcomeOf(1, 0, 1), "skipped")
		assert.strictEqual(outcomeOf(2, 0, 1), "partial")
		assert.strictEqual(outcomeOf(1, 1, 1), "failed")
		// Deleted or switched off after the settings were read: the page reached nobody.
		assert.strictEqual(outcomeOf(0, 0, 0), "no_destination")
	})

	it.effect("sends each decision once when two passes run at the same time", () => {
		const { sent, layer } = makeHarness()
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
			const [first, second] = yield* Effect.all(
				[notifier.notifyPending(ORG), notifier.notifyPending(ORG)],
				{ concurrency: 2 },
			)
			assert.strictEqual(first.sent + second.sent, 3)
			assert.deepStrictEqual(sentNames(sent), [
				"Smart Alerts page for checkout-api",
				"Smart Alerts update for checkout-api",
				"Smart Alerts warning for maple-ingest",
			])
		}).pipe(Effect.provide(layer))
	})

	it.effect("stops starting sends once a pass has used its time, and the next pass takes the rest", () => {
		const { sent, state, layer } = makeHarness()
		const services = ["a", "b", "c", "d", "e"]
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents(
				Arr.map(services, (service) => ({
					minute: NOW - 300,
					decision: "page" as const,
					service,
					reason: "severe_errors",
				})),
			)
			const notifier = yield* SmartAlertsNotifier
			// A slow destination: the sends that start together use the whole budget.
			state.sendEndsAtMs = NOW_MS + SMART_ALERTS_NOTIFY_BUDGET_MS
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 3 })
			state.sendEndsAtMs = null
			// The two it never started were never claimed, so the next pass has them at once.
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 2 })
			assert.deepStrictEqual(
				sentNames(sent),
				Arr.map(services, (service) => `Smart Alerts page for ${service}`),
			)
		}).pipe(Effect.provide(layer))
	})

	it.effect("gives up on a send that never answers, and counts it as failed", () => {
		const { sent, state, layer } = makeHarness()
		const { spans, tracer } = makeRecordingTracer()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [], warningDestinationIds: [PAGER] })
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			state.hanging = true
			const pass = yield* Effect.forkChild(notifier.notifyPending(ORG).pipe(Effect.withTracer(tracer)))
			yield* until(() => sent.length === 1)
			yield* TestClock.adjust("20 seconds")
			assert.deepStrictEqual(yield* Fiber.join(pass), { ...NOTHING, failed: 1 })
			// Its span says so: a send nobody answered must not read as a healthy one.
			assert.deepStrictEqual(
				Arr.map(
					Arr.filter(spans, (span) => span.name === "SmartAlertsNotifier.send"),
					(span) => span.attributes.get("maple.delivery.outcome"),
				),
				["timeout"],
			)
			assert.deepStrictEqual(yield* notifiedKinds, [])
		}).pipe(Effect.provide(layer))
	})

	it.effect("does not send a decision older than the window, and counts it once as it leaves", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents()
			// The page's minute has just left the window; the update, a minute newer, is still in it.
			yield* TestClock.setTime(NOW_MS + SMART_ALERTS_NOTIFY_WINDOW_MS - 299_000)
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { sent: 1, failed: 0, expired: 1 })
			assert.deepStrictEqual(sentNames(sent), ["Smart Alerts update for checkout-api"])
			// A minute on, the page is no longer news to report either.
			yield* TestClock.adjust("1 minute")
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.strictEqual(sent.length, 1)
		}).pipe(Effect.provide(layer))
	})

	it.effect("counts every decision that leaves the window unsent, past the size of a pass", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents(
				Arr.makeBy(12, (index) => ({
					minute: NOW - 300,
					decision: "page" as const,
					service: `service-${index}`,
					reason: "severe_errors",
				})),
			)
			yield* TestClock.setTime(NOW_MS + SMART_ALERTS_NOTIFY_WINDOW_MS - 299_000)
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, expired: 12 })
			assert.deepStrictEqual(sent, [])
		}).pipe(Effect.provide(layer))
	})

	it.effect("sends nothing to a destination that was deleted or switched off", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			yield* addDestination(CHANNEL, "Channel", false)
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, {
				pageDestinationIds: [PAGER],
				warningDestinationIds: [CHANNEL],
			})
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(PG.deleteFrom(AlertDestinations).where(($) => [$.id.eq(PAGER)])),
			)
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.deepStrictEqual(sent, [])
			const rows = yield* database.execute((db) =>
				db.run(PG.from(SmartAlertsShadowDecisions).select("notifiedAt", "notifyClaimedAt")),
			)
			assert.isTrue(Arr.every(rows, (row) => row.notifiedAt === null && row.notifyClaimedAt === null))
		}).pipe(Effect.provide(layer))
	})

	it.effect("keys an update to the page before it, so a new page is a new incident", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents([
				{ minute: NOW - 600, decision: "page", service: "checkout-api", reason: "severe_errors" },
				{ minute: NOW - 360, decision: "page", service: "checkout-api", reason: "severe_errors" },
				{ minute: NOW - 300, decision: "update", service: "checkout-api", reason: "request_errors" },
				{ minute: NOW - 480, decision: "update", service: "checkout-api", reason: "request_errors" },
				// No page on record for this one.
				{ minute: NOW - 300, decision: "update", service: "orphan", reason: "request_errors" },
				{ minute: NOW - 240, decision: "update", service: "orphan", reason: "request_errors" },
			])
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 6 })
			const keyAt = (minute: number, label: string) =>
				Arr.findFirst(
					sent,
					({ request }) =>
						request.occurredAtMs === minute * 1000 && Str.includes(label)(request.ruleName),
				).pipe(Option.map((call) => call.request.dedupeKey))
			const older = keyAt(NOW - 600, "page for")
			const newer = keyAt(NOW - 360, "page for")
			assert.isTrue(Option.isSome(older) && Option.isSome(newer))
			assert.notDeepEqual(older, newer)
			assert.deepStrictEqual(keyAt(NOW - 300, "update for checkout-api"), newer)
			// An update between the two pages belongs to the first, not to the one that came after it.
			assert.deepStrictEqual(keyAt(NOW - 480, "update"), older)
			// Updates with no page still gather under one key, not one incident each.
			const orphan = keyAt(NOW - 300, "update for orphan")
			assert.isTrue(Option.isSome(orphan))
			assert.deepStrictEqual(keyAt(NOW - 240, "update for orphan"), orphan)
		}).pipe(Effect.provide(layer))
	})

	it.effect("keeps an update on its page's key when a retry comes after the page turned a day old", () => {
		const { sent, state, layer } = makeHarness()
		const DAY = 86_400
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents([
				{
					minute: NOW - DAY + 300,
					decision: "page",
					service: "checkout-api",
					reason: "severe_errors",
				},
				{ minute: NOW - 300, decision: "update", service: "checkout-api", reason: "request_errors" },
			])
			const notifier = yield* SmartAlertsNotifier
			state.refusing = "all"
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, failed: 1 })
			// Ten minutes on the page is more than a day old, and the update is still in the window.
			state.refusing = 0
			yield* TestClock.adjust("10 minutes")
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 1 })
			assert.strictEqual(sent.length, 2)
			assert.deepStrictEqual(Arr.dedupe(Arr.map(sent, ({ request }) => request.dedupeKey)).length, 1)
			assert.deepStrictEqual(sent[0]?.request, sent[1]?.request)
		}).pipe(Effect.provide(layer))
	})

	it.effect("reads a page no later than its update when more is pending than one pass takes", () => {
		const { sent, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents([
				{ minute: NOW - 600, decision: "page", service: "checkout-api", reason: "severe_errors" },
				{ minute: NOW - 540, decision: "update", service: "checkout-api", reason: "request_errors" },
				...Arr.makeBy(9, (index) => ({
					minute: NOW - 300,
					decision: "page" as const,
					service: `service-${index}`,
					reason: "severe_errors",
				})),
			])
			const notifier = yield* SmartAlertsNotifier
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 10 })
			const names = Arr.map(sent, ({ request }) => request.ruleName)
			const pageAt = names.indexOf("Smart Alerts page for checkout-api")
			const updateAt = names.indexOf("Smart Alerts update for checkout-api")
			assert.isTrue(pageAt >= 0 && pageAt < updateAt)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 1 })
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
			const pageAt = names.indexOf("Smart Alerts page for checkout-api")
			assert.isTrue(pageAt >= 0 && pageAt < names.indexOf("Smart Alerts update for checkout-api"))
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
			assert.strictEqual(sent[1]?.request.ruleName, "Smart Alerts page for checkout-api")
			// The page's retry is in flight: a second pass must not send its update past it.
			state.hanging = false
			yield* notifier.notifyPending(ORG)
			assert.notInclude(sentNames(sent), "Smart Alerts update for checkout-api")
			yield* TestClock.adjust("20 seconds")
			yield* Fiber.join(slow)
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			const before = sent.length
			yield* notifier.notifyPending(ORG)
			const names = Arr.map(Arr.drop(sent, before), ({ request }) => request.ruleName)
			const pageAt = names.indexOf("Smart Alerts page for checkout-api")
			assert.isTrue(pageAt >= 0 && pageAt < names.indexOf("Smart Alerts update for checkout-api"))
		}).pipe(Effect.provide(layer))
	})

	it.effect("holds an update back while another pass is still sending its page", () => {
		const { sent, state, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW_MS)
			yield* addDestination(PAGER, "Pager")
			const shadow = yield* SmartAlertsShadowService
			yield* shadow.saveSettings(ORG, USER, { pageDestinationIds: [PAGER], warningDestinationIds: [] })
			yield* reportEvents()
			const notifier = yield* SmartAlertsNotifier
			state.hanging = true
			const slow = yield* Effect.forkChild(notifier.notifyPending(ORG))
			yield* until(() => sent.length === 1)
			// A second report lands while the page is in flight: its update must not overtake it.
			state.hanging = false
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), NOTHING)
			assert.deepStrictEqual(sentNames(sent), ["Smart Alerts page for checkout-api"])
			yield* TestClock.adjust("20 seconds")
			assert.deepStrictEqual(yield* Fiber.join(slow), { ...NOTHING, failed: 1 })
			// Once the claim has run out the page goes first, then its update.
			yield* TestClock.adjust(SMART_ALERTS_NOTIFY_LEASE_MS + 1)
			assert.deepStrictEqual(yield* notifier.notifyPending(ORG), { ...NOTHING, sent: 2 })
			assert.deepStrictEqual(
				Arr.map(sent, ({ request }) => request.ruleName),
				[
					"Smart Alerts page for checkout-api",
					"Smart Alerts page for checkout-api",
					"Smart Alerts update for checkout-api",
				],
			)
		}).pipe(Effect.provide(layer))
	})

	it("words a decision from its stored row, so every attempt sends the same body", () => {
		const row = { minute: NOW_MS - 300000, service: "checkout-api", reason: "severe_errors, http_5xx" }
		const base = "https://app.maple.test"
		const page = smartAlertsNotification(ORG, row, "page", row.minute, base)
		assert.deepStrictEqual(page, smartAlertsNotification(ORG, row, "page", row.minute, base))
		assert.strictEqual(page.detail, "Severe errors, http 5xx.")
		assert.strictEqual(page.severity, "critical")
		// The link opens the list on the decision's own kind.
		assert.strictEqual(page.linkUrl, "https://app.maple.test/alerts/smart?decision=page")
		assert.strictEqual(page.occurredAtMs, row.minute)
		const update = smartAlertsNotification(
			ORG,
			{ ...row, minute: row.minute + 60000 },
			"update",
			row.minute,
			base,
		)
		const warning = smartAlertsNotification(ORG, { ...row, reason: "" }, "warn", row.minute, base)
		// A pager keeps a page and its updates as one incident; a warning never joins it.
		assert.strictEqual(update.dedupeKey, page.dedupeKey)
		assert.notStrictEqual(warning.dedupeKey, page.dedupeKey)
		assert.notStrictEqual(update.deliveryKey, page.deliveryKey)
		// An issue tracker threads by rule and service: a warning must not land in the page's issue.
		assert.strictEqual(update.ruleId, page.ruleId)
		assert.notStrictEqual(warning.ruleId, page.ruleId)
		assert.strictEqual(warning.severity, "warning")
		assert.strictEqual(warning.detail, "Smart Alerts raised a warning for this service.")
		assert.strictEqual(update.linkUrl, "https://app.maple.test/alerts/smart?decision=update")
		assert.strictEqual(warning.linkUrl, "https://app.maple.test/alerts/smart?decision=warn")
		// A reason that already ends a sentence is not given a second full stop.
		assert.strictEqual(
			smartAlertsNotification(ORG, { ...row, reason: "errors rising." }, "page", row.minute, base)
				.detail,
			"Errors rising.",
		)
	})

	it("builds keys that are short, plain ASCII and free of the org's own text", () => {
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
	})

	it("reads as a sentence about the service on a chat card", () => {
		const row = { minute: NOW_MS - 300000, service: "checkout-api", reason: "severe_errors, http_5xx" }
		const {
			deliveryKey: _key,
			linkUrl,
			occurredAtMs,
			...request
		} = smartAlertsNotification(ORG, row, "page", row.minute, "https://app.maple.test")
		// The fields the dispatcher hands a transport for a request with no rule behind it.
		const [card] = buildChatAlertBlocks({
			context: { ...request, thresholdUpper: null, sentAtMs: occurredAtMs },
			templated: null,
			linkUrl,
		})
		assert.strictEqual(
			card?.kind === "alert" ? card.title : "",
			"\u{1F6A8} Smart Alerts page for checkout-api: Triggered",
		)
		assert.strictEqual(card?.kind === "alert" ? card.summary : "", "**Severe errors, http 5xx.**")
		// The title names the service, so it is not repeated as a Group field.
		assert.deepStrictEqual(card?.kind === "alert" ? Arr.map(card.fields, (field) => field.label) : [], [
			"Severity",
		])
		// A name long enough to lose its tail in a clamped title keeps the field.
		const long = smartAlertsNotification(
			ORG,
			{ ...row, service: Str.repeat(101)("s") },
			"page",
			row.minute,
			"https://app.maple.test",
		)
		assert.isFalse(long.groupInTitle)
	})

	it("says how far off the service was when the worker sent evidence", () => {
		const evidence: SmartAlertsEvidence = {
			metric: "p95 latency",
			value: 1840,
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
			"P95 latency was 1,840ms on GET /sync over 5m, 3.3x its 560ms baseline.",
		)
		assert.strictEqual(
			evidenceSentence({ metric: "error rate", value: 0.042, unit: "ratio", baseline: 0 }),
			"Error rate was 4.2%, against a 0% baseline.",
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
			const base = Layer.mergeAll(createTestDb(trackedDbs).layer, EnvTestLive)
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
				Layer.provide(dispatcher),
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
				assert.include(good[0]?.body ?? "", "Smart Alerts page for checkout")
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
