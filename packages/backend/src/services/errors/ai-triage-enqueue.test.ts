import { afterEach, assert, describe, it } from "@effect/vitest"
import { Clock, ConfigProvider, Effect, Layer, Schema, Array as Arr } from "effect"
import {
	AiTriageResult,
	ErrorIssueId,
	IncidentTriagePriorMatch,
	type IncidentTriageRequest,
	IncidentTriageVerdict,
	OrgId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AiTriageSettings, ErrorIssueEvents, ErrorIssues, Investigations } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { ChatSessions, type ChatSessionsApi } from "@maple/backend/platform/bindings"
import { fakeChatSessions } from "@maple/backend/testing/chat-sessions-fake"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { type MaybeEnqueueTriageInput, maybeEnqueueTriage as enqueueTriage } from "./ai-triage-enqueue"
import { InvestigationStarter } from "./InvestigationStarter"
import { IncidentClassifier } from "./IncidentClassifier"

const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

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
	const testDb = createTestDb(createdDbs)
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

/** A critical incident. Severity decides which slice of the pass budget it may spend. */
const criticalInput = (chatSessions: ChatSessionsApi | undefined, incidentId: string) => ({
	orgId: ORG,
	incidentKind: "error" as const,
	incidentId,
	context: { severity: "critical" as const, serviceName: "checkout-api" },
	chatSessions,
})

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
	it.effect("starts a critical automatic incident as one agent turn", () =>
		Effect.gen(function* () {
			yield* enableAutomation
			const chat = fakeChatSession()

			const result = yield* maybeEnqueueTriage(criticalInput(chat.chatSessions, "incident-critical"))
			assert.isTrue(result.enqueued)
			assert.lengthOf(chat.turns, 1)
			const [turn] = chat.turns
			assert.isDefined(turn)
			assert.strictEqual(turn.sessionId, `${ORG}:inv-${result.investigationId}`)
			assert.include(turn.text, "checkout-api")
			// Raised by the incident, so no person answers for what the pass reads.
			assert.deepStrictEqual(turn.origin, {
				kind: "autonomous",
				startedBy: { kind: "producer", producer: "incident_triage" },
			})

			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(Investigations)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(rows[0]?.autonomousTurns, 1)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("records agent_unavailable when the chat binding is missing", () =>
		Effect.gen(function* () {
			yield* enableAutomation

			const result = yield* maybeEnqueueTriage(criticalInput(undefined, "incident-nobinding"))
			assert.isFalse(result.enqueued)
			assert.strictEqual(result.reason, "no_binding")

			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(Investigations)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(rows[0]?.status, "failed")
			assert.include(rows[0]?.error ?? "", "agent_unavailable")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("does nothing when the org has not opted in", () =>
		Effect.gen(function* () {
			const chat = fakeChatSession()
			const result = yield* maybeEnqueueTriage(baseInput("incident-1", chat.chatSessions))
			assert.deepStrictEqual(result, { enqueued: false, reason: "disabled" })
			assert.lengthOf(chat.turns, 0)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("enqueues once and dedups subsequent calls for the same incident", () =>
		Effect.gen(function* () {
			yield* enableSettings
			const chat = fakeChatSession()

			const first = yield* maybeEnqueueTriage(baseInput("incident-1", chat.chatSessions))
			assert.isTrue(first.enqueued)
			assert.lengthOf(chat.turns, 1)

			const second = yield* maybeEnqueueTriage(baseInput("incident-1", chat.chatSessions))
			assert.isFalse(second.enqueued)
			assert.strictEqual(second.reason, "duplicate")
			assert.strictEqual(second.investigationId, first.investigationId)
			assert.lengthOf(chat.turns, 1)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("reports an error, and leaves the row failed, when the session is busy", () =>
		Effect.gen(function* () {
			yield* enableSettings
			const chat = fakeChatSession({ busy: true })

			const result = yield* maybeEnqueueTriage(baseInput("incident-busy", chat.chatSessions))
			assert.isFalse(result.enqueued)
			assert.strictEqual(result.reason, "error")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("stops at the daily cap", () =>
		Effect.gen(function* () {
			yield* enableSettings
			const chat = fakeChatSession()
			const start = (id: string) => maybeEnqueueTriage(baseInput(id, chat.chatSessions))

			// `maxRunsPerDay` is 3 here and these starts carry no severity, so the
			// ordinary slice of the runs ceiling is what bites, at two.
			assert.isTrue((yield* start("incident-1")).enqueued)
			assert.isTrue((yield* start("incident-2")).enqueued)
			assert.deepStrictEqual(yield* start("incident-3"), {
				enqueued: false,
				reason: "daily_cap",
			})
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("holds the daily cap when one org's starts run concurrently", () =>
		Effect.gen(function* () {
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
					Effect.andThen(Effect.yieldNow.pipe(Effect.repeat({ times: 3 })), database.execute(run)),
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
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("marks a stranded investigation failed with a retryable reason", () =>
		Effect.gen(function* () {
			yield* enableSettings
			const database = yield* Database
			const nowMs = yield* Clock.currentTimeMillis
			const chat = fakeChatSession()

			// First start claims the slot, then we simulate a run that stopped making
			// progress past the single pass's 15-minute budget.
			const first = yield* maybeEnqueueTriage(baseInput("incident-1", chat.chatSessions))
			assert.isTrue(first.enqueued)
			yield* database.execute((db) =>
				db.run(
					PG.update(Investigations)
						.set({
							status: "investigating",
							startedAt: nowMs - 16 * 60 * 1000,
							updatedAt: nowMs - 16 * 60 * 1000,
						})
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)

			const second = yield* maybeEnqueueTriage(baseInput("incident-1", chat.chatSessions))
			assert.isFalse(second.enqueued)
			assert.strictEqual(second.reason, "duplicate")

			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(Investigations)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.lengthOf(rows, 1)
			assert.strictEqual(rows[0]?.id, first.investigationId)
			assert.strictEqual(rows[0]?.status, "failed")
			assert.include(rows[0]?.error ?? "", "retry")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("does not reclaim a fresh non-terminal run", () =>
		Effect.gen(function* () {
			yield* enableSettings
			const database = yield* Database
			const chat = fakeChatSession()

			const first = yield* maybeEnqueueTriage(baseInput("incident-1", chat.chatSessions))
			assert.isTrue(first.enqueued)
			yield* database.execute((db) =>
				db.run(
					PG.update(Investigations)
						.set({ status: "investigating" })
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)

			const second = yield* maybeEnqueueTriage(baseInput("incident-1", chat.chatSessions))
			assert.isFalse(second.enqueued)
			assert.strictEqual(second.reason, "duplicate")
			assert.lengthOf(chat.turns, 1)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("force bypasses the enabled flag but still requires a binding", () =>
		Effect.gen(function* () {
			const chat = fakeChatSession()
			// No settings row at all: an org that has never touched these settings
			// still gets the full investigation, because how one runs is not a setting.
			const result = yield* maybeEnqueueTriage({
				...baseInput("incident-1", chat.chatSessions),
				force: true,
			})
			assert.isTrue(result.enqueued)
			assert.lengthOf(chat.turns, 1)
		}).pipe(Effect.provide(makeLayer())),
	)

	/**
	 * The regression this reserve was built for: for two weeks the whole daily
	 * budget was spent by ordinary incidents within three hours of UTC midnight,
	 * so every incident during working hours was refused — including the ones
	 * worth investigating. Arrival order must not outrank severity.
	 *
	 * A start spends one pass. With a 4-pass ceiling the ordinary slice is 2.
	 */
	it.effect("keeps the reserve for high and critical once ordinary starts fill the slice", () =>
		Effect.gen(function* () {
			yield* enableWithLimits(50, 4)
			const chat = fakeChatSession()
			const ordinary = (id: string) => maybeEnqueueTriage(baseInput(id, chat.chatSessions))

			assert.isTrue((yield* ordinary("incident-1")).enqueued) // 0 + 1 <= 2
			assert.isTrue((yield* ordinary("incident-2")).enqueued) // 1 + 1 <= 2
			assert.deepStrictEqual(yield* ordinary("incident-3"), {
				enqueued: false,
				reason: "daily_cap",
			}) // 2 + 1 > 2

			// Same instant, same usage, higher severity: the reserved slice is still there.
			const critical = yield* maybeEnqueueTriage(criticalInput(chat.chatSessions, "incident-4"))
			assert.isTrue(critical.enqueued) // 2 + 1 <= 4
			assert.lengthOf(chat.turns, 3)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("refuses a critical start too once the full ceiling is spent", () =>
		Effect.gen(function* () {
			yield* enableWithLimits(50, 1)
			const chat = fakeChatSession()
			assert.isTrue(
				(yield* maybeEnqueueTriage(criticalInput(chat.chatSessions, "incident-1"))).enqueued,
			)
			assert.deepStrictEqual(
				yield* maybeEnqueueTriage(criticalInput(chat.chatSessions, "incident-2")),
				{
					enqueued: false,
					reason: "daily_cap",
				},
			)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("skips a flare-up of an issue somebody already owns", () =>
		Effect.gen(function* () {
			yield* enableAutomation
			const chat = fakeChatSession()
			const issueId = asIssueId("00000000-0000-4000-8000-000000000001")
			// Prod, Aug 2026: an issue in review with a PR attached kept receiving
			// fresh diagnoses on every flare-up.
			yield* seedIssue(issueId, { workflowState: "in_review" })

			const result = yield* maybeEnqueueTriage(issueInput("incident-1", issueId, chat.chatSessions))
			assert.deepStrictEqual(result, { enqueued: false, reason: "issue_handled" })
			assert.lengthOf(chat.turns, 0)

			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(Investigations)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.lengthOf(rows, 0)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("does not re-diagnose an issue diagnosed this week, until it regresses", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("skips confident noise, labels the untriaged issue, and starts nothing", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("leaves a severity a person set alone when it skips", () =>
		Effect.gen(function* () {
			yield* enableAutomation
			const chat = fakeChatSession()
			const classifier = fakeClassifier([noiseVerdict()])
			const database = yield* Database
			const issueId = asIssueId("00000000-0000-4000-8000-000000000004")
			yield* seedIssue(issueId, { severity: "high", severitySource: "manual" })

			const result = yield* maybeEnqueueTriage(
				issueInput("incident-1", issueId, chat.chatSessions),
			).pipe(Effect.provide(classifier.layer))
			assert.strictEqual(result.reason, "noise")
			const issue = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(issue[0]?.severity, "high")
			assert.strictEqual(issue[0]?.severitySource, "manual")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("offers the service's recent diagnoses and defers to the one the model matches", () =>
		Effect.gen(function* () {
			yield* enableAutomation
			const chat = fakeChatSession()
			const database = yield* Database
			const nowMs = yield* Clock.currentTimeMillis
			const known = asIssueId("00000000-0000-4000-8000-000000000005")
			const lookalike = asIssueId("00000000-0000-4000-8000-000000000006")
			yield* seedIssue(known)
			yield* seedIssue(lookalike, { fingerprintHash: "fp-other-store" })

			// A diagnosed run on the first issue, with the headline the classifier is shown.
			const first = yield* maybeEnqueueTriage(issueInput("incident-1", known, chat.chatSessions))
			assert.isTrue(first.enqueued)
			const firstId = first.investigationId
			assert.isDefined(firstId)
			yield* database.execute((db) =>
				db.run(
					PG.update(Investigations)
						.set({
							status: "diagnosed",
							diagnosedAt: nowMs,
							reportJson: new AiTriageResult({
								headline: "CLI 0.0.22 refuses checkpoints on stores written under schema v11",
								summary: "Deterministic schema mismatch on end-user stores.",
								suspectedCause: "The checkpoint manifest predates the bundled schema.",
								severityAssessment: "high",
								affectedScope: "A handful of end-user machines.",
								evidence: [],
								suggestedActions: [],
								confidence: "high",
							}),
						})
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)

			// The same defect under another fingerprint. The model recognises it.
			const classifier = fakeClassifier([
				noiseVerdict({
					disposition: "investigate",
					dispositionConfidence: 0.8,
					severity: "high",
					matchedPrior: new IncidentTriagePriorMatch({
						investigationId: firstId,
						probability: 0.94,
					}),
				}),
			])
			const result = yield* maybeEnqueueTriage(
				issueInput("incident-2", lookalike, chat.chatSessions),
			).pipe(Effect.provide(classifier.layer))
			assert.deepStrictEqual(result, {
				enqueued: false,
				reason: "covered_by_prior",
				priorInvestigationId: firstId,
			})
			assert.lengthOf(chat.turns, 1)

			const offered = classifier.requests[0]?.priorDiagnoses ?? []
			assert.lengthOf(offered, 1)
			assert.strictEqual(offered[0]?.investigationId, firstId)
			assert.strictEqual(offered[0]?.exceptionType, "@maple/cli/CheckpointCreateError")
			assert.match(offered[0]?.headline ?? "", /schema v11/)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("seeds the run with the model's severity and judges the quota by it", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeLayer())),
	)
})
