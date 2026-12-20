import { assert, describe, it } from "@effect/vitest"
import { Clock, ConfigProvider, Effect, Layer, Schema, Array as Arr } from "effect"
import { ErrorIssueId, type IncidentTriageRequest, IncidentTriageVerdict, OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AiTriageSettings, ErrorIssueEvents, ErrorIssues, Investigations } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { ChatSessions, type ChatSessionsApi } from "@maple/backend/platform/bindings"
import { fakeChatSessions } from "@maple/backend/testing/chat-sessions-fake"
import { Env } from "@maple/backend/platform/Env"
import { useFreshTestDb } from "@maple/backend/testing/test-pglite"
import { type MaybeEnqueueTriageInput, maybeEnqueueTriage as enqueueTriage } from "./ai-triage-enqueue"
import { InvestigationStarter } from "./InvestigationStarter"
import { IncidentClassifier } from "./IncidentClassifier"

const freshDb = useFreshTestDb()

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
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

const makeLayer = () => {
	const testDb = freshDb()
	return testDb.layer.pipe(Layer.provideMerge(Env.layer), Layer.provide(testConfig()))
}

/** The real starter over the test database, holding the session port the input names (or none). */
const maybeEnqueueTriage = ({
	chatSessions,
	...input
}: MaybeEnqueueTriageInput & { readonly chatSessions?: ChatSessionsApi | undefined }) =>
	enqueueTriage(input).pipe(
		Effect.provide(
			InvestigationStarter.layer.pipe(
				Layer.provide(
					chatSessions === undefined ? Layer.empty : Layer.succeed(ChatSessions, chatSessions),
				),
			),
		),
	)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const ORG = asOrgId("org_enqueue_test")

/**
 * Three runs, not two: the runs ceiling carries the severity reserve, so an
 * unclassified start is judged against `floor(3 * 0.7) = 2`. A ceiling of two
 * would leave one ordinary slot and read like an off-by-one here.
 */
const enableSettings = Effect.gen(function* () {
	const database = yield* Database
	const nowMs = yield* Clock.currentTimeMillis
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(AiTriageSettings).values({
				orgId: ORG,
				enabled: true,
				maxRunsPerDay: 3,
				updatedAt: nowMs,
			}),
		),
	)
})

/** Every start needs the `ChatSession` binding; omitting it is the missing-binding failure. */
const baseInput = (incidentId: string, chatSessions?: ChatSessionsApi) => ({
	orgId: ORG,
	incidentKind: "error" as const,
	incidentId,
	context: {},
	chatSessions,
})

/** Automation on, everything else default. */
const enableAutomation = Effect.gen(function* () {
	const database = yield* Database
	const nowMs = yield* Clock.currentTimeMillis
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(AiTriageSettings).values({
				orgId: ORG,
				enabled: true,
				maxRunsPerDay: 20,
				updatedAt: nowMs,
			}),
		),
	)
})

/**
 * Both ceilings, explicitly. The reserve is a fraction of the pass ceiling, so a
 * test about it has to pin that number rather than inherit a default whose whole
 * point is to be large.
 */
const enableWithLimits = (maxRunsPerDay: number, maxPassesPerDay: number) =>
	Effect.gen(function* () {
		const database = yield* Database
		const nowMs = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AiTriageSettings).values({
					orgId: ORG,
					enabled: true,
					maxRunsPerDay,
					maxPassesPerDay,
					updatedAt: nowMs,
				}),
			),
		)
	})

/**
 * Stub `ChatSession` namespace: the observable contract of a start is one
 * `beginTurn` call on the investigation's session.
 */
const fakeChatSession = (options?: { readonly busy?: boolean }) => {
	const turns: Array<{ sessionId: string; text: string; origin: unknown }> = []
	const chatSessions: ChatSessionsApi = fakeChatSessions(() => ({
		beginTurn: async (input: { sessionId: string; messageId: string; text: string; origin: unknown }) => {
			turns.push({ sessionId: input.sessionId, text: input.text, origin: input.origin })
			return options?.busy === true
				? undefined
				: { cursor: 0, messageId: input.messageId, turnMessageId: input.messageId }
		},
	}))
	return { turns, chatSessions }
}

const asIssueId = Schema.decodeUnknownSync(ErrorIssueId)

const seedIssue = (issueId: ErrorIssueId, overrides: Partial<PG.InsertRowOf<typeof ErrorIssues>> = {}) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIssues).values({
					id: issueId,
					orgId: ORG,
					fingerprintHash: `fp-${issueId}`,
					serviceName: "maple-cli",
					exceptionType: "@maple/cli/CheckpointCreateError",
					exceptionMessage: "checkpoint schema mismatch",
					topFrame: "checkpoints.ts:735",
					firstSeenAt: now,
					lastSeenAt: now,
					createdAt: now,
					updatedAt: now,
					...overrides,
				}),
			),
		)
	})

/** An error incident under an issue, with the context the errors tick passes. */
const issueInput = (
	incidentId: string,
	issueId: ErrorIssueId,
	chatSessions: ChatSessionsApi | undefined,
	overrides: Record<string, unknown> = {},
) => ({
	orgId: ORG,
	incidentKind: "error" as const,
	incidentId,
	issueId,
	context: {
		reason: "first_seen",
		serviceName: "maple-cli",
		exceptionType: "@maple/cli/CheckpointCreateError",
		exceptionMessage: "checkpoint schema mismatch",
		...overrides,
	},
	chatSessions,
})

const noiseVerdict = (overrides?: Partial<IncidentTriageVerdict>) =>
	new IncidentTriageVerdict({
		disposition: "noise",
		dispositionConfidence: 0.92,
		severity: "low",
		severityConfidence: 0.85,
		userImpact: 0.05,
		matchedPrior: null,
		model: "@cf/cloudflare/clef",
		...overrides,
	})

/** A classifier that answers from a queue and keeps what it was asked. */
const fakeClassifier = (answers: ReadonlyArray<IncidentTriageVerdict | null>) => {
	const queue = [...answers]
	const requests: Array<IncidentTriageRequest> = []
	const layer = Layer.succeed(IncidentClassifier, {
		classify: (request) => {
			requests.push(request)
			return Effect.succeed(queue.shift() ?? null)
		},
	})
	return { requests, layer }
}

describe("maybeEnqueueTriage", () => {
	it.effect("does nothing when the org has not opted in", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const chat = fakeChatSession()
				const result = yield* maybeEnqueueTriage(baseInput("incident-1", chat.chatSessions))
				assert.deepStrictEqual(result, { enqueued: false, reason: "disabled" })
				assert.lengthOf(chat.turns, 0)
			}).pipe(Effect.provide(makeLayer()))

			// holds the daily cap when one org's starts run concurrently
			yield* Effect.gen(function* () {
				yield* enableSettings
				const chat = fakeChatSession()
				// A classifier that yields, so every start has read the quota before any inserts.
				const slowClassifier = Layer.succeed(IncidentClassifier, {
					classify: () => Effect.yieldNow.pipe(Effect.repeat({ times: 5 }), Effect.as(null)),
				})
				// Every statement yields first, as a network round trip would, so the
				// starts interleave between their quota read and their insert.
				const database = yield* Database
				const roundTrips = Layer.succeed(Database, {
					...database,
					execute: (run) =>
						Effect.andThen(
							Effect.yieldNow.pipe(Effect.repeat({ times: 3 })),
							database.execute(run),
						),
				})
				const results = yield* Effect.forEach(
					["incident-1", "incident-2", "incident-3", "incident-4", "incident-5"],
					(id) =>
						maybeEnqueueTriage(baseInput(id, chat.chatSessions)).pipe(
							Effect.provide(Layer.merge(slowClassifier, roundTrips)),
						),
					{ concurrency: "unbounded" },
				)

				assert.strictEqual(Arr.filter(results, (result) => result.enqueued).length, 2)
				assert.strictEqual(Arr.filter(results, (result) => result.reason === "daily_cap").length, 3)
				assert.lengthOf(chat.turns, 2)
			}).pipe(Effect.provide(makeLayer()))

			// force bypasses the enabled flag but still requires a binding
			yield* Effect.gen(function* () {
				const chat = fakeChatSession()
				// No settings row at all: an org that has never touched these settings
				// still gets the full investigation, because how one runs is not a setting.
				const result = yield* maybeEnqueueTriage({
					...baseInput("incident-1", chat.chatSessions),
					force: true,
				})
				assert.isTrue(result.enqueued)
				assert.lengthOf(chat.turns, 1)
			}).pipe(Effect.provide(makeLayer()))

			// does not re-diagnose an issue diagnosed this week, until it regresses
			yield* Effect.gen(function* () {
				yield* enableAutomation
				const chat = fakeChatSession()
				const database = yield* Database
				const nowMs = yield* Clock.currentTimeMillis
				const issueId = asIssueId("00000000-0000-4000-8000-000000000002")
				yield* seedIssue(issueId)

				const first = yield* maybeEnqueueTriage(issueInput("incident-1", issueId, chat.chatSessions))
				assert.isTrue(first.enqueued)
				const firstId = first.investigationId
				assert.isDefined(firstId)
				yield* database.execute((db) =>
					db.run(
						PG.update(Investigations)
							.set({ status: "diagnosed", diagnosedAt: nowMs, updatedAt: nowMs })
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)

				// The next incident under the same issue, half an hour later on the same
				// retry cadence: the diagnosis on file still answers for it.
				const second = yield* maybeEnqueueTriage(issueInput("incident-2", issueId, chat.chatSessions))
				assert.deepStrictEqual(second, {
					enqueued: false,
					reason: "recently_diagnosed",
					priorInvestigationId: firstId,
				})

				// A regression is the one thing that makes that diagnosis stale on purpose.
				const regressed = yield* maybeEnqueueTriage(
					issueInput("incident-3", issueId, chat.chatSessions, { reason: "regression" }),
				)
				assert.isTrue(regressed.enqueued)
				assert.lengthOf(chat.turns, 2)
			}).pipe(Effect.provide(makeLayer()))
		}),
	)

	it.effect("skips confident noise, labels the untriaged issue, and starts nothing", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				yield* enableAutomation
				const chat = fakeChatSession()
				const classifier = fakeClassifier([noiseVerdict()])
				const database = yield* Database
				const issueId = asIssueId("00000000-0000-4000-8000-000000000003")
				yield* seedIssue(issueId)

				const result = yield* maybeEnqueueTriage(
					issueInput("incident-1", issueId, chat.chatSessions, {
						exceptionMessage: "maple is already running (PID 1)",
						occurrenceCount: 1_661_421,
					}),
				).pipe(Effect.provide(classifier.layer))
				assert.deepStrictEqual(result, { enqueued: false, reason: "noise" })
				assert.lengthOf(chat.turns, 0)

				// The classifier was shown what the snapshot knows, reason included.
				assert.lengthOf(classifier.requests, 1)
				assert.deepInclude(classifier.requests[0], {
					serviceName: "maple-cli",
					reason: "first_seen",
					exceptionMessage: "maple is already running (PID 1)",
					occurrenceCount: 1_661_421,
				})

				const rows = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select()
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
				assert.lengthOf(rows, 0)

				// The one write a skip makes: the untriaged issue takes the model's severity,
				// on the timeline, without an escalation.
				const issue = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select()
							.where(($) => [$.id.eq(issueId)]),
					),
				)
				assert.strictEqual(issue[0]?.severity, "low")
				assert.strictEqual(issue[0]?.severitySource, "ai")
				const events = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueEvents)
							.select()
							.where(($) => [$.issueId.eq(issueId), $.type.eq("severity_change")]),
					),
				)
				assert.lengthOf(events, 1)
			}).pipe(Effect.provide(makeLayer()))

			// seeds the run with the model's severity and judges the quota by it
			yield* Effect.gen(function* () {
				yield* enableWithLimits(50, 4)
				const chat = fakeChatSession()
				const database = yield* Database
				const ordinary = (id: string) => maybeEnqueueTriage(baseInput(id, chat.chatSessions))
				assert.isTrue((yield* ordinary("incident-1")).enqueued)
				assert.isTrue((yield* ordinary("incident-2")).enqueued)
				assert.strictEqual((yield* ordinary("incident-3")).reason, "daily_cap")

				// Unclassified by the detector, critical to the model: the reserve is its to spend.
				const classifier = fakeClassifier([
					noiseVerdict({
						disposition: "investigate",
						dispositionConfidence: 0.9,
						severity: "critical",
					}),
				])
				const raised = yield* ordinary("incident-4").pipe(Effect.provide(classifier.layer))
				assert.isTrue(raised.enqueued)
				const row = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select()
							.where(($) => [$.incidentId.eq("incident-4")]),
					),
				)
				assert.strictEqual(row[0]?.snapshotJson?.severity, "critical")
			}).pipe(Effect.provide(makeLayer()))
		}),
	)
})
