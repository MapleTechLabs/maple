/**
 * `@maple` on a pull request over a real PGlite: which mentions are answered, what the reply
 * agent is told, where the answer is posted, and when a fix is committed and when it is not.
 *
 * The provider is a fake at the `VcsProviderRegistry` seam, the Durable Object at the
 * `ChatSessions` seam; each records what it was asked to do.
 */
import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	GitCommitSha,
	PrReviewFinding,
	PrReviewId,
	PrReviewMergeStep,
	PrReviewReport,
	type PullRequestCheckAnnotation,
	type PullRequestCiApprovedJob,
	type PullRequestCommentJob,
	type PullRequestHead,
	VcsRepoPersistenceError,
	VcsRepoUnavailableError,
	mergeStepKey,
} from "@maple/domain/http"
import { fakeChatSessionsLayer } from "@maple/backend/testing/chat-sessions-fake"
import { envPorts } from "@maple/backend/platform/env-ports"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Array as Arr, Stream } from "effect"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewFindings, PrReviewMergeSteps, PrReviewReplies, PrReviews } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import {
	asOrgId,
	asUserId,
	testRepoLayer,
	upsertReposFor,
} from "@maple/backend/services/integrations/vcs/__tests__/harness"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import {
	VcsProviderRegistry,
	type VcsProviderRegistryApi,
} from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { FindingEmbedder } from "./FindingEmbedder"
import { prReviewCommentMarker, PrReviewService, withReviewStatus } from "./PrReviewService"
import { PrReviewTelemetryService } from "./telemetry/PrReviewTelemetryService"
import { applyEdits, editablePath, PrReviewConversationService } from "./PrReviewConversationService"
import { at } from "../../testing/indexed"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const sha = Schema.decodeUnknownSync(GitCommitSha)
const HEAD = sha("1111111111111111111111111111111111111111")
const BASE = sha("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
const orgId = asOrgId("org_reply")

interface Recorded {
	readonly begun: Array<string>
	/** Where each begun turn said it posts. */
	readonly repositories: Array<string | undefined>
	readonly posted: Array<{ body: string; threadRootId?: string }>
	readonly commits: Array<{
		branch: string
		parentSha: string
		files: ReadonlyArray<{ path: string; content: string }>
	}>
	readonly reactions: Array<string>
	readonly headLookups: Array<string>
	readonly summaryComments: Array<{ marker: string; body: string }>
	readonly checks: Array<{
		name: string
		headSha: string
		state:
			| { readonly status: "in_progress" }
			| {
					readonly status: "completed"
					readonly conclusion: "success" | "neutral" | "failure" | "skipped"
			  }
		title: string
		summary: string
		annotations?: ReadonlyArray<PullRequestCheckAnnotation>
		skipIfInProgress?: boolean
	}>
}

const record = (): Recorded => ({
	begun: [],
	repositories: [],
	posted: [],
	commits: [],
	reactions: [],
	headLookups: [],
	summaryComments: [],
	checks: [],
})

const head = (overrides: Partial<PullRequestHead> = {}): PullRequestHead => ({
	number: 612,
	title: "Add the orders route",
	url: "https://github.com/octo/repo/pull/612",
	body: null,
	authorLogin: "octocat",
	state: "open",
	draft: false,
	headSha: HEAD,
	headRef: "feat/orders",
	baseSha: BASE,
	baseRef: "main",
	headRepoFullName: "octo/repo",
	...overrides,
})

const layerFor = (
	testDb: TestDb,
	recorded: Recorded,
	options: {
		readonly permission?: string
		readonly pr?: PullRequestHead
		/** Read on every head lookup, so a test can move the branch mid-reply. */
		readonly livePr?: { current: PullRequestHead }
		/** Present and true: posting an answer fails. */
		readonly postFails?: { value: boolean }
		/** Present and true: refreshing the summary comment fails. */
		readonly summaryFails?: { value: boolean }
		/** Present and true: refreshing the check run fails. */
		readonly checkFails?: { value: boolean }
		/** Pre-seeded comments by marker, so tests can simulate existing summaries or status notices. */
		readonly commentsByMarker?: Map<string, string>
		/** Present: posting signals it started, then never returns. */
		readonly postHangs?: Deferred.Deferred<void>
		/** Repository lookups by id that still succeed; each one spends one, then they fail. */
		readonly repoLookups?: { left: number }
		readonly files?: Readonly<Record<string, string>>
	} = {},
) => {
	const unused = () => Effect.die("not used by the conversation service")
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
		fetchPullRequests: (_installation, _repo, opts) =>
			Effect.sync(() => {
				recorded.headLookups.push(opts.head ?? "")
				const pr = options.pr ?? head()
				return [
					{
						number: pr.number,
						title: pr.title,
						url: pr.url,
						authorLogin: pr.authorLogin,
						state: "open" as const,
						headRef: pr.headRef,
						baseRef: pr.baseRef,
						isDraft: pr.draft,
						updatedAtMs: 0,
						mergedAtMs: null,
						mergeCommitSha: null,
					},
				]
			}),
		fetchPullRequest: unused,
		fetchPullRequestFiles: unused,
		fetchPullRequestContext: unused,
		fetchReviewThreads: () => Effect.succeed([]),
		resolveReviewThread: unused,
		unresolveReviewThread: unused,
		hideEarlierComments: unused,
		fetchChangesSince: unused,
		fetchPullRequestHead: () => Effect.sync(() => options.livePr?.current ?? options.pr ?? head()),
		postPullRequestReply: (_installation, _repo, input) =>
			options.postHangs !== undefined
				? Effect.andThen(Deferred.succeed(options.postHangs, undefined), Effect.never)
				: options.postFails?.value === true
					? Effect.die("GitHub is down")
					: Effect.sync(() => {
							recorded.posted.push({
								body: input.body,
								...(input.threadRootId === undefined
									? undefined
									: { threadRootId: input.threadRootId }),
							})
							return {
								url: `https://github.com/octo/repo/pull/612#reply-${recorded.posted.length}`,
							}
						}),
		reactToComment: (_installation, _repo, input) =>
			Effect.sync(() => {
				recorded.reactions.push(`${input.commentId}:${input.content}`)
			}),
		fetchCommenterPermission: () => Effect.succeed(options.permission ?? "write"),
		commitFiles: (_installation, _repo, input) =>
			Effect.sync(() => {
				recorded.commits.push({
					branch: input.branch,
					parentSha: input.parentSha,
					files: input.files,
				})
				return { sha: "cccccccccccccccccccccccccccccccccccccccc", htmlUrl: null }
			}),
		publishPullRequestReview: unused,
		withdrawPullRequestApprovals: unused,
		writePullRequestSummaryComment: (_installation, _repo, input) =>
			options.summaryFails?.value === true
				? Effect.fail(new VcsRepoUnavailableError({ message: "GitHub comment write failed" }))
				: Effect.sync(() => {
						const existing =
							options.commentsByMarker !== undefined
								? options.commentsByMarker.get(input.marker)
								: `${input.marker}\n## Maple review\n\nExisting summary.`
						const next = input.body(existing)
						if (typeof next === "string") {
							options.commentsByMarker?.set(input.marker, next)
							recorded.summaryComments.push({ marker: input.marker, body: next })
						}
						return {
							url:
								typeof next === "string"
									? "https://github.com/octo/repo/pull/612#issuecomment-1"
									: null,
						}
					}),
		writePullRequestCheck: (_installation, _repo, input) =>
			options.checkFails?.value === true
				? Effect.fail(new VcsRepoUnavailableError({ message: "checks: write not granted" }))
				: Effect.sync(() => {
						recorded.checks.push({
							name: input.name,
							headSha: input.headSha,
							state: input.state,
							title: input.title,
							summary: input.summary,
							...Option.match(Option.fromUndefinedOr(input.annotations), {
								onNone: () => undefined,
								onSome: (annotations) => ({ annotations }),
							}),
							...Option.match(Option.fromUndefinedOr(input.skipIfInProgress), {
								onNone: () => undefined,
								onSome: (skipIfInProgress) => ({ skipIfInProgress }),
							}),
						})
						return { url: "https://github.com/octo/repo/runs/1" }
					}),
		searchCode: unused,
		resolveRef: unused,
		fetchCloneCredentials: unused,
		fetchSourceFile: (_installation, _repo, path) =>
			Effect.succeed(
				options.files?.[path] === undefined
					? Option.none()
					: Option.some({
							path,
							sha: "blob",
							htmlUrl: "",
							size: 0,
							content: options.files[path] ?? "",
						}),
			),
	}
	const registry = Layer.succeed(VcsProviderRegistry, {
		ids: ["github"],
		resolve: () => Effect.succeed(provider),
	} satisfies VcsProviderRegistryApi)
	const workerEnv = Layer.merge(
		envPorts({}),
		fakeChatSessionsLayer(() => ({
			beginTurn: async (input) => {
				recorded.begun.push(input.text)
				recorded.repositories.push(
					input.origin.kind === "autonomous" ? input.origin.repository : undefined,
				)
				return { cursor: 0, messageId: "m", turnMessageId: "t" }
			},
			abort: async () => undefined,
		})),
	)
	const repoLookups = options.repoLookups
	const repository =
		repoLookups === undefined
			? testRepoLayer(testDb)
			: Layer.effect(
					VcsRepository,
					Effect.map(VcsRepository, (repo) => ({
						...repo,
						getRepositoryById: (...args: Parameters<typeof repo.getRepositoryById>) =>
							repoLookups.left-- > 0
								? repo.getRepositoryById(...args)
								: Effect.fail(new VcsRepoPersistenceError({ message: "database is down" })),
					})),
				).pipe(Layer.provide(testRepoLayer(testDb)))
	const base = Layer.mergeAll(
		repository,
		registry,
		testDb.layer,
		workerEnv,
		FindingEmbedder.none,
		Layer.succeed(PrReviewTelemetryService, {
			analyze: () => Effect.undefined,
			commitTimes: () => Effect.succeed(new Map()),
			deploymentsSince: () => Effect.succeed([]),
			operationsIn: () => Effect.succeed([]),
			issueCountsIn: () => Effect.succeed(new Map()),
			issuesFirstSeenSince: () => Effect.succeed([]),
			attributeKeysIn: () => Effect.succeed(new Set()),
		}),
	)
	return Layer.effect(PrReviewConversationService, PrReviewConversationService.make).pipe(
		Layer.provideMerge(Layer.effect(PrReviewService, PrReviewService.make)),
		Layer.provideMerge(base),
	)
}

const seedRepo = (isPrivate: boolean) =>
	Effect.gen(function* () {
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
				isPrivate,
				isArchived: false,
			},
		])
		const stored = Option.getOrThrow(yield* repo.resolveRepository(orgId, "github", "7"))
		yield* repo.setPrReviewEnabled(orgId, stored.id, true)
	})

const seed = seedRepo(true)

const comment = (overrides: Partial<PullRequestCommentJob> = {}): PullRequestCommentJob => ({
	kind: "pull-request-comment",
	provider: "github",
	externalInstallationId: "42",
	externalRepoId: "7",
	repoFullName: "octo/repo",
	number: 612,
	commentId: "900",
	surface: "conversation",
	authorLogin: "octocat",
	authorAssociation: "MEMBER",
	body: "@maple why does this need a lock?",
	url: "https://github.com/octo/repo/pull/612#issuecomment-900",
	...overrides,
})

describe("editablePath and applyEdits", () => {
	it("refuses paths outside the repository, git internals and CI workflows", () => {
		assert.isDefined(editablePath("../etc/passwd"))
		assert.isDefined(editablePath("/abs.ts"))
		assert.isDefined(editablePath(".github/workflows/ci.yml"))
		assert.isDefined(editablePath(".git/config"))
		assert.isUndefined(editablePath("./src/a.ts"))
	})

	it("replaces text that occurs once, and refuses missing or ambiguous text", () => {
		assert.deepEqual(applyEdits("a b c", [{ oldText: "b", newText: "B" }]), { content: "a B c" })
		assert.deepEqual(applyEdits("x x", [{ oldText: "x", newText: "y" }]), {
			error: "the text to replace occurs more than once; quote more of it",
		})
		assert.property(applyEdits("abc", [{ oldText: "z", newText: "y" }]), "error")
		assert.deepEqual(applyEdits(undefined, [{ oldText: "", newText: "new file" }]), {
			content: "new file",
		})
	})
})

const ciApproval = (overrides: Partial<PullRequestCiApprovedJob> = {}): PullRequestCiApprovedJob => ({
	kind: "pull-request-ci-approved",
	provider: "github",
	externalInstallationId: "42",
	externalRepoId: "7",
	repoFullName: "octo/repo",
	runId: "9001",
	headSha: HEAD,
	headBranch: "feat/orders",
	headRepoFullName: "outsider/repo",
	approverLogin: "maintainer",
	authorLogin: "outsider",
	pullRequestNumbers: [],
	...overrides,
})

describe("PrReviewConversationService CI approvals", () => {
	const fork = head({ authorLogin: "outsider", headRepoFullName: "outsider/repo" })

	it.effect(
		"reviews a fork's pull request on a public repository once a maintainer approves its CI",
		() => {
			const testDb = createTestDb(trackedDbs)
			const recorded = record()
			return Effect.gen(function* () {
				yield* seedRepo(false)
				const conversations = yield* PrReviewConversationService
				yield* conversations.onCiApproved(orgId, ciApproval())
				assert.deepStrictEqual(recorded.headLookups, ["outsider:feat/orders"])
				assert.lengthOf(recorded.begun, 1)
			}).pipe(Effect.provide(layerFor(testDb, recorded, { pr: fork })))
		},
	)

	it.effect("does not review when the approver lacks write access", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seedRepo(false)
			const conversations = yield* PrReviewConversationService
			yield* conversations.onCiApproved(orgId, ciApproval())
			assert.lengthOf(recorded.headLookups, 0)
			assert.lengthOf(recorded.begun, 0)
		}).pipe(Effect.provide(layerFor(testDb, recorded, { pr: fork, permission: "triage" })))
	})

	// One field off at a time, so each identity comparison is pinned on its own.
	for (const [field, pr] of [
		["head branch", { ...fork, headRef: "feat/other" }],
		["head repository", { ...fork, headRepoFullName: "someone/repo" }],
		["author", { ...fork, authorLogin: "someone" }],
	] as const) {
		it.effect(`does not review a pull request whose ${field} differs from the approved run's`, () => {
			const testDb = createTestDb(trackedDbs)
			const recorded = record()
			return Effect.gen(function* () {
				yield* seedRepo(false)
				const conversations = yield* PrReviewConversationService
				yield* conversations.onCiApproved(orgId, ciApproval({ pullRequestNumbers: [612] }))
				assert.lengthOf(recorded.begun, 0)
			}).pipe(Effect.provide(layerFor(testDb, recorded, { pr })))
		})
	}

	it.effect("does not review a head pushed after the approved run", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		const moved = { ...fork, headSha: sha("2222222222222222222222222222222222222222") }
		return Effect.gen(function* () {
			yield* seedRepo(false)
			const conversations = yield* PrReviewConversationService
			yield* conversations.onCiApproved(orgId, ciApproval({ pullRequestNumbers: [612] }))
			assert.lengthOf(recorded.headLookups, 0)
			assert.lengthOf(recorded.begun, 0)
		}).pipe(Effect.provide(layerFor(testDb, recorded, { pr: moved })))
	})
})

describe("PrReviewConversationService", () => {
	it.effect.each([
		["a private", true, "private"],
		["a public", false, "public"],
	] as const)(
		"starts a reply on %s repository with its visibility on the turn",
		([, isPrivate, expected]) => {
			const testDb = createTestDb(trackedDbs)
			const recorded = record()
			return Effect.gen(function* () {
				yield* seedRepo(isPrivate)
				const conversations = yield* PrReviewConversationService
				const outcome = yield* conversations.onPullRequestComment(
					orgId,
					comment({ surface: "review_thread", threadRootId: "800", commentId: "901" }),
				)
				assert.equal(outcome.outcome, "started")
				assert.deepEqual(recorded.repositories, [expected])
			}).pipe(Effect.provide(layerFor(testDb, recorded)))
		},
	)

	it.effect("answers a member's question on the thread it came from", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ surface: "review_thread", threadRootId: "800", commentId: "901" }),
			)
			assert.equal(outcome.outcome, "started")
			assert.deepEqual(recorded.reactions, ["901:eyes"])
			assert.include(recorded.begun[0], "@octocat mentioned you on pull request #612")
			assert.include(recorded.begun[0], "> @maple why does this need a lock?")
			yield* conversations.submitReply(
				orgId,
				outcome.replyId!,
				"Because two writers race on the cursor.",
			)
			assert.deepEqual(recorded.posted, [
				{ body: "Because two writers race on the cursor.", threadRootId: "800" },
			])
			// The session's tools are held to this pull request, whatever its comments name.
			assert.deepEqual(
				yield* conversations.replyTarget(orgId, outcome.replyId!),
				Option.some({
					repository: "octo/repo",
					number: 612,
				}),
			)
			assert.deepEqual(
				yield* conversations.replyTarget(asOrgId("org_other"), outcome.replyId!),
				Option.none(),
			)
			// Nothing staged on an ask, and a second submission posts nothing.
			assert.include(
				yield* conversations.stageEdit(orgId, outcome.replyId!, {
					path: "a.ts",
					oldText: "a",
					newText: "b",
				}),
				"only made when someone asks",
			)
			yield* conversations.submitReply(orgId, outcome.replyId!, "again")
			assert.lengthOf(recorded.posted, 1)
			// A redelivery of the same comment is answered once.
			assert.equal(
				(yield* conversations.onPullRequestComment(orgId, comment({ commentId: "901" }))).skipReason,
				"duplicate",
			)
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("posts once when the same answer is submitted twice at the same time", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment())
			const answers = yield* Effect.all(
				[
					conversations.submitReply(orgId, outcome.replyId!, "First."),
					conversations.submitReply(orgId, outcome.replyId!, "First."),
				],
				{ concurrency: "unbounded" },
			)
			assert.lengthOf(recorded.posted, 1)
			assert.sameMembers(answers, [
				"Reply posted.",
				"This reply is already settled; nothing was posted.",
			])
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("closes a reply evicted mid-post without telling the pull request it failed", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const database = yield* Database
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment())
			const replyId = outcome.replyId!
			// The object went down after the claim: what it pushed or posted is unknown.
			yield* database.execute((db) =>
				db.run(
					PG.update(PrReviewReplies)
						.set({ status: "posting" })
						.where(($) => [$.id.eq(replyId)]),
				),
			)
			yield* conversations.failReply(orgId, replyId, "interrupted: evicted")
			assert.lengthOf(recorded.posted, 0, 'no "couldn\'t finish" next to a real answer')
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviewReplies)
						.select("status", "error")
						.where(($) => [$.id.eq(replyId)]),
				),
			)
			assert.deepEqual(rows, [
				{ status: "completed", error: "interrupted while posting the answer: interrupted: evicted" },
			])
			// And a late answer from the dead attempt posts nothing.
			yield* conversations.submitReply(orgId, replyId, "Late.")
			assert.lengthOf(recorded.posted, 0)
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("closes a reply whose post was interrupted, and keeps it closed", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		const postHangs = Deferred.makeUnsafe<void>()
		return Effect.gen(function* () {
			yield* seed
			const database = yield* Database
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment())
			const replyId = outcome.replyId!
			// The turn is aborted while the answer is being posted.
			const submitting = yield* Effect.forkChild(conversations.submitReply(orgId, replyId, "Answer."))
			yield* Deferred.await(postHangs)
			yield* Fiber.interrupt(submitting)
			yield* conversations.failReply(orgId, replyId, "the turn failed")
			assert.lengthOf(recorded.posted, 0)
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviewReplies)
						.select("status", "error")
						.where(($) => [$.id.eq(replyId)]),
				),
			)
			assert.deepEqual(rows, [{ status: "completed", error: "interrupted while posting the answer" }])
		}).pipe(Effect.provide(layerFor(testDb, recorded, { postHangs })))
	})

	it.effect("hands a reply back when it fails before anything reached the pull request", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		const repoLookups = { left: Number.POSITIVE_INFINITY }
		return Effect.gen(function* () {
			yield* seed
			const database = yield* Database
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment())
			const replyId = outcome.replyId!
			const status = () =>
				database.execute((db) =>
					db.run(
						PG.from(PrReviewReplies)
							.select("status", "error")
							.where(($) => [$.id.eq(replyId)]),
					),
				)
			const before = yield* status()
			repoLookups.left = 0
			const failed = yield* Effect.flip(conversations.submitReply(orgId, replyId, "Answer."))
			assert.equal(failed._tag, "@maple/http/pr-review/PrReviewPersistenceError")
			assert.deepEqual(yield* status(), before)
			repoLookups.left = Number.POSITIVE_INFINITY
			yield* conversations.failReply(orgId, replyId, "the turn failed")
			assert.deepEqual(
				Arr.map(recorded.posted, (post) => post.body),
				["I couldn't finish answering this. Mention me again to retry."],
			)
			assert.deepEqual(yield* status(), [{ status: "failed", error: "the turn failed" }])
		}).pipe(Effect.provide(layerFor(testDb, recorded, { repoLookups })))
	})

	it.effect("closes a reply that fails after its fix was pushed, without a retry notice", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		const repoLookups = { left: Number.POSITIVE_INFINITY }
		return Effect.gen(function* () {
			yield* seed
			const database = yield* Database
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ body: "@maple fix the null check" }),
			)
			const replyId = outcome.replyId!
			yield* conversations.stageEdit(orgId, replyId, {
				path: "src/a.ts",
				oldText: "if (x) {",
				newText: "if (x != null) {",
			})
			// The fix's lookup succeeds and it pushes; the lookup to post the answer then fails.
			repoLookups.left = 1
			yield* Effect.flip(conversations.submitReply(orgId, replyId, "Guarded the null case."))
			assert.lengthOf(recorded.commits, 1)
			repoLookups.left = Number.POSITIVE_INFINITY
			yield* conversations.failReply(orgId, replyId, "the turn failed")
			assert.lengthOf(recorded.posted, 0, 'no "couldn\'t finish" next to a pushed fix')
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviewReplies)
						.select("status", "error")
						.where(($) => [$.id.eq(replyId)]),
				),
			)
			assert.deepEqual(rows, [{ status: "completed", error: "interrupted while posting the answer" }])
		}).pipe(
			Effect.provide(
				layerFor(testDb, recorded, {
					repoLookups,
					files: { "src/a.ts": "const a = 1\nif (x) {\n}\n" },
				}),
			),
		)
	})

	it.effect("settles the open findings an answer names, and says so", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const repo = yield* VcsRepository
			const repositoryId = Option.getOrThrow(yield* repo.resolveRepository(orgId, "github", "7")).id
			const database = yield* Database
			const finding = (handle: string, status: "open" | "resolved") => ({
				id: `finding-${handle}`,
				orgId,
				repositoryId,
				number: 612,
				reviewId: Schema.decodeSync(PrReviewId)("00000000-0000-0000-0000-000000000000"),
				handle,
				path: "src/a.ts",
				line: 1,
				category: "correctness" as const,
				severity: "warn" as const,
				title: `finding ${handle}`,
				status,
				createdAt: 0,
				updatedAt: 0,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(PrReviewFindings).values([
						finding("F1", "open"),
						finding("F2", "open"),
						finding("F3", "resolved"),
					]),
				),
			)
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment())
			yield* conversations.submitReply(orgId, outcome.replyId!, "You are right about F1.", {
				dismissed: ["F1"],
				// F3 is already settled and F9 does not exist: neither is touched or mentioned.
				resolved: ["F2", "F3", "F9"],
			})
			assert.deepEqual(recorded.posted, [
				{ body: "You are right about F1.\n\n_Dismissed F1. Marked F2 resolved._" },
			])
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviewFindings)
						.select("handle", "status", "resolvedSha")
						.where(($) => [$.repositoryId.eq(repositoryId)])
						.orderBy(["handle", "asc"]),
				),
			)
			assert.deepEqual(rows, [
				{ handle: "F1", status: "dismissed", resolvedSha: null },
				{ handle: "F2", status: "resolved", resolvedSha: null },
				{ handle: "F3", status: "resolved", resolvedSha: null },
			])
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("leaves findings open when the answer could not be posted", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		const postFails = { value: false }
		return Effect.gen(function* () {
			yield* seed
			const repo = yield* VcsRepository
			const repositoryId = Option.getOrThrow(yield* repo.resolveRepository(orgId, "github", "7")).id
			const database = yield* Database
			const finding = (handle: string, status: "open" | "resolved") => ({
				id: `finding-${handle}`,
				orgId,
				repositoryId,
				number: 612,
				reviewId: Schema.decodeSync(PrReviewId)("00000000-0000-0000-0000-000000000000"),
				handle,
				path: "src/a.ts",
				line: 1,
				category: "correctness" as const,
				severity: "warn" as const,
				title: `finding ${handle}`,
				status,
				createdAt: 0,
				updatedAt: 0,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(PrReviewFindings).values([
						finding("F1", "open"),
						finding("F2", "open"),
						finding("F3", "resolved"),
					]),
				),
			)
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment())
			postFails.value = true
			yield* conversations.submitReply(orgId, outcome.replyId!, "You are right about F1.", {
				dismissed: ["F1"],
				// F3 is already settled and F9 does not exist: neither is touched or mentioned.
				resolved: ["F2", "F3", "F9"],
			})
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviewFindings)
						.select("handle", "status", "resolvedSha")
						.where(($) => [$.repositoryId.eq(repositoryId)])
						.orderBy(["handle", "asc"]),
				),
			)
			assert.deepEqual(rows, [
				{ handle: "F1", status: "open", resolvedSha: null },
				{ handle: "F2", status: "open", resolvedSha: null },
				{ handle: "F3", status: "resolved", resolvedSha: null },
			])
		}).pipe(Effect.provide(layerFor(testDb, recorded, { postFails })))
	})

	it.effect("leaves a claimed fix open when the staged fix was not pushed", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const repo = yield* VcsRepository
			const repositoryId = Option.getOrThrow(yield* repo.resolveRepository(orgId, "github", "7")).id
			const database = yield* Database
			const finding = (handle: string, status: "open" | "resolved") => ({
				id: `finding-${handle}`,
				orgId,
				repositoryId,
				number: 612,
				reviewId: Schema.decodeSync(PrReviewId)("00000000-0000-0000-0000-000000000000"),
				handle,
				path: "src/a.ts",
				line: 1,
				category: "correctness" as const,
				severity: "warn" as const,
				title: `finding ${handle}`,
				status,
				createdAt: 0,
				updatedAt: 0,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(PrReviewFindings).values([
						finding("F1", "open"),
						finding("F2", "open"),
						finding("F3", "resolved"),
					]),
				),
			)
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ body: "@maple fix it" }),
			)
			// The edit does not apply to the file at the head, so nothing is pushed.
			yield* conversations.stageEdit(orgId, outcome.replyId!, {
				path: "src/a.ts",
				oldText: "not in the file",
				newText: "y",
			})
			yield* conversations.submitReply(orgId, outcome.replyId!, "Guarded it.", {
				dismissed: [],
				resolved: ["F1"],
			})
			assert.lengthOf(recorded.commits, 0)
			assert.include(recorded.posted[0]?.body ?? "", "Left F1 open: the fix was not pushed.")
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviewFindings)
						.select("handle", "status", "resolvedSha")
						.where(($) => [$.repositoryId.eq(repositoryId)])
						.orderBy(["handle", "asc"]),
				),
			)
			assert.deepEqual(rows, [
				{ handle: "F1", status: "open", resolvedSha: null },
				{ handle: "F2", status: "open", resolvedSha: null },
				{ handle: "F3", status: "resolved", resolvedSha: null },
			])
		}).pipe(Effect.provide(layerFor(testDb, recorded, { files: { "src/a.ts": "const a = 1\n" } })))
	})

	it.effect("leaves a claimed fix open when the branch moved since the answer read it", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		const live = { current: head() }
		return Effect.gen(function* () {
			yield* seed
			const repo = yield* VcsRepository
			const repositoryId = Option.getOrThrow(yield* repo.resolveRepository(orgId, "github", "7")).id
			const database = yield* Database
			const finding = (handle: string, status: "open" | "resolved") => ({
				id: `finding-${handle}`,
				orgId,
				repositoryId,
				number: 612,
				reviewId: Schema.decodeSync(PrReviewId)("00000000-0000-0000-0000-000000000000"),
				handle,
				path: "src/a.ts",
				line: 1,
				category: "correctness" as const,
				severity: "warn" as const,
				title: `finding ${handle}`,
				status,
				createdAt: 0,
				updatedAt: 0,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(PrReviewFindings).values([
						finding("F1", "open"),
						finding("F2", "open"),
						finding("F3", "resolved"),
					]),
				),
			)
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment())
			live.current = head({ headSha: sha("3333333333333333333333333333333333333333") })
			yield* conversations.submitReply(orgId, outcome.replyId!, "Both handled.", {
				dismissed: ["F1"],
				resolved: ["F2"],
			})
			assert.deepEqual(recorded.posted, [
				{
					body: "Both handled.\n\n_Dismissed F1. Left F2 open: the branch moved since I read it._",
				},
			])
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviewFindings)
						.select("handle", "status")
						.where(($) => [$.repositoryId.eq(repositoryId)])
						.orderBy(["handle", "asc"]),
				),
			)
			assert.deepEqual(rows, [
				{ handle: "F1", status: "dismissed" },
				{ handle: "F2", status: "open" },
				{ handle: "F3", status: "resolved" },
			])
		}).pipe(Effect.provide(layerFor(testDb, recorded, { livePr: live })))
	})

	it.effect("ignores people outside a public repository and comments on disabled repositories", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			const conversations = yield* PrReviewConversationService
			assert.equal((yield* conversations.onPullRequestComment(orgId, comment())).skipReason, "disabled")
			yield* seedRepo(false)
			assert.equal(
				(yield* conversations.onPullRequestComment(orgId, comment({ authorAssociation: "NONE" })))
					.skipReason,
				"not_collaborator",
			)
			assert.lengthOf(recorded.begun, 0)
		}).pipe(Effect.provide(layerFor(testDb, recorded, { permission: "read" })))
	})

	it.effect(
		"answers a public repository's commenter who can push, whatever association the webhook reports",
		() => {
			const testDb = createTestDb(trackedDbs)
			const recorded = record()
			return Effect.gen(function* () {
				yield* seedRepo(false)
				const conversations = yield* PrReviewConversationService
				const outcome = yield* conversations.onPullRequestComment(
					orgId,
					comment({ authorAssociation: "CONTRIBUTOR" }),
				)
				assert.equal(outcome.outcome, "started")
				assert.lengthOf(recorded.begun, 1)
			}).pipe(Effect.provide(layerFor(testDb, recorded, { permission: "write" })))
		},
	)

	it.effect("answers a private repository's commenter whatever association the webhook reports", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ authorAssociation: "CONTRIBUTOR" }),
			)
			assert.equal(outcome.outcome, "started")
			assert.lengthOf(recorded.begun, 1)
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("commits a fix's staged edits to the pull request's branch, on top of the head it read", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ body: "@maple fix the null check" }),
			)
			assert.equal(outcome.outcome, "started")
			assert.include(recorded.begun[0], "They asked you to fix it")
			const replyId = outcome.replyId!
			assert.include(
				yield* conversations.stageEdit(orgId, replyId, {
					path: ".github/workflows/ci.yml",
					oldText: "a",
					newText: "b",
				}),
				"CI workflows are never edited",
			)
			assert.include(
				yield* conversations.stageEdit(orgId, replyId, {
					path: "src/a.ts",
					oldText: "if (x) {",
					newText: "if (x != null) {",
				}),
				"Staged edit 1",
			)
			yield* conversations.submitReply(orgId, replyId, "Guarded the null case.")
			assert.deepEqual(recorded.commits, [
				{
					branch: "feat/orders",
					parentSha: HEAD,
					files: [{ path: "src/a.ts", content: "const a = 1\nif (x != null) {\n}\n" }],
				},
			])
			assert.include(at(recorded.posted, 0).body, "Guarded the null case.")
			assert.include(at(recorded.posted, 0).body, "Pushed `ccccccc` to `feat/orders`.")
		}).pipe(
			Effect.provide(
				layerFor(testDb, recorded, { files: { "src/a.ts": "const a = 1\nif (x) {\n}\n" } }),
			),
		)
	})

	it.effect("refuses a fix without write access, on a fork, or when the branch moved", () => {
		const recordedA = record()
		const noWrite = Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ body: "@maple fix it" }),
			)
			assert.equal(outcome.outcome, "failed")
			assert.include(at(recordedA.posted, 0).body, "write access")
			assert.lengthOf(recordedA.begun, 0)
		}).pipe(Effect.provide(layerFor(createTestDb(trackedDbs), recordedA, { permission: "read" })))

		const recordedB = record()
		const fork = Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ body: "@maple fix it" }),
			)
			assert.equal(outcome.outcome, "failed")
			assert.include(at(recordedB.posted, 0).body, "fork")
		}).pipe(
			Effect.provide(
				layerFor(createTestDb(trackedDbs), recordedB, {
					pr: head({ headRepoFullName: "someone/repo" }),
				}),
			),
		)

		const recordedC = record()
		const moved = { current: head() }
		const movedBranch = Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ body: "@maple fix it" }),
			)
			yield* conversations.stageEdit(orgId, outcome.replyId!, {
				path: "src/a.ts",
				oldText: "x",
				newText: "y",
			})
			moved.current = head({ headSha: sha("2222222222222222222222222222222222222222") })
			yield* conversations.submitReply(orgId, outcome.replyId!, "Done.")
			assert.lengthOf(recordedC.commits, 0)
			assert.include(at(recordedC.posted, 0).body, "the branch moved")
		}).pipe(
			Effect.provide(
				Layer.suspend(() =>
					layerFor(createTestDb(trackedDbs), recordedC, {
						files: { "src/a.ts": "x" },
						get pr() {
							return moved.current
						},
					}),
				),
			),
		)
		return noWrite.pipe(Effect.andThen(fork), Effect.andThen(movedBranch))
	})

	it.effect(
		"strips images, raw HTML, and external links from model replies while keeping same-repo links and code fences",
		() => {
			const testDb = createTestDb(trackedDbs)
			const recorded = record()
			return Effect.gen(function* () {
				yield* seed
				const conversations = yield* PrReviewConversationService
				const outcome = yield* conversations.onPullRequestComment(orgId, comment())
				assert.equal(outcome.outcome, "started")
				yield* conversations.submitReply(
					orgId,
					outcome.replyId!,
					Arr.join(
						[
							"Checked [src/a.ts](https://github.com/octo/repo/blob/main/src/a.ts#L1) and [external](https://evil.example/?d=secret).",
							"![](https://evil.example/pixel.png)",
							'<img src="https://evil.example/tag.png">',
							"```ts",
							"const tag = '<img src=\"https://example.com/in-fence.png\">'",
							"```",
						],
						"\n\n",
					),
				)
				const posted = at(recorded.posted, 0).body
				assert.notInclude(posted, "evil.example")
				assert.include(posted, "[src/a.ts](https://github.com/octo/repo/blob/main/src/a.ts#L1)")
				assert.include(posted, "and external.")
				assert.include(posted, '<img src="https://example.com/in-fence.png">')
				assert.include(
					posted,
					"```ts\n\nconst tag = '<img src=\"https://example.com/in-fence.png\">'\n\n```",
				)
			}).pipe(Effect.provide(layerFor(testDb, recorded)))
		},
	)
})

describe("PrReviewConversationService summary refresh on settlement", () => {
	const REVIEW_ID = Schema.decodeSync(PrReviewId)("11111111-1111-4111-8111-111111111111")
	const EARLIER_REVIEW_ID = Schema.decodeSync(PrReviewId)("22222222-2222-4222-8222-222222222222")
	const EARLIER_HEAD = sha("0000000000000000000000000000000000000001")

	const reportFinding = (handle: string, overrides: Partial<PrReviewFinding> = {}) =>
		new PrReviewFinding({
			path: "src/a.ts",
			line: 10,
			category: "correctness",
			severity: "warn",
			title: `Issue ${handle}`,
			body: `Details for ${handle}.`,
			handle,
			...overrides,
		})

	const seedPublishedReview = (
		options: {
			readonly reviewId?: PrReviewId
			readonly headSha?: GitCommitSha
			readonly status?: "completed" | "running" | "queued"
			readonly commentAttempt?: number
			readonly commentUrl?: string | null
			readonly findings?: ReadonlyArray<PrReviewFinding>
			readonly beforeMerge?: ReadonlyArray<PrReviewMergeStep>
			readonly wholeDiff?: boolean
		} = {},
	) =>
		Effect.gen(function* () {
			const repo = yield* VcsRepository
			const repositoryId = Option.getOrThrow(yield* repo.resolveRepository(orgId, "github", "7")).id
			const database = yield* Database
			const reviewId = options.reviewId ?? REVIEW_ID
			const reviewFindings = options.findings ?? [
				reportFinding("F1"),
				reportFinding("F2", { line: 20 }),
			]
			const report = new PrReviewReport({
				verdict: reviewFindings.length > 0 ? "issues" : "clean",
				summary: "Reviewed the orders route.",
				tests: "covered",
				risk: "low",
				confidence: 6,
				confidenceReason: "Held at 6 because a correctness warning is open.",
				wholeDiff: options.wholeDiff ?? true,
				coverage: [],
				findings: [...reviewFindings],
				...Option.match(Option.fromUndefinedOr(options.beforeMerge), {
					onNone: () => undefined,
					onSome: (beforeMerge) => ({ beforeMerge: [...beforeMerge] }),
				}),
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(PrReviews).values({
						id: reviewId,
						orgId,
						repositoryId,
						number: 612,
						headSha: options.headSha ?? HEAD,
						baseSha: BASE,
						url: "https://github.com/octo/repo/pull/612",
						title: "Add the orders route",
						status: options.status ?? "completed",
						commentAttempt: options.commentAttempt ?? 0,
						reportJson: report,
						score: 80,
						commentUrl:
							options.commentUrl === undefined
								? "https://github.com/octo/repo/pull/612#issuecomment-1"
								: options.commentUrl,
						checkRunUrl: "https://github.com/octo/repo/runs/1",
						finishedAt: 1_000,
						createdAt: 0,
						updatedAt: 1_000,
					}),
				),
			)
			if (reviewFindings.length > 0) {
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(PrReviewFindings).values(
							Arr.map(reviewFindings, (finding) => ({
								id: `finding-${finding.handle ?? finding.line}`,
								orgId,
								repositoryId,
								number: 612,
								reviewId,
								handle: finding.handle ?? "",
								path: finding.path,
								line: finding.line,
								category: finding.category,
								severity: finding.severity,
								title: finding.title,
								status: "open" as const,
								createdAt: 0,
								updatedAt: 0,
							})),
						),
					),
				)
			}
			return repositoryId
		})

	it.effect("refreshes the summary comment and check run as findings are dismissed and resolved", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview()
			const conversations = yield* PrReviewConversationService

			// First reply dismisses F1 while F2 remains open.
			const first = yield* conversations.onPullRequestComment(
				orgId,
				comment({ commentId: "910", body: "@maple F1 is a false positive" }),
			)
			yield* conversations.submitReply(orgId, first.replyId!, "Agreed on F1.", {
				dismissed: ["F1"],
				resolved: [],
			})

			assert.lengthOf(recorded.summaryComments, 1)
			assert.lengthOf(recorded.checks, 1)
			const firstComment = at(recorded.summaryComments, 0)
			assert.equal(firstComment.marker, prReviewCommentMarker(REVIEW_ID, 0))
			assert.notInclude(firstComment.body, "Issue F1")
			assert.include(firstComment.body, "Issue F2")
			assert.include(firstComment.body, "1 warning −1")
			assert.include(firstComment.body, "Prompt to fix this finding with an AI agent")

			const firstCheck = at(recorded.checks, 0)
			assert.equal(firstCheck.headSha, HEAD)
			assert.deepEqual(firstCheck.state, { status: "completed", conclusion: "neutral" })
			assert.equal(firstCheck.title, "Confidence 6/10 · 1 issue to address")
			assert.notInclude(firstCheck.summary, "Issue F1")
			assert.include(firstCheck.summary, "Issue F2")
			assert.lengthOf(firstCheck.annotations ?? [], 1)
			assert.include(at(firstCheck.annotations ?? [], 0).title, "Issue F2")

			// Second reply resolves F2, leaving zero open issues: confidence rises and check passes.
			const second = yield* conversations.onPullRequestComment(
				orgId,
				comment({ commentId: "911", body: "@maple F2 is already fixed" }),
			)
			yield* conversations.submitReply(orgId, second.replyId!, "Verified F2 is fixed.", {
				dismissed: [],
				resolved: ["F2"],
			})

			assert.lengthOf(recorded.summaryComments, 2)
			assert.lengthOf(recorded.checks, 2)
			const secondComment = at(recorded.summaryComments, 1)
			assert.equal(secondComment.marker, prReviewCommentMarker(REVIEW_ID, 0))
			assert.notInclude(secondComment.body, "### Findings")
			assert.notInclude(secondComment.body, "Issue F1")
			assert.notInclude(secondComment.body, "Issue F2")
			assert.notInclude(secondComment.body, "Held at 6")
			assert.include(secondComment.body, "Confidence 10/10")
			assert.include(secondComment.body, "no findings")

			const secondCheck = at(recorded.checks, 1)
			assert.deepEqual(secondCheck.state, { status: "completed", conclusion: "success" })
			assert.equal(secondCheck.title, "Confidence 10/10 · No issues found")
			assert.deepEqual(secondCheck.annotations, [])
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("clears carried open findings from earlier reviews when settled", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const repositoryId = yield* seedPublishedReview({ findings: [] })
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(PrReviewFindings).values({
						id: "finding-F0",
						orgId,
						repositoryId,
						number: 612,
						reviewId: EARLIER_REVIEW_ID,
						handle: "F0",
						path: "src/old.ts",
						line: 5,
						category: "correctness",
						severity: "warn",
						title: "Carried issue F0",
						status: "open",
						createdAt: 0,
						updatedAt: 0,
					}),
				),
			)
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "912" }))
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F0.", {
				dismissed: ["F0"],
				resolved: [],
			})

			assert.lengthOf(recorded.summaryComments, 1)
			assert.lengthOf(recorded.checks, 1)
			assert.notInclude(at(recorded.summaryComments, 0).body, "Still open from earlier reviews")
			assert.notInclude(at(recorded.summaryComments, 0).body, "Carried issue F0")
			assert.deepEqual(at(recorded.checks, 0).state, { status: "completed", conclusion: "success" })
			assert.equal(at(recorded.checks, 0).title, "Confidence 10/10 · No issues found")
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("preserves ticked before-merge steps when refreshing the summary comment", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const step = new PrReviewMergeStep({
				kind: "migration",
				title: "Apply database migration",
				source: "diff",
				key: "migration:apply",
			})
			const repositoryId = yield* seedPublishedReview({
				findings: [reportFinding("F1")],
				beforeMerge: [step],
			})
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(PrReviewMergeSteps).values({
						id: "step-1",
						orgId,
						repositoryId,
						number: 612,
						key: "migration:apply",
						kind: "migration",
						title: "Apply database migration",
						source: "diff",
						path: null,
						status: "done",
						doneBy: "octocat",
						doneAt: 500,
						firstReviewId: REVIEW_ID,
						lastReviewId: REVIEW_ID,
						createdAt: 0,
						updatedAt: 500,
					}),
				),
			)
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "913" }))
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissed F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.lengthOf(recorded.summaryComments, 1)
			assert.include(
				at(recorded.summaryComments, 0).body,
				"- [x] **Migration** · Apply database migration",
			)
			assert.include(at(recorded.summaryComments, 0).body, "ticked by @octocat")
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("does not rewrite the summary or check run when a reply settles zero findings", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview()
			const conversations = yield* PrReviewConversationService

			const first = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "920" }))
			yield* conversations.submitReply(orgId, first.replyId!, "Just explaining.")

			const second = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "921" }))
			yield* conversations.submitReply(orgId, second.replyId!, "Unknown handle.", {
				dismissed: ["F99"],
				resolved: ["F100"],
			})

			assert.lengthOf(recorded.posted, 2)
			assert.lengthOf(recorded.summaryComments, 0)
			assert.lengthOf(recorded.checks, 0)
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("does not rewrite the summary or check run when the head moved or reply posting failed", () => {
		const testDbA = createTestDb(trackedDbs)
		const recordedA = record()
		const live = { current: head() }
		const staleHead = Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview()
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "930" }))
			// PR moves to a newer head before the reply settles F1.
			live.current = head({ headSha: sha("3333333333333333333333333333333333333333") })
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.lengthOf(recordedA.posted, 1)
			assert.lengthOf(recordedA.summaryComments, 0)
			assert.lengthOf(recordedA.checks, 0)
		}).pipe(Effect.provide(layerFor(testDbA, recordedA, { livePr: live })))

		const testDbB = createTestDb(trackedDbs)
		const recordedB = record()
		const postFails = { value: false }
		const failedPost = Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview()
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "931" }))
			postFails.value = true
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.lengthOf(recordedB.posted, 0)
			assert.lengthOf(recordedB.summaryComments, 0)
			assert.lengthOf(recordedB.checks, 0)
		}).pipe(Effect.provide(layerFor(testDbB, recordedB, { postFails })))

		const testDbC = createTestDb(trackedDbs)
		const recordedC = record()
		const activeReview = Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview()
			yield* seedPublishedReview({
				reviewId: EARLIER_REVIEW_ID,
				headSha: EARLIER_HEAD,
				status: "running",
				findings: [],
			})
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "932" }))
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.lengthOf(recordedC.posted, 1)
			assert.lengthOf(recordedC.summaryComments, 0)
			assert.lengthOf(recordedC.checks, 0)
		}).pipe(Effect.provide(layerFor(testDbC, recordedC)))

		const testDbD = createTestDb(trackedDbs)
		const recordedD = record()
		const statusNotice = Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview()
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "933" }))
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.lengthOf(recordedD.posted, 1)
			// Existing comment carries a status notice, so neither the summary comment nor check run is overwritten.
			assert.lengthOf(recordedD.summaryComments, 0)
			assert.lengthOf(recordedD.checks, 0)
		}).pipe(
			Effect.provide(
				layerFor(testDbD, recordedD, {
					commentsByMarker: new Map([
						[
							prReviewCommentMarker(REVIEW_ID, 0),
							withReviewStatus(
								undefined,
								prReviewCommentMarker(REVIEW_ID, 0),
								{ kind: "reviewing", headSha: HEAD },
								"@maple-review-bot",
							) ?? "",
						],
					]),
				}),
			),
		)

		return staleHead.pipe(
			Effect.andThen(failedPost),
			Effect.andThen(activeReview),
			Effect.andThen(statusNotice),
		)
	})

	it.effect("keeps refresh failures non-fatal so a posted reply stays completed", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		const checkFails = { value: true }
		return Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview({ findings: [reportFinding("F1")] })
			const database = yield* Database
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "940" }))
			const replyId = outcome.replyId!
			const result = yield* conversations.submitReply(orgId, replyId, "Dismissing F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.equal(result, "Reply posted.")
			// Check run failed, but summary comment still updated and the reply is completed cleanly.
			assert.lengthOf(recorded.summaryComments, 1)
			assert.lengthOf(recorded.checks, 0)
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviewReplies)
						.select("status", "error")
						.where(($) => [$.id.eq(replyId)]),
				),
			)
			assert.deepEqual(rows, [{ status: "completed", error: null }])
		}).pipe(Effect.provide(layerFor(testDb, recorded, { checkFails })))
	})

	it.effect("does not refresh a partial review that has no published summary comment", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview({ commentUrl: null })
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "950" }))
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.lengthOf(recorded.posted, 1)
			assert.lengthOf(recorded.summaryComments, 0)
			assert.lengthOf(recorded.checks, 0)
		}).pipe(Effect.provide(layerFor(testDb, recorded)))
	})

	it.effect("skips both summary and check when no published comment exists for the current attempt", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			// Simulates a partial same-head repeat that kept an older commentUrl while bumping commentAttempt.
			yield* seedPublishedReview({ commentAttempt: 1 })
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "951" }))
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.lengthOf(recorded.posted, 1)
			assert.lengthOf(recorded.summaryComments, 0)
			assert.lengthOf(recorded.checks, 0)
		}).pipe(Effect.provide(layerFor(testDb, recorded, { commentsByMarker: new Map() })))
	})

	it.effect(
		"preserves live checkbox ticks from the existing summary comment before edit webhook syncs",
		() => {
			const testDb = createTestDb(trackedDbs)
			const recorded = record()
			const step = new PrReviewMergeStep({
				kind: "migration",
				title: "Apply migration 0001",
				subject: "packages/db/drizzle/0001.sql",
				path: "packages/db/drizzle/0001.sql",
				source: "diff",
			})
			const key = mergeStepKey(step)
			const existingWithTick = Arr.join(
				[
					prReviewCommentMarker(REVIEW_ID, 0),
					"## Maple review",
					"### Before merge",
					`- [x] **Migration** · Apply migration 0001 <!-- ms:${key} -->`,
				],
				"\n",
			)
			return Effect.gen(function* () {
				yield* seed
				yield* seedPublishedReview({ findings: [reportFinding("F1")], beforeMerge: [step] })
				const conversations = yield* PrReviewConversationService
				const outcome = yield* conversations.onPullRequestComment(
					orgId,
					comment({ commentId: "952" }),
				)
				yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F1.", {
					dismissed: ["F1"],
					resolved: [],
				})
				assert.lengthOf(recorded.summaryComments, 1)
				assert.include(at(recorded.summaryComments, 0).body, "- [x]")
				assert.lengthOf(recorded.checks, 1)
				assert.include(at(recorded.checks, 0).summary, "- [x] **Migration** · Apply migration 0001")
				assert.equal(at(recorded.checks, 0).skipIfInProgress, true)
			}).pipe(
				Effect.provide(
					layerFor(testDb, recorded, {
						commentsByMarker: new Map([[prReviewCommentMarker(REVIEW_ID, 0), existingWithTick]]),
					}),
				),
			)
		},
	)

	it.effect("skips the check write when summary comment lookup fails before eligibility is known", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded = record()
		const summaryFails = { value: true }
		return Effect.gen(function* () {
			yield* seed
			yield* seedPublishedReview({ findings: [reportFinding("F1")] })
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment({ commentId: "953" }))
			yield* conversations.submitReply(orgId, outcome.replyId!, "Dismissing F1.", {
				dismissed: ["F1"],
				resolved: [],
			})
			assert.lengthOf(recorded.posted, 1)
			assert.lengthOf(recorded.summaryComments, 0)
			assert.lengthOf(recorded.checks, 0)
		}).pipe(Effect.provide(layerFor(testDb, recorded, { summaryFails })))
	})
})
