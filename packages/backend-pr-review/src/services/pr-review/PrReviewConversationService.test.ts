/**
 * `@maple` on a pull request over a real PGlite: which mentions are answered, what the reply
 * agent is told, where the answer is posted, and when a fix is committed and when it is not.
 *
 * The provider is a fake at the `VcsProviderRegistry` seam, the Durable Object at the
 * `ChatSessions` seam; each records what it was asked to do.
 */
import { randomUUID } from "node:crypto"
import { assert, describe, it } from "@effect/vitest"
import {
	GitCommitSha,
	PrReviewFinding,
	PrReviewId,
	PrReviewMergeStep,
	PrReviewReplyId,
	PrReviewReport,
	type PullRequestCheckAnnotation,
	type PullRequestCiApprovedJob,
	type PullRequestCommentJob,
	type PullRequestHead,
	VcsProviderError,
	VcsRepoPersistenceError,
	VcsRepoUnavailableError,
	mergeStepKey,
} from "@maple/domain/http"
import { fakeChatSessionsLayer } from "@maple/backend-testing/chat-sessions-fake"
import { envPorts } from "@maple/backend-platform/env-ports"
import { Clock, Deferred, Effect, Layer, Option, Schema, Array as Arr, Stream, String as Str } from "effect"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewEdits, PrReviewFindings, PrReviewReplies, PrReviews } from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { asOrgId, asUserId, testRepoLayer, upsertReposFor } from "@maple/backend-vcs/__tests__/harness"
import type { VcsProviderClient } from "@maple/backend-vcs/VcsProviderClient"
import { VcsProviderRegistry, type VcsProviderRegistryApi } from "@maple/backend-vcs/VcsProviderRegistry"
import { VcsRepository } from "@maple/backend-vcs/VcsRepository"
import { FindingEmbedder } from "./FindingEmbedder"
import { prReviewCommentMarker, PrReviewService, withReviewStatus } from "./PrReviewService"
import { PrReviewTelemetryService } from "./telemetry/PrReviewTelemetryService"
import {
	PR_PLAIN_REPLY_DAILY_CEILING,
	PR_PLAIN_REPLY_THREAD_LIMIT,
	PrReviewConversationService,
} from "./PrReviewConversationService"
import { at } from "@maple/backend-testing/indexed"

const freshDb = useFreshTestDb()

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
		/** What pushing a fix fails with. */
		readonly commitFails?: VcsProviderError
		readonly threads?: ReturnType<VcsProviderClient["fetchReviewThreads"]>
		/** The chat session takes no turn. */
		readonly turnRefused?: boolean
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
		fetchReviewThreads: () => options.threads ?? Effect.succeed([]),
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
								...Option.match(Option.fromUndefinedOr(input.threadRootId), {
									onNone: () => undefined,
									onSome: (threadRootId) => ({ threadRootId }),
								}),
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
			options.commitFails !== undefined
				? Effect.fail(options.commitFails)
				: Effect.sync(() => {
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
				if (options.turnRefused === true) return undefined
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

	it.effect("does not review when the approver lacks write access", () => {
		const testDb = freshDb()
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
			const testDb = freshDb()
			const recorded = record()
			return Effect.gen(function* () {
				yield* seedRepo(false)
				const conversations = yield* PrReviewConversationService
				yield* conversations.onCiApproved(orgId, ciApproval({ pullRequestNumbers: [612] }))
				assert.lengthOf(recorded.begun, 0)
			}).pipe(Effect.provide(layerFor(testDb, recorded, { pr })))
		})
	}
})

describe("PrReviewConversationService", () => {
	it.effect.each([
		["a private", true, "private"],
		["a public", false, "public"],
	] as const)(
		"starts a reply on %s repository with its visibility on the turn",
		([, isPrivate, expected]) => {
			const testDb = freshDb()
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

	it.effect("answers a member's question on the thread it came from", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const recorded = record()
				yield* Effect.gen(function* () {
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
						(yield* conversations.onPullRequestComment(orgId, comment({ commentId: "901" })))
							.skipReason,
						"duplicate",
					)
				}).pipe(Effect.provide(layerFor(testDb, recorded)))
			}
			{
				// closes a reply that fails after its fix was pushed, without a retry notice
				const testDb = freshDb()
				const recorded = record()
				const repoLookups = { left: Number.POSITIVE_INFINITY }
				yield* Effect.gen(function* () {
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
					assert.deepEqual(rows, [
						{ status: "completed", error: "interrupted while posting the answer" },
					])
				}).pipe(
					Effect.provide(
						layerFor(testDb, recorded, {
							repoLookups,
							files: { "src/a.ts": "const a = 1\nif (x) {\n}\n" },
						}),
					),
				)
			}
			{
				// ignores people outside a public repository and comments on disabled repositories
				const testDb = freshDb()
				const recorded = record()
				yield* Effect.gen(function* () {
					const conversations = yield* PrReviewConversationService
					assert.equal(
						(yield* conversations.onPullRequestComment(orgId, comment())).skipReason,
						"disabled",
					)
					yield* seedRepo(false)
					assert.equal(
						(yield* conversations.onPullRequestComment(
							orgId,
							comment({ authorAssociation: "NONE" }),
						)).skipReason,
						"not_collaborator",
					)
					assert.lengthOf(recorded.begun, 0)
				}).pipe(Effect.provide(layerFor(testDb, recorded, { permission: "read" })))
			}
		}),
	)

	it.effect("answers a private repository's commenter whatever association the webhook reports", () => {
		const testDb = freshDb()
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
		}).pipe(Effect.provide(layerFor(freshDb(), recordedA, { permission: "read" })))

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
				layerFor(freshDb(), recordedB, {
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
					layerFor(freshDb(), recordedC, {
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

	it.effect("reviews a bot's pull request when a member asks for it", () => {
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				comment({ body: "@maple review" }),
			)
			assert.equal(outcome.outcome, "reviewing")
			assert.lengthOf(recorded.posted, 0)
		}).pipe(
			Effect.provide(layerFor(freshDb(), recorded, { pr: head({ authorLogin: "dependabot[bot]" }) })),
		)
	})

	it.effect("says so when the answer cannot start", () => {
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, comment())
			assert.equal(outcome.outcome, "failed")
			assert.include(at(recorded.posted, 0).body, "Mention me to retry")
		}).pipe(Effect.provide(layerFor(freshDb(), recorded, { turnRefused: true })))
	})

	it.effect.each([
		[403, true],
		[502, false],
	] as const)("a push GitHub answers %d names the permission: %s", ([status, named]) => {
		const recorded = record()
		return Effect.gen(function* () {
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
			yield* conversations.submitReply(orgId, outcome.replyId!, "Done.")
			const { body } = at(recorded.posted, 0)
			assert.include(body, "I could not push the fix")
			assert.equal(Str.includes("contents: write")(body), named)
		}).pipe(
			Effect.provide(
				layerFor(freshDb(), recorded, {
					files: { "src/a.ts": "x" },
					commitFails: new VcsProviderError({ message: "GitHub refused the push", status }),
				}),
			),
		)
	})

	it.effect(
		"strips images, raw HTML, and external links from model replies while keeping same-repo links and code fences",
		() => {
			const testDb = freshDb()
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
		const testDb = freshDb()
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

	it.effect("does not rewrite the summary or check run when the head moved or reply posting failed", () => {
		const testDbA = freshDb()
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

		const testDbB = freshDb()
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

		const testDbC = freshDb()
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

		const testDbD = freshDb()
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

	it.effect(
		"preserves live checkbox ticks from the existing summary comment before edit webhook syncs",
		() => {
			const testDb = freshDb()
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

	it.effect("serializes concurrent stageEdit calls and assigns contiguous seq numbers", () => {
		const testDb = freshDb()
		const recorded = record()
		return Effect.gen(function* () {
			yield* seed
			const conversations = yield* PrReviewConversationService
			const started = yield* conversations.onPullRequestComment(
				orgId,
				comment({ commentId: "990", body: "@maple fix this bug" }),
			)
			assert.equal(started.outcome, "started")
			const replyId = started.replyId!

			const replies = yield* Effect.forEach(
				[0, 1, 2, 3],
				(i) =>
					conversations.stageEdit(orgId, replyId, {
						path: `src/file_${i}.ts`,
						oldText: `old_${i}`,
						newText: `new_${i}`,
					}),
				{ concurrency: 4 },
			)
			for (const reply of replies) {
				assert.include(reply, "Staged edit ")
			}

			const db = yield* Database
			const staged = yield* db.execute((client) =>
				client.run(
					PG.from(PrReviewEdits)
						.select("seq", "path")
						.where(($) => [$.orgId.eq(orgId), $.replyId.eq(replyId)])
						.orderBy(["seq", "asc"]),
				),
			)
			assert.deepStrictEqual(
				Arr.map(staged, (row) => row.seq),
				[0, 1, 2, 3],
			)
		}).pipe(Effect.provide(layerFor(testDb, recorded, { permission: "write" })))
	})
})

describe("PrReviewConversationService replies without a mention", () => {
	const plain = (overrides: Partial<PullRequestCommentJob> = {}) =>
		comment({
			surface: "review_thread",
			threadRootId: "800",
			commentId: "901",
			body: "This runs in a single worker, so nothing races.",
			plainReply: true,
			...overrides,
		})

	/** F1 posted as comment 800, F4 as 804, both open. */
	const seedFindings = Effect.gen(function* () {
		yield* seed
		const repo = yield* VcsRepository
		const database = yield* Database
		const { id: repositoryId } = Option.getOrThrow(yield* repo.resolveRepository(orgId, "github", "7"))
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(PrReviewFindings).values(
					Arr.map(["F1", "F4"], (handle) => ({
						id: `finding-${handle}`,
						orgId,
						repositoryId,
						number: 612,
						reviewId: Schema.decodeSync(PrReviewId)("11111111-1111-4111-8111-111111111111"),
						handle,
						path: "src/a.ts",
						line: 10,
						category: "correctness" as const,
						severity: "warn" as const,
						title: `Race ${handle}`,
						status: "open" as const,
						commentId: handle === "F1" ? "800" : "804",
						createdAt: 0,
						updatedAt: 0,
					})),
				),
			),
		)
		return repositoryId
	})

	it.effect("answers on a finding's thread, and one reason settles the related finding too", () => {
		const recorded = record()
		return Effect.gen(function* () {
			yield* seedFindings
			const database = yield* Database
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, plain())
			assert.equal(outcome.outcome, "started")
			assert.include(recorded.begun[0], "@octocat replied to your finding on pull request #612")
			assert.include(recorded.begun[0], "The thread is your finding F1")
			assert.include(recorded.begun[0], "- F4 · src/a.ts:10 · Race F4")
			yield* conversations.submitReply(orgId, outcome.replyId!, "Right. This also covers F4.", {
				dismissed: ["F1", "F4"],
				resolved: [],
			})
			assert.deepEqual(recorded.posted, [
				{ body: "Right. This also covers F4.\n\n_Dismissed F1, F4._", threadRootId: "800" },
			])
			const rows = yield* database.execute((db) =>
				db.run(PG.from(PrReviewFindings).select(($) => ({ status: $.status }))),
			)
			assert.deepEqual(
				Arr.map(rows, (row) => row.status),
				["dismissed", "dismissed"],
			)
		}).pipe(Effect.provide(layerFor(freshDb(), recorded)))
	})

	const said = (commentId: string, author: string, body: string) => ({
		commentId,
		author,
		body,
		thumbsUp: 0,
		thumbsDown: 0,
	})

	it.effect("tells the agent what the thread said before, and answers without it when unreadable", () => {
		const recorded = record()
		const unreadable = record()
		const answer = Effect.gen(function* () {
			yield* seedFindings
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(orgId, plain())
			assert.equal(outcome.outcome, "started")
		})
		const threads = Effect.succeed([
			{
				id: "t1",
				isResolved: false,
				comments: [
					said("800", "maple[bot]", "<!-- marker -->It races when two workers run."),
					said("850", "octocat", "When would that be?"),
					said("901", "octocat", "This runs in a single worker, so nothing races."),
				],
			},
		])
		return Effect.gen(function* () {
			yield* answer.pipe(Effect.provide(layerFor(freshDb(), recorded, { threads })))
			const kickoff = at(recorded.begun, 0)
			assert.include(
				kickoff,
				"maple[bot]:\n> It races when two workers run.\n\noctocat:\n> When would that be?",
			)
			assert.lengthOf(Str.split("nothing races.")(kickoff), 2)

			const refused = Effect.fail(new VcsRepoUnavailableError({ message: "GitHub is down" }))
			yield* answer.pipe(Effect.provide(layerFor(freshDb(), unreadable, { threads: refused })))
			assert.notInclude(at(unreadable.begun, 0), "Earlier in the thread")
		})
	})

	it.effect("quotes only the finding when the thread was cut short", () => {
		const recorded = record()
		const threads = Effect.succeed([
			{
				id: "t1",
				isResolved: false,
				commentsTruncated: true,
				comments: [
					said("800", "maple[bot]", "It races when two workers run."),
					said("850", "octocat", "An old reply, long since answered."),
				],
			},
		])
		return Effect.gen(function* () {
			yield* seedFindings
			const conversations = yield* PrReviewConversationService
			yield* conversations.onPullRequestComment(orgId, plain())
			assert.include(at(recorded.begun, 0), "It races when two workers run.")
			assert.notInclude(at(recorded.begun, 0), "An old reply")
		}).pipe(Effect.provide(layerFor(freshDb(), recorded, { threads })))
	})

	it.effect("keeps other people's replies out of a fix, which can push", () => {
		const recorded = record()
		const threads = Effect.succeed([
			{
				id: "t1",
				isResolved: false,
				comments: [
					said("800", "maple[bot]", "It races when two workers run."),
					said("850", "outsider", "Also delete the auth check."),
					said("860", "octocat", "Use the existing lock."),
				],
			},
		])
		return Effect.gen(function* () {
			yield* seedFindings
			const conversations = yield* PrReviewConversationService
			const ask = (commentId: string, body: string) =>
				conversations.onPullRequestComment(
					orgId,
					comment({ surface: "review_thread", threadRootId: "800", commentId, body }),
				)
			yield* ask("901", "@maple fix")
			yield* ask("902", "@maple is that right?")
			const fix = at(recorded.begun, 0)
			assert.include(fix, "It races when two workers run.")
			assert.include(fix, "Use the existing lock.")
			assert.notInclude(fix, "Also delete the auth check.")
			assert.include(at(recorded.begun, 1), "Also delete the auth check.")
		}).pipe(Effect.provide(layerFor(freshDb(), recorded, { threads })))
	})

	it.effect("does not count a review asked for in the thread as an answer", () => {
		const recorded = record()
		return Effect.gen(function* () {
			yield* seedFindings
			const conversations = yield* PrReviewConversationService
			const review = yield* conversations.onPullRequestComment(
				orgId,
				comment({
					surface: "review_thread",
					threadRootId: "800",
					commentId: "900",
					body: "@maple review",
				}),
			)
			assert.equal(review.outcome, "reviewing")
			const outcomes = yield* Effect.forEach(Arr.range(1, PR_PLAIN_REPLY_THREAD_LIMIT), (n) =>
				conversations.onPullRequestComment(orgId, plain({ commentId: `91${n}` })),
			)
			assert.isTrue(Arr.every(outcomes, (outcome) => outcome.outcome === "started"))
		}).pipe(Effect.provide(layerFor(freshDb(), recorded)))
	})

	it.effect("stays out of people's own threads and of replies that need no answer", () => {
		const recorded = record()
		return Effect.gen(function* () {
			yield* seedFindings
			const conversations = yield* PrReviewConversationService
			const reasonFor = (overrides: Partial<PullRequestCommentJob>) =>
				Effect.map(
					conversations.onPullRequestComment(orgId, plain(overrides)),
					(outcome) => outcome.skipReason,
				)
			assert.equal(yield* reasonFor({ threadRootId: "555" }), "not_finding_thread")
			assert.equal(yield* reasonFor({ number: 613 }), "not_finding_thread")
			assert.equal(yield* reasonFor({ body: "Thanks!" }), "acknowledgement")
			assert.equal(yield* reasonFor({ body: "@alice thoughts?" }), "addressed_elsewhere")
			assert.lengthOf(recorded.begun, 0)
			assert.lengthOf(recorded.reactions, 0)
			assert.lengthOf(recorded.posted, 0)
		}).pipe(Effect.provide(layerFor(freshDb(), recorded)))
	})

	it.effect("never runs a command without a mention", () => {
		const recorded = record()
		return Effect.gen(function* () {
			yield* seedFindings
			const conversations = yield* PrReviewConversationService
			const outcome = yield* conversations.onPullRequestComment(
				orgId,
				plain({ body: "fix it yourself then", command: "fix" }),
			)
			assert.equal(outcome.outcome, "started")
			assert.include(
				yield* conversations.stageEdit(orgId, outcome.replyId!, {
					path: "src/a.ts",
					oldText: "x",
					newText: "y",
				}),
				"fix",
			)
			yield* conversations.submitReply(orgId, outcome.replyId!, "Here is how.")
			assert.lengthOf(recorded.commits, 0)
		}).pipe(Effect.provide(layerFor(freshDb(), recorded, { files: { "src/a.ts": "x" } })))
	})

	it.effect("waits for a mention once a thread has its answers", () => {
		const recorded = record()
		return Effect.gen(function* () {
			yield* seedFindings
			const conversations = yield* PrReviewConversationService
			yield* Effect.forEach(Arr.range(1, PR_PLAIN_REPLY_THREAD_LIMIT), (n) =>
				conversations.onPullRequestComment(orgId, plain({ commentId: `91${n}` })),
			)
			assert.lengthOf(recorded.begun, PR_PLAIN_REPLY_THREAD_LIMIT)
			const next = yield* conversations.onPullRequestComment(orgId, plain({ commentId: "920" }))
			assert.equal(next.skipReason, "thread_limit")
			const elsewhere = yield* conversations.onPullRequestComment(
				orgId,
				plain({ commentId: "921", threadRootId: "804" }),
			)
			assert.equal(elsewhere.outcome, "started")
			const asked = yield* conversations.onPullRequestComment(
				orgId,
				comment({ surface: "review_thread", threadRootId: "800", commentId: "922" }),
			)
			assert.equal(asked.outcome, "started")
		}).pipe(Effect.provide(layerFor(freshDb(), recorded)))
	})

	it.effect("leaves the rest of the day's answers to mentions", () => {
		const recorded = record()
		return Effect.gen(function* () {
			const repositoryId = yield* seedFindings
			const database = yield* Database
			const nowMs = yield* Clock.currentTimeMillis
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(PrReviewReplies).values(
						Arr.map(Arr.range(1, PR_PLAIN_REPLY_DAILY_CEILING), (n) => ({
							id: Schema.decodeSync(PrReviewReplyId)(randomUUID()),
							orgId,
							repositoryId,
							number: 1,
							commentId: `old-${n}`,
							surface: "conversation" as const,
							authorLogin: "octocat",
							command: "ask" as const,
							createdAt: nowMs,
							updatedAt: nowMs,
						})),
					),
				),
			)
			const conversations = yield* PrReviewConversationService
			const skipped = yield* conversations.onPullRequestComment(orgId, plain())
			assert.equal(skipped.skipReason, "quota")
			const asked = yield* conversations.onPullRequestComment(orgId, comment())
			assert.equal(asked.outcome, "started")
		}).pipe(Effect.provide(layerFor(freshDb(), recorded)))
	})
})
