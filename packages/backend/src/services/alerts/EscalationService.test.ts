import { randomUUID } from "node:crypto"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Clock, ConfigProvider, Duration, Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { AlertDestinationId, ErrorIssueId, IssueEscalationId, OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, ErrorIssues, IssueEscalationPolicies, IssueEscalations } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { EscalationService } from "./EscalationService"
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

interface DispatchCall {
	readonly orgId: string
	readonly destinationIds: ReadonlyArray<string>
	readonly request: NotificationRequest
}

const makeHarness = (
	dispatchResult: { delivered: number; failed: number } = { delivered: 1, failed: 0 },
	options: { readonly dieOnDispatch?: boolean; readonly baseUrl?: string } = {},
) => {
	const calls: DispatchCall[] = []
	const dispatcherStub = Layer.succeed(NotificationDispatcher, {
		dispatch: (orgId, destinationIds, request) =>
			Effect.sync(() => {
				calls.push({ orgId, destinationIds: [...destinationIds], request })
				if (options.dieOnDispatch) {
					throw new Error("dispatcher exploded")
				}
				return {
					...dispatchResult,
					destinations: Arr.map(destinationIds, (destinationId) => ({
						destinationId,
						destinationName: "On-call",
						status:
							dispatchResult.delivered > 0
								? ("delivered" as const)
								: dispatchResult.failed > 0
									? ("failed" as const)
									: ("missing" as const),
						error: dispatchResult.failed > 0 ? "delivery_failed" : null,
					})),
				}
			}),
	})
	const testDb = createTestDb(createdDbs)
	const base = testDb.layer.pipe(Layer.provideMerge(Env.layer), Layer.provide(testConfig()))
	const layer = Layer.effect(EscalationService, EscalationService.make).pipe(
		Layer.provide(dispatcherStub),
		Layer.provide(
			OrgProductService.fixed(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
		),
		Layer.provideMerge(base),
	)
	return { calls, layer, testDb }
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asIssueId = Schema.decodeUnknownSync(ErrorIssueId)
const asDestinationId = Schema.decodeUnknownSync(AlertDestinationId)
const asEscalationId = Schema.decodeUnknownSync(IssueEscalationId)
const asRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))
const ORG = asOrgId("org_escalation_test")
const DESTINATION_ID = asDestinationId("00000000-0000-4000-8000-000000000001")
// Just past the service's 5 minute claim lease.
const LEASE_PASSED = Duration.sum(Duration.minutes(5), Duration.seconds(1))

// Seed timestamps come from the Effect Clock (the TestClock under it.effect)
// so rows and the service — which reads Clock.currentTimeMillis — share one
// time base instead of mixing Date.now() with the test epoch.
const seedIssue = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIssues).values({
					id: issueId,
					orgId: ORG,
					fingerprintHash: `fp-${issueId}`,
					serviceName: "checkout-api",
					exceptionType: "TimeoutError",
					exceptionMessage: "upstream timed out",
					topFrame: "",
					severity: "high",
					severitySource: "ai",
					firstSeenAt: now,
					lastSeenAt: now,
					createdAt: now,
					updatedAt: now,
				}),
			),
		)
	})

const seedEscalation = (
	issueId: ErrorIssueId,
	overrides: Partial<PG.InsertRowOf<typeof IssueEscalations>> = {},
) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(IssueEscalations).values({
					id: asEscalationId(randomUUID()),
					orgId: ORG,
					issueId,
					severity: "high",
					source: "ai",
					reason: "severity_set",
					payloadJson: { confidence: "medium" },
					status: "queued",
					attempts: 0,
					dedupeKey: `esc:${ORG}:${issueId}:high`,
					createdAt: now,
					...overrides,
				}),
			),
		)
	})

const seedPolicy = (rulesJson: ReadonlyArray<unknown>, enabled = true) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertDestinations)
					.values({
						id: DESTINATION_ID,
						orgId: ORG,
						name: "On-call",
						type: "webhook",
						enabled: true,
						configJson: { url: "https://example.test/escalations" },
						secretCiphertext: "test",
						secretIv: "test",
						secretTag: "test",
						createdAt: now,
						updatedAt: now,
						createdBy: "user_test",
						updatedBy: "user_test",
					})
					.onConflictDoNothing(),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(IssueEscalationPolicies).values({
					orgId: ORG,
					enabled,
					rulesJson,
					updatedAt: now,
					updatedBy: "user_test",
				}),
			),
		)
	})

const loadEscalations = Effect.gen(function* () {
	const database = yield* Database
	return yield* database.execute((db) =>
		db.run(
			PG.from(IssueEscalations)
				.select()
				.where(($) => [$.orgId.eq(ORG)]),
		),
	)
})

const highRule = (overrides: Record<string, unknown> = {}) => [
	{ severity: "high", destinationIds: [DESTINATION_ID], ...overrides },
]

describe("EscalationService.runEscalationTick", () => {
	it.effect("dispatches a queued escalation through the policy and marks it sent", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule())

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.deepStrictEqual(result, { processed: 1, sent: 1, skipped: 0, failed: 0, retried: 0 })
			assert.lengthOf(calls, 1)
			assert.strictEqual(calls[0]?.orgId, ORG)
			const escalation = asRecord(calls[0]?.request.escalation)
			assert.strictEqual(asRecord(escalation.issue).id, issueId)
			assert.strictEqual(escalation.source, "ai")

			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "sent")
			assert.strictEqual(rows[0]?.attempts, 1)
			assert.deepStrictEqual(rows[0]?.deliveryResultsJson, [
				{
					destinationId: DESTINATION_ID,
					destinationName: "On-call",
					status: "delivered",
					error: null,
				},
			])
		}).pipe(Effect.provide(layer))
	})

	it.effect("a product's org gets an escalation that opens the issue in its own app", () => {
		const { calls, layer } = makeHarness(undefined, { baseUrl: "https://app.acme.test" })
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule())

			yield* (yield* EscalationService).runEscalationTick

			const issueUrl = `https://app.acme.test/errors/issues/${issueId}`
			assert.strictEqual(calls[0]?.request.linkUrl, issueUrl)
			assert.strictEqual(asRecord(asRecord(calls[0]?.request.escalation).issue).linkUrl, issueUrl)
		}).pipe(Effect.provide(layer))
	})

	it.effect("skips when no policy exists or the policy is disabled", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule(), false)

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.deepStrictEqual(result, { processed: 1, sent: 0, skipped: 1, failed: 0, retried: 0 })
			assert.lengthOf(calls, 0)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "skipped")
			assert.strictEqual(rows[0]?.error, "policy_disabled")
		}).pipe(Effect.provide(layer))
	})

	it.effect("skips when no rule matches the escalation severity", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy([{ severity: "critical", destinationIds: [randomUUID()] }])

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.strictEqual(result.skipped, 1)
			assert.lengthOf(calls, 0)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.error, "no_destinations_for_severity")
		}).pipe(Effect.provide(layer))
	})

	it.effect("treats malformed policy rules as an empty rule set", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(["not a rule shape"])

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.deepStrictEqual(result, { processed: 1, sent: 0, skipped: 1, failed: 0, retried: 0 })
			assert.lengthOf(calls, 0)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "skipped")
			assert.strictEqual(rows[0]?.error, "no_destinations_for_severity")
		}).pipe(Effect.provide(layer))
	})

	it.effect("gates AI escalations below the rule's minimum confidence", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId, { payloadJson: { confidence: "low" } })
			yield* seedPolicy(highRule({ minConfidence: "high" }))

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.strictEqual(result.skipped, 1)
			assert.lengthOf(calls, 0)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.error, "below_min_confidence")
		}).pipe(Effect.provide(layer))
	})

	it.effect("lets manual escalations through the confidence gate", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId, { source: "manual", payloadJson: {} })
			yield* seedPolicy(highRule({ minConfidence: "high" }))

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.strictEqual(result.sent, 1)
			assert.lengthOf(calls, 1)
		}).pipe(Effect.provide(layer))
	})

	it.effect("falls back to an empty payload when payloadJson is not a record", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId, { payloadJson: "not a record" })
			yield* seedPolicy(highRule())

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.deepStrictEqual(result, { processed: 1, sent: 1, skipped: 0, failed: 0, retried: 0 })
			assert.lengthOf(calls, 1)
			const escalation = asRecord(calls[0]?.request.escalation)
			assert.notProperty(escalation, "triage")
		}).pipe(Effect.provide(layer))
	})

	it.effect("skips when the referenced issue is missing", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			// No seedIssue — the outbox row points at a deleted/unknown issue.
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule())

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.deepStrictEqual(result, { processed: 1, sent: 0, skipped: 1, failed: 0, retried: 0 })
			assert.lengthOf(calls, 0)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "skipped")
			assert.strictEqual(rows[0]?.error, "issue_missing")
		}).pipe(Effect.provide(layer))
	})

	it.effect("skips when the route only contains disabled destinations", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule())
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(AlertDestinations)
						.set({ enabled: false })
						.where(($) => [$.id.eq(DESTINATION_ID)]),
				),
			)

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.deepStrictEqual(result, { processed: 1, sent: 0, skipped: 1, failed: 0, retried: 0 })
			assert.lengthOf(calls, 0)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "skipped")
			assert.strictEqual(rows[0]?.error, "no_enabled_destinations")
		}).pipe(Effect.provide(layer))
	})

	it.effect("a dispatch defect counts as failed but never re-delivers (at-most-once)", () => {
		// The row is flipped to "sent" BEFORE dispatch, so a defect mid-dispatch
		// (or a lost finalize) drops the escalation instead of re-paging on the
		// next tick: catchCause counts the defect as "failed", the row stays
		// "sent", and a second tick finds nothing to claim.
		const { calls, layer } = makeHarness({ delivered: 1, failed: 0 }, { dieOnDispatch: true })
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule())

			const service = yield* EscalationService
			const result = yield* service.runEscalationTick

			assert.deepStrictEqual(result, { processed: 1, sent: 0, skipped: 0, failed: 1, retried: 0 })
			assert.lengthOf(calls, 1)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "sent")
			assert.strictEqual(rows[0]?.attempts, 1)

			const second = yield* service.runEscalationTick
			assert.deepStrictEqual(second, { processed: 0, sent: 0, skipped: 0, failed: 0, retried: 0 })
			assert.lengthOf(calls, 1)
		}).pipe(Effect.provide(layer))
	})

	it.effect("retries failed deliveries and fails after the attempt budget", () => {
		const { layer } = makeHarness({ delivered: 0, failed: 1 })
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule())

			const service = yield* EscalationService

			const first = yield* service.runEscalationTick
			assert.strictEqual(first.retried, 1)
			let rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "queued")
			assert.strictEqual(rows[0]?.attempts, 1)
			// A requeued row is not processed: the pre-dispatch flip's stamp must not survive it.
			assert.strictEqual(rows[0]?.processedAt, null)
			assert.deepStrictEqual(rows[0]?.deliveryResultsJson, [
				{
					destinationId: DESTINATION_ID,
					destinationName: "On-call",
					status: "failed",
					error: "delivery_failed",
				},
			])

			const second = yield* service.runEscalationTick
			assert.strictEqual(second.retried, 1)

			const third = yield* service.runEscalationTick
			assert.strictEqual(third.failed, 1)
			rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "failed")
			assert.strictEqual(rows[0]?.attempts, 3)
			assert.deepStrictEqual(rows[0]?.deliveryResultsJson, [
				{
					destinationId: DESTINATION_ID,
					destinationName: "On-call",
					status: "failed",
					error: "delivery_failed",
				},
			])
		}).pipe(Effect.provide(layer))
	})

	it.effect("two overlapping ticks page once", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule())

			const service = yield* EscalationService
			const [first, second] = yield* Effect.all(
				[service.runEscalationTick, service.runEscalationTick],
				{ concurrency: "unbounded" },
			)

			assert.strictEqual(first.sent + second.sent, 1)
			assert.lengthOf(calls, 1)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "sent")
			assert.strictEqual(rows[0]?.attempts, 1)
		}).pipe(Effect.provide(layer))
	})

	it.effect("a row claimed by a tick still in flight is left alone until its lease expires", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedPolicy(highRule())
			// Another tick claimed it (attempts bumped, lease taken) and has not flipped it to sent.
			const claimedAt = yield* Clock.currentTimeMillis
			yield* seedEscalation(issueId, { attempts: 1, claimedAt })

			const service = yield* EscalationService
			const during = yield* service.runEscalationTick
			assert.deepStrictEqual(during, { processed: 0, sent: 0, skipped: 0, failed: 0, retried: 0 })
			assert.lengthOf(calls, 0)

			yield* TestClock.adjust(LEASE_PASSED)
			const afterExpiry = yield* service.runEscalationTick
			assert.strictEqual(afterExpiry.sent, 1)
			assert.lengthOf(calls, 1)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "sent")
			assert.strictEqual(rows[0]?.attempts, 2)
		}).pipe(Effect.provide(layer))
	})

	it.effect("a claim that fails before dispatch every time stops at the attempt budget", () => {
		const { calls, layer, testDb } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule())
			// The issue read sits between the claim and the sent flip; failing it leaves each claim leased.
			const original = testDb.pglite.query.bind(testDb.pglite)
			Object.defineProperty(testDb.pglite, "query", {
				configurable: true,
				value: (
					sql: string,
					params?: Parameters<typeof original>[1],
					options?: Parameters<typeof original>[2],
				) =>
					Str.startsWith("SELECT")(sql) && Str.includes('FROM "error_issues"')(sql)
						? Promise.reject(new Error("issue read failed"))
						: original(sql, params, options),
			})

			const service = yield* EscalationService
			const outcomes = yield* Effect.forEach([1, 2, 3, 4], () =>
				service.runEscalationTick.pipe(Effect.tap(() => TestClock.adjust(LEASE_PASSED))),
			)

			assert.deepStrictEqual(
				Arr.map(outcomes, (outcome) => outcome.failed),
				[1, 1, 1, 1],
			)
			assert.lengthOf(calls, 0)
			const rows = yield* loadEscalations
			assert.strictEqual(rows[0]?.status, "failed")
			assert.strictEqual(rows[0]?.error, "max_attempts_exceeded")
			assert.strictEqual(rows[0]?.attempts, 3)

			const again = yield* service.runEscalationTick
			assert.strictEqual(again.processed, 0)
		}).pipe(Effect.provide(layer))
	})
})
