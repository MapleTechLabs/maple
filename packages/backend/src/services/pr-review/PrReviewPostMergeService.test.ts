/**
 * The post-merge tick over a real PGlite: a due row is looked at once however many ticks overlap,
 * and a read that fails is retried rather than reported as a clean deploy.
 */
import { assert, describe, it } from "@effect/vitest"
import {
	GitCommitSha,
	PrReviewHotFile,
	PrReviewId,
	PrReviewOperationTraffic,
	PrReviewTelemetry,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviews } from "@maple/db/tables"
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { WorkflowEngine } from "effect/workflow"
import { PostMergeWorkflow, postMergeWorkflowLayer } from "./post-merge-workflow"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { useFreshTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import {
	asOrgId,
	asUserId,
	testRepoLayer,
	upsertReposFor,
} from "@maple/backend/services/integrations/vcs/__tests__/harness"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { VcsProviderRegistry } from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { PrReviewPostMergeService } from "./PrReviewPostMergeService"
import {
	PrReviewTelemetryReadError,
	PrReviewTelemetryService,
	type PrReviewTelemetryServiceApi,
} from "./telemetry/PrReviewTelemetryService"

const freshDb = useFreshTestDb()

const orgId = asOrgId("org_post_merge")
const reviewId = Schema.decodeSync(PrReviewId)("6f1d2c3a-4b5e-4f60-8a71-92b3c4d5e6f7")
const HEAD = Schema.decodeSync(GitCommitSha)("1111111111111111111111111111111111111111")
const MERGED_AT = Date.parse("2026-10-01T10:00:00Z")
const DEPLOYED_AT = MERGED_AT + 20 * 60_000

const facts = new PrReviewTelemetry({
	windowDays: 7,
	services: ["api"],
	contractBreaks: [],
	hotFiles: [
		new PrReviewHotFile({
			path: "src/checkout.ts",
			perDay: 24_000,
			operations: [
				new PrReviewOperationTraffic({
					service: "api",
					spanName: "POST /checkout",
					perDay: 24_000,
					errorRate: 0,
					p95Ms: 200,
				}),
			],
		}),
	],
	linkedIssues: [],
	costNotes: [],
	added: [],
	removed: [],
})

const telemetryFake = (options: { readonly failOperations: boolean }): PrReviewTelemetryServiceApi => ({
	analyze: () => Effect.undefined,
	commitTimes: () => Effect.succeed(new Map()),
	deploymentsSince: () =>
		Effect.succeed([
			{
				service: "api",
				environment: "production",
				commitSha: "ccc",
				firstSeen: DateTime.makeUnsafe(DEPLOYED_AT),
			},
		]),
	operationsIn: () =>
		options.failOperations
			? Effect.fail(new PrReviewTelemetryReadError({ message: "could not read operation window" }))
			: Effect.succeed([
					{ service: "api", spanName: "POST /checkout", count: 1_000, errorCount: 0, p95Ms: 200 },
				]),
	issueCountsIn: () => Effect.succeed(new Map()),
	issuesFirstSeenSince: () => Effect.succeed([]),
	attributeKeysIn: () => Effect.succeed(new Set(["http.route"])),
})

const layerFor = (
	testDb: TestDb,
	posted: Array<string>,
	options: { readonly failOperations: boolean },
	telemetry: PrReviewTelemetryServiceApi = telemetryFake(options),
) => {
	const unused = () => Effect.die("not used by the post-merge tick")
	const provider: VcsProviderClient = {
		fetchRefusedPushes: unused,
		repositorySizeBytes: unused,
		fetchTreeFiles: unused,
		fetchBlobText: unused,
		fetchWorkflowJobAnnotations: unused,
		streamWorkflowJobLog: () => Stream.die("not used by the review service"),
		canReadRuleSuites: unused,
		canReadWorkflowLogs: unused,
		fetchBillingUsage: unused,
		installationSettingsUrl: () => "https://github.com/settings/installations/1",
		id: "github",
		reviewerMention: "@maple-review-bot",
		webhookSignatureHeader: "x-hub-signature-256",
		webhookToJobs: unused,
		fetchRepositories: unused,
		fetchCommits: unused,
		fetchBranches: unused,
		fetchCommit: unused,
		fetchPullRequests: unused,
		fetchPullRequest: unused,
		fetchPullRequestFiles: unused,
		fetchReviewThreads: unused,
		resolveReviewThread: unused,
		unresolveReviewThread: unused,
		hideEarlierComments: unused,
		fetchChangesSince: unused,
		fetchPullRequestHead: unused,
		postPullRequestReply: (_installation, _repo, input) =>
			Effect.sync(() => {
				posted.push(input.body)
				return { url: "https://github.com/octo/repo/pull/612#issuecomment-2" }
			}),
		reactToComment: unused,
		fetchCommenterPermission: unused,
		commitFiles: unused,
		fetchPullRequestContext: unused,
		publishPullRequestReview: unused,
		withdrawPullRequestApprovals: unused,
		writePullRequestCheck: unused,
		writePullRequestSummaryComment: unused,
		searchCode: unused,
		resolveRef: unused,
		fetchCloneCredentials: unused,
		fetchSourceFile: unused,
	}
	return Layer.effect(PrReviewPostMergeService, PrReviewPostMergeService.make).pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				testRepoLayer(testDb),
				testDb.layer,
				Layer.succeed(VcsProviderRegistry, {
					ids: ["github"],
					resolve: () => Effect.succeed(provider),
				}),
				Layer.succeed(PrReviewTelemetryService, telemetry),
			),
		),
	)
}

/** A connected repository with one merged, reviewed pull request whose look is due. */
const seedDueReview = Effect.gen(function* () {
	const repo = yield* VcsRepository
	yield* repo.upsertInstallation({
		orgId,
		provider: "github",
		externalInstallationId: "42",
		accountLogin: "octo",
		accountType: "organization",
		externalAccountId: "100",
		accountAvatarUrl: null,
		repositorySelection: "all",
		installedByUserId: asUserId("user_1"),
	})
	yield* upsertReposFor(repo, "42", [
		{
			externalRepoId: "7",
			owner: "octo",
			name: "repo",
			fullName: "octo/repo",
			defaultBranch: "main",
			htmlUrl: "https://github.com/octo/repo",
			isPrivate: true,
			isArchived: false,
		},
	])
	const repositoryId = Option.getOrThrow(yield* repo.resolveRepository(orgId, "github", "7")).id
	const db = yield* Database
	yield* db.execute((client) =>
		client.run(
			PG.insertInto(PrReviews).values({
				id: reviewId,
				orgId,
				repositoryId,
				number: 612,
				headSha: HEAD,
				url: "https://github.com/octo/repo/pull/612",
				status: "completed",
				telemetryJson: facts,
				mergedAt: MERGED_AT,
				mergeCommitSha: "ccc",
				postMergeStatus: "waiting",
				postMergeAfter: MERGED_AT,
				createdAt: MERGED_AT,
				updatedAt: MERGED_AT,
			}),
		),
	)
})

const rowState = Effect.gen(function* () {
	const db = yield* Database
	const rows = yield* db.execute((client) =>
		client.run(
			PG.from(PrReviews)
				.select(($) => ({ status: $.postMergeStatus, after: $.postMergeAfter }))
				.where(($) => [$.id.eq(reviewId)]),
		),
	)
	return rows[0]
})

describe("post-merge workflow wakes", () => {
	const wake = { orgId, reviewId, commentAttempt: 0, dueAt: MERGED_AT, mode: "active" } as const

	it.effect("seeds global and scoped deadlines and ignores stale or early alarms", () => {
		const testDb = freshDb()
		const posted: Array<string> = []
		return Effect.gen(function* () {
			yield* seedDueReview
			const service = yield* PrReviewPostMergeService
			const other = asOrgId("org_other")
			yield* TestClock.setTime(MERGED_AT - 66 * 60_000)
			assert.deepStrictEqual(yield* service.upcoming(orgId), [])
			yield* TestClock.setTime(MERGED_AT - 60_000)
			assert.deepStrictEqual(yield* service.upcoming(other), [])
			assert.deepStrictEqual(yield* service.upcoming(), [
				{ orgId, reviewId, commentAttempt: 0, dueAt: MERGED_AT },
			])
			assert.deepStrictEqual(yield* service.upcoming(orgId), [
				{ orgId, reviewId, commentAttempt: 0, dueAt: MERGED_AT },
			])
			assert.equal(yield* service.wake(wake), MERGED_AT)
			yield* TestClock.setTime(DEPLOYED_AT + 70 * 60_000)
			assert.deepStrictEqual(yield* service.upcoming(orgId), [])
			assert.isNull(yield* service.wake({ ...wake, orgId: other }))
			assert.isNull(yield* service.wake({ ...wake, commentAttempt: 1 }))
			assert.deepStrictEqual(yield* rowState, { status: "waiting", after: MERGED_AT })
			assert.lengthOf(posted, 0)
		}).pipe(Effect.provide(layerFor(testDb, posted, { failOperations: false })))
	})

	it.effect("retired shadow timers leave due rows to cron", () => {
		const testDb = freshDb()
		const posted: Array<string> = []
		return Effect.gen(function* () {
			yield* seedDueReview
			const service = yield* PrReviewPostMergeService
			const shadow = { ...wake, mode: "shadow" } as const
			yield* TestClock.setTime(DEPLOYED_AT + 65 * 60_000)
			assert.isNull(yield* service.wake(shadow))
			assert.deepStrictEqual(yield* rowState, { status: "waiting", after: MERGED_AT })
			assert.lengthOf(posted, 0)
			yield* service.runTick
			assert.lengthOf(posted, 1)
		}).pipe(Effect.provide(layerFor(testDb, posted, { failOperations: false })))
	})

	it.effect("the active workflow retries a missing deploy and reports after rollups without cron", () => {
		const testDb = freshDb()
		const posted: Array<string> = []
		const fake = telemetryFake({ failOperations: false })
		const telemetry: PrReviewTelemetryServiceApi = {
			...fake,
			deploymentsSince: (org, services, since, now) =>
				DateTime.toEpochMillis(now) < DEPLOYED_AT
					? Effect.succeed([])
					: fake.deploymentsSince(org, services, since, now),
		}
		return Effect.gen(function* () {
			yield* seedDueReview
			const service = yield* PrReviewPostMergeService
			const layer = postMergeWorkflowLayer((input) => service.wake(input).pipe(Effect.orDie)).pipe(
				Layer.provideMerge(WorkflowEngine.layerMemory),
			)
			yield* TestClock.setTime(MERGED_AT)
			yield* Effect.gen(function* () {
				yield* PostMergeWorkflow.execute(wake, { discard: true })
				yield* TestClock.adjust("1 minute")
				assert.equal((yield* rowState)?.after, MERGED_AT + 30 * 60_000)
				yield* TestClock.adjust("30 minutes")
				assert.equal((yield* rowState)?.after, DEPLOYED_AT + 65 * 60_000)
				assert.lengthOf(posted, 0)
				yield* TestClock.adjust("55 minutes")
				yield* PostMergeWorkflow.execute(wake)
				assert.equal((yield* rowState)?.status, "reported")
				assert.lengthOf(posted, 1)
			}).pipe(Effect.provide(layer))
		}).pipe(Effect.provide(layerFor(testDb, posted, { failOperations: false }, telemetry)))
	})

	it.effect("a workflow can wait, report and replay without duplicating a cron comment", () => {
		const testDb = freshDb()
		const posted: Array<string> = []
		return Effect.gen(function* () {
			yield* seedDueReview
			const service = yield* PrReviewPostMergeService
			yield* TestClock.setTime(DEPLOYED_AT)
			const readable = DEPLOYED_AT + 65 * 60_000
			assert.equal(yield* service.wake(wake), readable)
			assert.deepStrictEqual(yield* rowState, { status: "waiting", after: readable })
			yield* TestClock.setTime(readable)
			const timer = service.wake({ ...wake, dueAt: readable })
			yield* Effect.all([timer, service.runTick, timer], { concurrency: 3 })
			assert.isNull(yield* timer)
			assert.lengthOf(posted, 1)
			assert.equal((yield* rowState)?.status, "reported")
		}).pipe(Effect.provide(layerFor(testDb, posted, { failOperations: false })))
	})

	it.effect("propagates fiber interruption in runTick instead of swallowing it as a failure", () => {
		const testDb = freshDb()
		const posted: Array<string> = []
		return Effect.gen(function* () {
			const entered = yield* Deferred.make<void>()
			const fake = telemetryFake({ failOperations: false })
			const telemetry: PrReviewTelemetryServiceApi = {
				...fake,
				deploymentsSince: () =>
					Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
			}
			yield* Effect.gen(function* () {
				yield* seedDueReview
				const service = yield* PrReviewPostMergeService
				yield* TestClock.setTime(DEPLOYED_AT + 65 * 60_000)
				const fiber = yield* Effect.forkChild(service.runTick)
				yield* Deferred.await(entered)
				yield* Fiber.interrupt(fiber)
				const exit = yield* Fiber.await(fiber)
				if (!Exit.isFailure(exit)) {
					assert.fail("Expected runTick fiber to be interrupted")
				}
				assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
				assert.equal((yield* rowState)?.status, "waiting")
				assert.lengthOf(posted, 0)
			}).pipe(Effect.provide(layerFor(testDb, posted, { failOperations: false }, telemetry)))
		})
	})
})
