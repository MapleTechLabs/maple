import { randomUUID } from "node:crypto"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { assert, describe, it } from "@effect/vitest"
import { Clock, ConfigProvider, Duration, Effect, Layer, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { AlertDestinationId, ErrorIssueId, IssueEscalationId, OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, ErrorIssues, IssueEscalationPolicies, IssueEscalations } from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { EscalationService } from "./EscalationService"
import {
	NotificationDispatcher,
	type NotificationRequest,
} from "@maple/backend-notifications/NotificationDispatcher"

const freshDb = useFreshTestDb()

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
	options: {
		readonly dieOnDispatch?: boolean
		readonly baseUrl?: string
		/** Destinations that always fail; the others deliver. Replaces `dispatchResult`. */
		readonly failing?: ReadonlyArray<string>
		/** With `failing`: destinations whose alerts are off, so nothing is sent to them. */
		readonly skipping?: ReadonlyArray<string>
	} = {},
) => {
	const calls: DispatchCall[] = []
	const dispatcherStub = Layer.succeed(NotificationDispatcher, {
		dispatch: (orgId, destinationIds, request) =>
			Effect.sync(() => {
				calls.push({ orgId, destinationIds: [...destinationIds], request })
				if (options.dieOnDispatch) {
					throw new Error("dispatcher exploded")
				}
				const { failing } = options
				if (failing !== undefined) {
					const destinations = Arr.map(destinationIds, (destinationId) => ({
						destinationId,
						destinationName: "On-call",
						status: failing.includes(destinationId)
							? ("failed" as const)
							: ("delivered" as const),
						error: failing.includes(destinationId) ? "delivery_failed" : null,
						...(options.skipping?.includes(destinationId) === true
							? { skipped: true as const }
							: undefined),
					}))
					const failed = Arr.filter(destinations, ({ status }) => status === "failed").length
					return { delivered: destinations.length - failed, failed, destinations }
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
	const testDb = freshDb()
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
const SECOND_DESTINATION_ID = asDestinationId("00000000-0000-4000-8000-000000000002")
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
					.values(
						Arr.map([DESTINATION_ID, SECOND_DESTINATION_ID], (id) => ({
							id,
							orgId: ORG,
							name: id === DESTINATION_ID ? "On-call" : "Backup",
							type: "webhook" as const,
							enabled: true,
							configJson: { url: "https://example.test/escalations" },
							secretCiphertext: "test",
							secretIv: "test",
							secretTag: "test",
							createdAt: now,
							updatedAt: now,
							createdBy: "user_test",
							updatedBy: "user_test",
						})),
					)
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
	it.effect("retries only the destinations an escalation did not reach, then keeps it sent", () => {
		const { calls, layer } = makeHarness(undefined, { failing: [SECOND_DESTINATION_ID] })
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule({ destinationIds: [DESTINATION_ID, SECOND_DESTINATION_ID] }))
			const service = yield* EscalationService

			assert.strictEqual((yield* service.runEscalationTick).retried, 1)
			const queued = yield* loadEscalations
			assert.strictEqual(queued[0]?.status, "queued")
			assert.strictEqual(queued[0]?.error, "delivery_failed_will_retry")

			yield* Effect.repeat(Effect.andThen(TestClock.adjust(LEASE_PASSED), service.runEscalationTick), {
				times: 5,
			})
			assert.deepStrictEqual(
				Arr.map(calls, (call) => call.destinationIds),
				[[DESTINATION_ID, SECOND_DESTINATION_ID], [SECOND_DESTINATION_ID], [SECOND_DESTINATION_ID]],
			)
			assert.lengthOf(Arr.dedupe(Arr.map(calls, (call) => call.request.deliveryKey)), 1)
			const settled = yield* loadEscalations
			assert.strictEqual(settled[0]?.status, "sent")
			const outcomes = settled[0]?.deliveryResultsJson
			assert.deepStrictEqual(
				Arr.map(Arr.isArray(outcomes) ? outcomes : [], (outcome) => asRecord(outcome).status),
				["delivered", "failed"],
			)
		}).pipe(Effect.provide(layer))
	})

	it.effect("asks a destination that skipped the escalation again on a retry", () => {
		const { calls, layer } = makeHarness(undefined, {
			failing: [SECOND_DESTINATION_ID],
			skipping: [DESTINATION_ID],
		})
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule({ destinationIds: [DESTINATION_ID, SECOND_DESTINATION_ID] }))
			const service = yield* EscalationService
			yield* service.runEscalationTick
			yield* TestClock.adjust(LEASE_PASSED)
			yield* service.runEscalationTick
			assert.deepStrictEqual(
				Arr.map(calls, (call) => call.destinationIds),
				[
					[DESTINATION_ID, SECOND_DESTINATION_ID],
					[DESTINATION_ID, SECOND_DESTINATION_ID],
				],
			)
		}).pipe(Effect.provide(layer))
	})

	it.effect("a retry the policy now skips stays sent when an earlier attempt reached someone", () => {
		const { calls, layer } = makeHarness(undefined, { failing: [SECOND_DESTINATION_ID] })
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId)
			yield* seedPolicy(highRule({ destinationIds: [DESTINATION_ID, SECOND_DESTINATION_ID] }))
			const service = yield* EscalationService
			assert.strictEqual((yield* service.runEscalationTick).retried, 1)
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(IssueEscalationPolicies)
						.set({ enabled: false })
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual((yield* service.runEscalationTick).sent, 1)
			assert.lengthOf(calls, 1)
			const [row] = yield* loadEscalations
			assert.strictEqual(row?.status, "sent")
			assert.isNull(row?.error)
		}).pipe(Effect.provide(layer))
	})

	it.effect("an escalation out of attempts stays sent when an earlier attempt reached someone", () => {
		const { calls, layer } = makeHarness()
		return Effect.gen(function* () {
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			yield* seedEscalation(issueId, {
				attempts: 3,
				deliveryResultsJson: [
					{
						destinationId: DESTINATION_ID,
						destinationName: "On-call",
						status: "delivered",
						error: null,
					},
				],
			})
			const service = yield* EscalationService
			assert.strictEqual((yield* service.runEscalationTick).sent, 1)
			assert.lengthOf(calls, 0)
			const [row] = yield* loadEscalations
			assert.strictEqual(row?.status, "sent")
			assert.isNull(row?.error)
		}).pipe(Effect.provide(layer))
	})

	it.effect("dispatches a queued escalation through the policy and marks it sent", () =>
		Effect.gen(function* () {
			{
				const { calls, layer } = makeHarness()
				yield* Effect.gen(function* () {
					const issueId = asIssueId(randomUUID())
					yield* seedIssue(issueId)
					yield* seedEscalation(issueId)
					yield* seedPolicy(highRule())

					const service = yield* EscalationService
					const result = yield* service.runEscalationTick

					assert.deepStrictEqual(result, {
						processed: 1,
						sent: 1,
						skipped: 0,
						failed: 0,
						retried: 0,
					})
					assert.lengthOf(calls, 1)
					assert.strictEqual(calls[0]?.orgId, ORG)
					assert.strictEqual(
						calls[0]?.request.detail,
						"High severity in checkout-api: upstream timed out",
					)
					assert.strictEqual(calls[0]?.request.signalDisplay?.label, "Issue escalation")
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
			}
			{
				// a product's org gets an escalation that opens the issue in its own app
				const { calls, layer } = makeHarness(undefined, { baseUrl: "https://app.acme.test" })
				yield* Effect.gen(function* () {
					const issueId = asIssueId(randomUUID())
					yield* seedIssue(issueId)
					yield* seedEscalation(issueId)
					yield* seedPolicy(highRule())

					yield* (yield* EscalationService).runEscalationTick

					const issueUrl = `https://app.acme.test/errors/issues/${issueId}`
					assert.strictEqual(calls[0]?.request.linkUrl, issueUrl)
					assert.strictEqual(
						asRecord(asRecord(calls[0]?.request.escalation).issue).linkUrl,
						issueUrl,
					)
				}).pipe(Effect.provide(layer))
			}
			{
				// skips when no policy exists or the policy is disabled
				const { calls, layer } = makeHarness()
				yield* Effect.gen(function* () {
					const issueId = asIssueId(randomUUID())
					yield* seedIssue(issueId)
					yield* seedEscalation(issueId)
					yield* seedPolicy(highRule(), false)

					const service = yield* EscalationService
					const result = yield* service.runEscalationTick

					assert.deepStrictEqual(result, {
						processed: 1,
						sent: 0,
						skipped: 1,
						failed: 0,
						retried: 0,
					})
					assert.lengthOf(calls, 0)
					const rows = yield* loadEscalations
					assert.strictEqual(rows[0]?.status, "skipped")
					assert.strictEqual(rows[0]?.error, "policy_disabled")
				}).pipe(Effect.provide(layer))
			}
			{
				// treats malformed policy rules as an empty rule set
				const { calls, layer } = makeHarness()
				yield* Effect.gen(function* () {
					const issueId = asIssueId(randomUUID())
					yield* seedIssue(issueId)
					yield* seedEscalation(issueId)
					yield* seedPolicy(["not a rule shape"])

					const service = yield* EscalationService
					const result = yield* service.runEscalationTick

					assert.deepStrictEqual(result, {
						processed: 1,
						sent: 0,
						skipped: 1,
						failed: 0,
						retried: 0,
					})
					assert.lengthOf(calls, 0)
					const rows = yield* loadEscalations
					assert.strictEqual(rows[0]?.status, "skipped")
					assert.strictEqual(rows[0]?.error, "no_destinations_for_severity")
				}).pipe(Effect.provide(layer))
			}
		}),
	)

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
})
