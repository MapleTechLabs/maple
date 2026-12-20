import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Clock, ConfigProvider, Effect, Layer, Schema, String as Str } from "effect"
import { InvestigationFreeformSubject, OrgId } from "@maple/domain/http"
import {
	ErrorIssueId,
	ErrorIssuePullRequestId,
	ErrorIssueVerificationId,
	InvestigationId,
} from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AiTriageSettings,
	ErrorIssues,
	ErrorIssueVerifications,
	type ErrorIssueVerificationRow,
	Investigations,
} from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { ChatSessions, type ChatSessionsApi } from "@maple/backend/platform/bindings"
import { fakeChatSessions } from "@maple/backend/testing/chat-sessions-fake"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import {
	type EnqueueFixVerificationInput,
	enqueueFixVerification as enqueue,
} from "./fix-verification-enqueue"
import { InvestigationStarter } from "./InvestigationStarter"

/** The real starter over the test database, holding the session port the input names (or none). */
const enqueueFixVerification = ({
	chatSessions,
	...rest
}: EnqueueFixVerificationInput & { readonly chatSessions?: ChatSessionsApi | undefined }) =>
	enqueue(rest).pipe(
		Effect.provide(
			InvestigationStarter.layer.pipe(
				Layer.provide(
					chatSessions === undefined ? Layer.empty : Layer.succeed(ChatSessions, chatSessions),
				),
			),
		),
	)

const ORG = Schema.decodeSync(OrgId)("org_fix_verification_enqueue")
const PR_URL = "https://github.com/MapleTechLabs/maple/pull/612"
const HOUR = 60 * 60_000

const createdDbs: TestDb[] = []
afterEach(async () => {
	await cleanupTestDbs(createdDbs)
})

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3480",
			MCP_PORT: "3481",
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

/** Stub `ChatSession` namespace: a start is one `beginTurn` on the investigation's session. */
const fakeChatSession = () => {
	const turns: Array<{ sessionId: string; text: string; origin: unknown }> = []
	const chatSessions: ChatSessionsApi = fakeChatSessions(() => ({
		beginTurn: async (input: { sessionId: string; messageId: string; text: string; origin: unknown }) => {
			turns.push({ sessionId: input.sessionId, text: input.text, origin: input.origin })
			return { cursor: 0, messageId: input.messageId, turnMessageId: input.messageId }
		},
	}))
	return { turns, chatSessions }
}

const enableAutomation = (maxRunsPerDay = 20, maxPassesPerDay = 200) =>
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

/** An issue with a merged PR and an open verification window, ready for a verdict. */
const seedVerification = (options: { readonly withIssue?: boolean } = {}) =>
	Effect.gen(function* () {
		const database = yield* Database
		const nowMs = yield* Clock.currentTimeMillis
		const issueId = Schema.decodeSync(ErrorIssueId)(randomUUID())
		if (options.withIssue !== false) {
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssues).values({
						id: issueId,
						orgId: ORG,
						kind: "error",
						fingerprintHash: `fp-${Str.slice(0, 8)(issueId)}`,
						serviceName: "checkout",
						exceptionType: "TypeError",
						exceptionMessage: "undefined is not a function",
						errorLabel: "",
						topFrame: "src/checkout.ts:42",
						workflowState: "verifying",
						severity: "low",
						firstSeenAt: nowMs - 10 * HOUR,
						lastSeenAt: nowMs,
						occurrenceCount: 200,
						seenVersionsJson: ["v1", "v2"],
						createdAt: nowMs,
						updatedAt: nowMs,
					}),
				),
			)
		}
		// Branded through the domain schemas rather than cast: a cast here would
		// happily accept an id shape the real decode rejects.
		const verification: ErrorIssueVerificationRow = {
			id: Schema.decodeSync(ErrorIssueVerificationId)(randomUUID()),
			orgId: ORG,
			issueId,
			pullRequestId: Schema.decodeSync(ErrorIssuePullRequestId)(randomUUID()),
			status: "waiting",
			mergedAt: nowMs - HOUR,
			verifyAfter: nowMs,
			baselineVersionsJson: ["v1", "v2"],
			baselineOccurrenceCount: 200,
			baselineRatePerHour: 20,
			investigationId: null,
			verdict: null,
			verdictNote: null,
			postMergeOccurrenceCount: 0,
			attempt: 0,
			createdAt: nowMs,
			updatedAt: nowMs,
		}
		yield* database.execute((db) => db.run(PG.insertInto(ErrorIssueVerifications).values(verification)))
		return { issueId, verification }
	})

const input = (verification: ErrorIssueVerificationRow, chatSessions?: ChatSessionsApi) => ({
	verification,
	pullRequestUrl: PR_URL,
	postMergeOccurrences: 0,
	staleClientOccurrences: 3,
	chatSessions,
})

/**
 * These outcomes are not interchangeable to the caller. The tick reads
 * `enqueued: false` as "no agent available" and can answer it with a terminal
 * `verified` verdict that auto-closes the issue, so which branch produced it —
 * and whether an investigation row was left behind — is load-bearing.
 */
describe("enqueueFixVerification", () => {
	it.effect("reports daily_cap without starting anything once the quota is spent", () =>
		Effect.gen(function* () {
			// One pass allowed, and one already spent today.
			yield* enableAutomation(1, 1)
			const { verification } = yield* seedVerification()
			const chat = fakeChatSession()
			const database = yield* Database
			const now = yield* Clock.currentTimeMillis
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(Investigations).values({
						id: Schema.decodeSync(InvestigationId)(randomUUID()),
						orgId: ORG,
						status: "investigating",
						seededBy: "system",
						subjectJson: new InvestigationFreeformSubject({
							type: "freeform",
							title: "spent",
							prompt: "spent",
							contextRefs: [],
						}),
						startedAt: now,
						autonomousTurns: 1,
						createdAt: now,
						updatedAt: now,
					}),
				),
			)

			const result = yield* enqueueFixVerification(input(verification, chat.chatSessions))

			assert.strictEqual(result.enqueued, false)
			if (result.enqueued) return
			assert.strictEqual(result.reason, "daily_cap")
			assert.strictEqual(chat.turns.length, 0)
		}).pipe(Effect.provide(makeLayer())),
	)
})
