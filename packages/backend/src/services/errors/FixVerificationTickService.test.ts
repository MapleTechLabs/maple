import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	InvestigationFreeformSubject,
	OrgId,
	verificationVerdictAutoCloses,
	WarehouseQueryError,
} from "@maple/domain/http"
import { ErrorIssueId, InvestigationId } from "@maple/primitives"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIssuePullRequests,
	ErrorIssues,
	ErrorIssueVerifications,
	Investigations,
} from "@maple/db/tables"
import { Array as Arr, ConfigProvider, Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { fakeChatSessionsLayer } from "@maple/backend/testing/chat-sessions-fake"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import {
	WarehouseQueryService,
	type WarehouseQueryServiceApi,
} from "@maple/backend/services/warehouse/WarehouseQueryService"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import {
	FixVerificationTickService,
	splitVersionRows,
	verdictFromInvestigationStatus,
} from "./FixVerificationTickService"
import { InvestigationStarter } from "./InvestigationStarter"
import { IssueFixVerificationService } from "./IssueFixVerificationService"
import { PullRequestLookup } from "./PullRequestLookup"

/**
 * The verdict mapping is deliberately inverted relative to an incident
 * investigation, and that inversion is the whole reason these tests exist: a
 * reader who has not held the question the run was asked will see
 * `inconclusive -> verified` as a bug and "fix" it, and the fix silently
 * auto-closes every issue whose fix did NOT hold. Asserted literally, not
 * derived from the implementation.
 */
describe("verdictFromInvestigationStatus", () => {
	it("reaches the issue-closing verdict from exactly one status", () => {
		// `verified` is the only verdict that closes an issue (for a severity that
		// auto-closes at all), so the set of statuses producing it is the blast
		// radius of this mapping. Pinned as a set: widening it is how a failed fix
		// gets closed automatically.
		const verifying = Arr.filter(
			["diagnosed", "inconclusive", "failed", "investigating", "cancelled"],
			(status) => verdictFromInvestigationStatus(status).verdict === "verified",
		)
		assert.deepStrictEqual(verifying, ["inconclusive"])
		assert.strictEqual(verificationVerdictAutoCloses("low"), true)
		assert.strictEqual(verificationVerdictAutoCloses("critical"), false)
	})
})

describe("splitVersionRows", () => {
	it("keeps a count of occurrences that report no build", () => {
		// The old code discarded these rows entirely, so a service that never
		// reports `service.version` looked identical to one that went silent — and
		// with a usable pre-merge rate the no-agent fallback then wrote `verified`
		// and auto-closed the issue while the error was still firing.
		const split = splitVersionRows([{ serviceVersion: "", count: 17 }], ["v1"], 1000)
		assert.strictEqual(split.unattributed, 17)
		assert.strictEqual(split.postMerge, 0)
	})
})

const ORG = Schema.decodeSync(OrgId)("org_verification_tick")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_verification_tick_other")
const DAY = 24 * 60 * 60_000
const NOW = 1_750_000_000_000
const PR_URL = "https://github.com/MapleTechLabs/maple/pull/612"

const createdDbs: TestDb[] = []
afterEach(async () => {
	await cleanupTestDbs(createdDbs)
})

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3478",
			MCP_PORT: "3479",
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

const unexpected = () => Effect.die(new Error("unexpected warehouse call"))

/** A warehouse whose every occurrence read fails, as a quarantined or broken org's does. */
const failingWarehouse: WarehouseQueryServiceApi = makeWarehouseServiceStub({
	query: unexpected,
	rawSqlQuery: unexpected,
	crossOrgQuery: unexpected,
	compiledQuery: () =>
		Effect.fail(
			new WarehouseQueryError({
				message: "warehouse unavailable",
				pipeName: "fixVerificationOccurrences",
			}),
		),
	compiledQueryFirst: unexpected,
	ingest: () => Effect.void,
	asExecutor: () => {
		throw new Error("asExecutor is not supported by this test stub")
	},
})

const makeTickLayer = (
	warehouse: WarehouseQueryServiceApi = failingWarehouse,
	options?: {
		readonly begunSessions?: Array<string>
	},
) => {
	const databaseLive = createTestDb(createdDbs).layer
	const actorsLive = ErrorActorsService.layer.pipe(Layer.provide(databaseLive))
	const workflowLive = Layer.effect(ErrorIssueWorkflowService, ErrorIssueWorkflowService.make).pipe(
		Layer.provide(AuditLogService.layerMemory),
		Layer.provide(databaseLive),
		Layer.provide(actorsLive),
	)
	const verificationLive = Layer.effect(IssueFixVerificationService, IssueFixVerificationService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				databaseLive,
				Env.layer.pipe(Layer.provide(testConfig())),
				actorsLive,
				workflowLive,
				PullRequestLookup.none,
			),
		),
	)
	const chatSessionsLayer =
		options?.begunSessions === undefined
			? Layer.empty
			: fakeChatSessionsLayer((sessionId) => ({
					beginTurn: async (input) => {
						options.begunSessions!.push(sessionId)
						return {
							cursor: 1,
							messageId: input.messageId,
							turnMessageId: `turn_${input.messageId}`,
						}
					},
				}))
	const starterLayer = InvestigationStarter.layer.pipe(
		Layer.provide(Layer.mergeAll(databaseLive, chatSessionsLayer)),
	)
	const tickLive = Layer.effect(FixVerificationTickService, FixVerificationTickService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				databaseLive,
				verificationLive,
				Layer.succeed(WarehouseQueryService, warehouse),
				starterLayer,
			),
		),
	)
	return Layer.mergeAll(tickLive, verificationLive, databaseLive)
}

/** An issue in review whose linked PR merged 30 days ago, so its window has long closed. */
const seedOverdueVerificationIn = Effect.fnUntraced(function* (org: OrgId) {
	const database = yield* Database
	const verification = yield* IssueFixVerificationService
	const issueId = Schema.decodeSync(ErrorIssueId)(randomUUID())
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(ErrorIssues).values({
				id: issueId,
				orgId: org,
				kind: "error",
				fingerprintHash: `fp-${issueId}`,
				serviceName: "checkout",
				exceptionType: "TypeError",
				exceptionMessage: "undefined is not a function",
				errorLabel: "",
				topFrame: "src/checkout.ts:42",
				workflowState: "in_review",
				severity: "low",
				firstSeenAt: NOW - 40 * DAY,
				lastSeenAt: NOW - 31 * DAY,
				occurrenceCount: 200,
				seenVersionsJson: ["v1"],
				createdAt: NOW - 40 * DAY,
				updatedAt: NOW - 31 * DAY,
			}),
		),
	)
	yield* verification.linkPullRequest(org, null, issueId, PR_URL, "agent")
	yield* verification.onPullRequestEvent({
		orgId: org,
		provider: "github",
		externalRepoId: "999",
		repoFullName: "MapleTechLabs/maple",
		number: 612,
		action: "closed",
		url: PR_URL,
		title: "Fix the checkout crash",
		body: null,
		authorLogin: "octocat",
		merged: true,
		mergeCommitSha: "abc123",
		mergedAtMs: NOW - 30 * DAY,
	})
	return issueId
})
const seedOverdueVerification = seedOverdueVerificationIn(ORG)

const verificationOf = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssueVerifications)
					.select("status", "verifyAfter", "updatedAt")
					.where(($) => [$.issueId.eq(issueId)]),
			),
		)
		return rows[0]
	})

describe("FixVerificationTickService.runTick", () => {
	// The link's URL goes into the verification agent's prompt, so it must be this org's link.
	it.effect("treats a row pointing at another org's pull request link as having none", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const tick = yield* FixVerificationTickService
			const database = yield* Database
			const issueId = yield* seedOverdueVerification
			const otherIssueId = yield* seedOverdueVerificationIn(OTHER_ORG)
			const otherLinks = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssuePullRequests)
						.select("id")
						.where(($) => [$.orgId.eq(OTHER_ORG), $.issueId.eq(otherIssueId)]),
				),
			)
			const otherLink = otherLinks[0]
			assert.isDefined(otherLink)
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssueVerifications)
						.set({ pullRequestId: otherLink.id })
						.where(($) => [$.orgId.eq(ORG), $.issueId.eq(issueId)]),
				),
			)

			yield* tick.runTick
			assert.strictEqual((yield* verificationOf(issueId))?.status, "abandoned")
			// The other org's own row is untouched by it: its occurrences could not be read, so it waits.
			assert.strictEqual((yield* verificationOf(otherIssueId))?.status, "waiting")
		}).pipe(Effect.provide(makeTickLayer())),
	)

	it.effect("re-checks post-merge occurrences before settling a running verification in runTick", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const tick = yield* FixVerificationTickService
			const { issueId } = yield* seedRunningVerification({ investigationStatus: "inconclusive" })

			const result = yield* tick.runTick
			assert.strictEqual(result.verdictsApplied, 1)
			assert.strictEqual((yield* verificationOf(issueId))?.status, "not_fixed")
		}).pipe(Effect.provide(makeTickLayer(warehouseReturning([{ serviceVersion: "v2", count: 4 }])))),
	)

	it.effect(
		"claims a waiting verification before enqueuing so concurrent ticks start at most one investigation",
		() => {
			const begunSessions: Array<string> = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				const tick = yield* FixVerificationTickService
				const database = yield* Database
				const issueId = yield* seedOverdueVerification
				const [row] = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueVerifications)
							.select("id")
							.where(($) => [$.orgId.eq(ORG), $.issueId.eq(issueId)])
							.limit(1),
					),
				)
				assert.isDefined(row)

				yield* Effect.all([tick.runTick, tick.verifyOne(ORG, row.id), tick.runTick], {
					concurrency: 3,
				})

				const investigations = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select("id")
							.where(($) => [$.orgId.eq(ORG), $.issueId.eq(issueId)]),
					),
				)
				assert.lengthOf(investigations, 1)
				assert.lengthOf(begunSessions, 1)
				assert.strictEqual((yield* verificationOf(issueId))?.status, "running")
			}).pipe(Effect.provide(makeTickLayer(warehouseReturning([]), { begunSessions })))
		},
	)
})

const warehouseReturning = (
	rows: ReadonlyArray<{ readonly serviceVersion: string; readonly count: number }>,
): WarehouseQueryServiceApi =>
	makeWarehouseServiceStub({
		query: unexpected,
		rawSqlQuery: unexpected,
		crossOrgQuery: unexpected,
		compiledQuery: () => Effect.succeed(rows as never),
		compiledQueryFirst: unexpected,
		ingest: () => Effect.void,
		asExecutor: () => {
			throw new Error("asExecutor is not supported by this test stub")
		},
	})

const seedRunningVerification = Effect.fnUntraced(function* (options?: {
	readonly investigationStatus?: "inconclusive" | "diagnosed" | "failed" | "investigating"
	readonly baselineRatePerHour?: number
	readonly rawReportJson?: unknown
}) {
	const database = yield* Database
	const issueId = yield* seedOverdueVerification
	const [row] = yield* database.execute((db) =>
		db.run(
			PG.from(ErrorIssueVerifications)
				.select("id")
				.where(($) => [$.orgId.eq(ORG), $.issueId.eq(issueId)])
				.limit(1),
		),
	)
	assert.isDefined(row)
	const investigationId = Schema.decodeSync(InvestigationId)(randomUUID())
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(Investigations).values({
				id: investigationId,
				orgId: ORG,
				status: options?.investigationStatus ?? "inconclusive",
				seededBy: "system",
				subjectJson: new InvestigationFreeformSubject({
					type: "freeform",
					title: "Fix verification",
					prompt: "Verify fix",
					contextRefs: [],
				}),
				startedAt: NOW - 120_000,
				autonomousTurns: 1,
				createdAt: NOW - 120_000,
				updatedAt: NOW - 60_000,
			}),
		),
	)
	if (options?.rawReportJson !== undefined) {
		yield* database.execute((db) =>
			db.execute(
				Orm.sql`UPDATE investigations SET report_json = ${JSON.stringify(options.rawReportJson)}::jsonb WHERE id = ${investigationId}`,
			),
		)
	}
	yield* database.execute((db) =>
		db.run(
			PG.update(ErrorIssueVerifications)
				.set({
					status: "running",
					investigationId,
					...Option.match(Option.fromUndefinedOr(options?.baselineRatePerHour), {
						onNone: () => undefined,
						onSome: (baselineRatePerHour) => ({ baselineRatePerHour }),
					}),
				})
				.where(($) => [$.orgId.eq(ORG), $.id.eq(row.id)]),
		),
	)
	return { issueId, verificationId: row.id }
})

describe("FixVerificationTickService.verifyOne", () => {
	it.effect("settles a running verification to verified even with malformed reportJson", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const tick = yield* FixVerificationTickService
			const { issueId, verificationId } = yield* seedRunningVerification({ rawReportJson: {} })

			const next = yield* tick.verifyOne(ORG, verificationId)
			assert.deepStrictEqual(next, { nextAtMs: null })
			assert.strictEqual((yield* verificationOf(issueId))?.status, "verified")
		}).pipe(Effect.provide(makeTickLayer(warehouseReturning([])))),
	)

	it.effect("refutes a running verification when post-merge occurrences arrived during investigation", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const tick = yield* FixVerificationTickService
			const { issueId, verificationId } = yield* seedRunningVerification()

			const next = yield* tick.verifyOne(ORG, verificationId)
			assert.deepStrictEqual(next, { nextAtMs: null })
			assert.strictEqual((yield* verificationOf(issueId))?.status, "not_fixed")
		}).pipe(Effect.provide(makeTickLayer(warehouseReturning([{ serviceVersion: "v2", count: 3 }])))),
	)

	it.effect("holds a running verification inconclusive when unattributed occurrences arrived", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const tick = yield* FixVerificationTickService
			const { issueId, verificationId } = yield* seedRunningVerification()

			const next = yield* tick.verifyOne(ORG, verificationId)
			assert.strictEqual((yield* verificationOf(issueId))?.status, "waiting")
			assert.isNotNull(next.nextAtMs)
		}).pipe(Effect.provide(makeTickLayer(warehouseReturning([{ serviceVersion: "", count: 5 }])))),
	)

	it.effect(
		"holds a running verification inconclusive when baseline rate is zero and no stale clients exist",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				const tick = yield* FixVerificationTickService
				const { issueId, verificationId } = yield* seedRunningVerification({ baselineRatePerHour: 0 })

				const next = yield* tick.verifyOne(ORG, verificationId)
				assert.strictEqual((yield* verificationOf(issueId))?.status, "waiting")
				assert.isNotNull(next.nextAtMs)
			}).pipe(Effect.provide(makeTickLayer(warehouseReturning([])))),
	)
})
