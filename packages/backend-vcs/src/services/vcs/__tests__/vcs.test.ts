import { assert, describe, it } from "@effect/vitest"
import { unusedVcsProvider } from "@maple/backend-vcs/vcs-provider-test-support"
import { makeGate } from "@maple/backend-testing/gate"
import { nth } from "@maple/backend-testing/nth"
import { randomUUID } from "node:crypto"
import {
	AuditTrailPersistenceError,
	type PullRequestEventJob,
	type PullRequestSummary,
	VcsInstallation,
	VcsInstallationGoneError,
	VcsProviderError,
	VcsRateLimitedError,
	VcsRepoDecodeError,
	VcsRepositoryBlockedError,
	VcsRepoUnavailableError,
	VcsSyncJob,
	VcsWebhookParseError,
	VcsWebhookSignatureError,
	type WorkflowJobAnnotation,
	type WorkflowJobJob,
} from "@maple/domain/http"
import {
	Array as Arr,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Schema,
	Stream,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import {
	COMMIT_PAGES_PER_INVOCATION,
	GithubAppClient,
} from "@maple/backend-vcs/vendor/github/GithubAppClient"
import { FetchHttpClient, HttpClient } from "effect/http"
import { GithubProvider } from "@maple/backend-vcs/vendor/github/GithubProvider"
import type { VcsProviderClient } from "@maple/backend-vcs/VcsProviderClient"
import { VcsProviderRegistry, type VcsProviderRegistryApi } from "@maple/backend-vcs/VcsProviderRegistry"
import {
	DependencyScanSink,
	PullRequestCommentSink,
	PullRequestChecklistSink,
	PullRequestCiApprovalSink,
	RepoScanSink,
	PullRequestEventSink,
} from "@maple/backend-vcs/PullRequestEventSink"
import { WorkflowEventSink } from "@maple/backend-vcs/WorkflowEventSink"
import { AuditEventSink } from "@maple/backend-core/audit-trail/AuditEventSink"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { ANY_REPO_SYNC_STATUS, VcsRepository } from "@maple/backend-vcs/VcsRepository"

import { VcsWebhookDedupeService } from "@maple/backend-vcs/VcsWebhookDedupeService"
import { QUEUE_MESSAGE_LIMIT_BYTES, VcsSyncQueue } from "@maple/backend-vcs/VcsSyncQueue"
import {
	chunkCommitRows,
	COMMIT_INSERT_MAX_BYTES,
	COMMIT_INSERT_MAX_ROWS,
} from "@maple/backend-vcs/history-store"
import { MAX_BACKFILL_STALL_RETRIES, VcsSyncService } from "@maple/backend-vcs/VcsSyncService"
import {
	asOrgId,
	asUserId,
	expectSome,
	findError,
	GITHUB_APP_CONFIG,
	installationFor,
	jsonResponse,
	markInstStatusFor,
	markRemovedFor,
	purgeInstallationFor,
	recordingQueue,
	repoFor,
	reposOfInstallation,
	scriptedHttp,
	sign,
	testEnv,
	testRepoLayer,
	upsertCommitsFor,
	upsertReposFor,
	type VcsRepo,
	WEBHOOK_SECRET,
} from "./harness"
import { decodeGitCommitSha } from "./fixtures"

const freshDb = useFreshTestDb()

const SHA = "abc1230000000000000000000000000000000def"

const repoLayer = (testDb: TestDb) => testRepoLayer(testDb)

// GithubProvider over the real HttpClient; only the webhook-parse path (no HTTP)
// is exercised through it, so the live fetch layer is never actually invoked.
const providerLayer = (extraEnv: Record<string, string> = {}) => {
	const env = testEnv({ GITHUB_APP_WEBHOOK_SECRET: WEBHOOK_SECRET, ...extraEnv })
	const client = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
		Layer.provide(Layer.mergeAll(env, FetchHttpClient.layer)),
	)
	return Layer.effect(GithubProvider, GithubProvider.make).pipe(Layer.provide(Layer.mergeAll(env, client)))
}

// Same as providerLayer but with NO webhook secret configured — exercises the
// operator-misconfig (`secret_not_configured`) signature-rejection branch.
const providerLayerNoSecret = () => {
	const env = testEnv()
	const client = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
		Layer.provide(Layer.mergeAll(env, FetchHttpClient.layer)),
	)
	return Layer.effect(GithubProvider, GithubProvider.make).pipe(Layer.provide(Layer.mergeAll(env, client)))
}

// Build a GithubProvider whose HTTP responses are scripted in call order. The
// first call is always the installation-token mint.
const stubbedProviderLayer = (
	responders: ReadonlyArray<() => Response>,
	receivedRateLimit?: Deferred.Deferred<void>,
) => {
	const http =
		receivedRateLimit === undefined
			? scriptedHttp(responders)
			: Layer.effect(
					HttpClient.HttpClient,
					Effect.map(HttpClient.HttpClient, (client) =>
						HttpClient.tap(client, (response) =>
							response.status === 429
								? Deferred.succeed(receivedRateLimit, undefined)
								: Effect.void,
						),
					),
				).pipe(Layer.provide(scriptedHttp(responders)))
	const env = testEnv({ ...GITHUB_APP_CONFIG, GITHUB_APP_WEBHOOK_SECRET: WEBHOOK_SECRET })
	const client = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
		Layer.provide(Layer.mergeAll(env, http)),
	)
	return Layer.effect(GithubProvider, GithubProvider.make).pipe(Layer.provide(Layer.mergeAll(env, client)))
}

const tokenResponse = () => jsonResponse({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" })

const commitJson = (sha: string) => ({
	sha,
	html_url: `https://github.com/octo/repo/commit/${sha}`,
	commit: {
		message: "m",
		author: { name: "A", email: "a@x.io", date: "2026-01-01T00:00:00Z" },
		committer: { date: "2026-01-01T00:00:00Z" },
	},
	author: { login: "octo" },
})

const commitsResponse = (shas: ReadonlyArray<string>) => jsonResponse(Arr.map(shas, commitJson))

// 429 carrying retry-after (seconds): 0 ⇒ ride out inline; large ⇒ defer.
const rateLimited = (retryAfterSeconds: number) =>
	new Response("rate limited", { status: 429, headers: { "retry-after": String(retryAfterSeconds) } })

const hexShas = (count: number) =>
	Array.from({ length: count }, (_, n) => Str.padStart(40, "0")(n.toString(16)))

describe("GithubProvider.webhookToJobs", () => {
	const pushBody = JSON.stringify({
		ref: "refs/heads/main",
		repository: { id: 7, owner: { login: "octo" } },
		installation: { id: 42 },
		after: SHA,
		commits: [
			{
				id: SHA,
				message: "hello world",
				timestamp: "2026-01-01T00:00:00Z",
				url: `https://github.com/octo/repo/commit/${SHA}`,
				author: { name: "Octo Cat", email: "octo@x.io", username: "octocat" },
			},
		],
	})

	it.effect("maps a validly-signed push to a push job", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "push", "x-hub-signature-256": sign(pushBody) },
				rawBody: pushBody,
			})
			assert.strictEqual(jobs.length, 1)
			const job = nth(jobs, 0)
			assert.strictEqual(job.kind, "push")
			if (job.kind !== "push") return
			assert.strictEqual(job.externalInstallationId, "42")
			assert.strictEqual(job.externalRepoId, "7")
			assert.strictEqual(job.branch, "main")
			assert.strictEqual(job.commits.length, 1)
			assert.strictEqual(nth(job.commits, 0).sha, SHA)
			assert.strictEqual(nth(job.commits, 0).authorLogin, "octocat")
			// Push payloads carry no avatar URL — the provider derives one from the
			// committer login against the commit's own host (here github.com), so the
			// dashboard never has to patch a null avatar.
			assert.strictEqual(nth(job.commits, 0).authorAvatarUrl, "https://github.com/octocat.png?size=64")
		}).pipe(Effect.provide(providerLayer())),
	)

	const pullRequestBody = ({
		pull_request: prOverrides,
		...overrides
	}: Record<string, unknown> & { pull_request?: Record<string, unknown> } = {}) =>
		JSON.stringify({
			action: "closed",
			number: 612,
			repository: { id: 7, full_name: "octo/repo" },
			installation: { id: 42 },
			...overrides,
			// Merged separately, and after the top-level spread, so an override of
			// one PR field does not drop the rest of the payload.
			pull_request: {
				html_url: "https://github.com/octo/repo/pull/612",
				title: "Fix the checkout crash",
				body: "Fixes the crash.",
				user: { login: "octocat" },
				author_association: "CONTRIBUTOR",
				merged: true,
				merge_commit_sha: SHA,
				merged_at: "2026-01-02T03:04:05Z",
				...prOverrides,
			},
		})

	it.effect("maps a merged pull request to a pull-request-event job", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = pullRequestBody()
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			assert.strictEqual(jobs.length, 1)
			const job = nth(jobs, 0)
			assert.strictEqual(job.kind, "pull-request-event")
			if (job.kind !== "pull-request-event") return
			assert.strictEqual(job.repoFullName, "octo/repo")
			assert.strictEqual(job.number, 612)
			assert.strictEqual(job.merged, true)
			assert.strictEqual(job.mergeCommitSha, SHA)
			assert.strictEqual(job.authorLogin, "octocat")
			assert.strictEqual(job.authorAssociation, "CONTRIBUTOR")
			assert.strictEqual(job.mergedAtMs, Date.parse("2026-01-02T03:04:05Z"))
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("caps oversized pull request and comment bodies below the queue message byte limit", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			// Mix multi-byte emoji and newlines to exercise UTF-8 and JSON escaping near the cap.
			const issueRef = "maple-issue:11111111-2222-4333-8444-555555555555"
			const hugePrBody = `Fixes issue-123\n${Str.repeat(34_000)("界")}\n${Str.repeat(10_000)('🚀"line"\n')}\n${issueRef}`
			const prPayload = pullRequestBody({ pull_request: { body: hugePrBody } })
			const prJobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(prPayload) },
				rawBody: prPayload,
			})
			assert.strictEqual(prJobs.length, 1)
			const prJob = nth(prJobs, 0)
			assert.strictEqual(prJob.kind, "pull-request-event")
			if (prJob.kind !== "pull-request-event") return
			assert.isTrue(Buffer.byteLength(JSON.stringify(prJob)) < QUEUE_MESSAGE_LIMIT_BYTES)
			if (prJob.body === null) return assert.fail("expected truncated PR body")
			assert.isTrue(Str.startsWith("Fixes issue-123\n")(prJob.body))
			assert.isTrue(Str.includes(issueRef)(prJob.body))
			assert.isTrue(prJob.body.length < hugePrBody.length)
			// Never leave a dangling UTF-16 high surrogate at the cut point.
			assert.isFalse(
				Option.exists(
					Str.charCodeAt(prJob.body.length - 1)(prJob.body),
					(code) => code >= 0xd800 && code <= 0xdbff,
				),
			)

			const hugeComment = `\`\`\`\n@maple fix\n${Str.repeat(200_000)("x")}\n\`\`\`\n@maple review`
			const issuePayload = commentBody("issue_comment", { body: hugeComment })
			const issueJobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "issue_comment", "x-hub-signature-256": sign(issuePayload) },
				rawBody: issuePayload,
			})
			assert.strictEqual(issueJobs.length, 1)
			const issueJob = nth(issueJobs, 0)
			assert.strictEqual(issueJob.kind, "pull-request-comment")
			if (issueJob.kind !== "pull-request-comment") return
			assert.isTrue(Buffer.byteLength(JSON.stringify(issueJob)) < QUEUE_MESSAGE_LIMIT_BYTES)
			assert.strictEqual(issueJob.command, "review")

			const reviewPayload = commentBody("pull_request_review_comment", { body: hugeComment })
			const reviewJobs = yield* provider.webhookToJobs({
				headers: {
					"x-github-event": "pull_request_review_comment",
					"x-hub-signature-256": sign(reviewPayload),
				},
				rawBody: reviewPayload,
			})
			assert.strictEqual(reviewJobs.length, 1)
			const reviewJob = nth(reviewJobs, 0)
			assert.strictEqual(reviewJob.kind, "pull-request-comment")
			if (reviewJob.kind !== "pull-request-comment") return
			assert.isTrue(Buffer.byteLength(JSON.stringify(reviewJob)) < QUEUE_MESSAGE_LIMIT_BYTES)
			assert.strictEqual(reviewJob.command, "review")
		}).pipe(Effect.provide(providerLayer())),
	)

	interface CommentOverrides {
		readonly in_reply_to_id?: null
		readonly body?: string
		readonly user?: { readonly login: string; readonly type: string }
	}
	const threadFields = { in_reply_to_id: 800, path: "src/a.ts", line: 4 }
	const commentBody = (
		event: "issue_comment" | "pull_request_review_comment",
		overrides: CommentOverrides = {},
	) =>
		JSON.stringify({
			action: "created",
			...(event === "issue_comment"
				? {
						issue: {
							number: 612,
							html_url: "https://github.com/octo/repo/pull/612",
							pull_request: { url: "u" },
						},
					}
				: { pull_request: { number: 612 } }),
			comment: {
				id: 901,
				body: "@maple why a lock?",
				html_url: "https://github.com/octo/repo/pull/612#c901",
				user: { login: "octocat", type: "User" },
				author_association: "MEMBER",
				...(event === "pull_request_review_comment" ? threadFields : undefined),
				...overrides,
			},
			repository: { id: 7, full_name: "octo/repo" },
			installation: { id: 42 },
		})

	it.effect("maps a mention in a review thread to a pull-request-comment job under the thread's root", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const body = commentBody("pull_request_review_comment")
				const jobs = yield* provider.webhookToJobs({
					headers: {
						"x-github-event": "pull_request_review_comment",
						"x-hub-signature-256": sign(body),
					},
					rawBody: body,
				})
				const job = nth(jobs, 0)
				assert.strictEqual(job.kind, "pull-request-comment")
				if (job.kind !== "pull-request-comment") return
				assert.strictEqual(job.surface, "review_thread")
				assert.strictEqual(job.threadRootId, "800")
				assert.strictEqual(job.commentId, "901")
				assert.strictEqual(job.path, "src/a.ts")
				assert.strictEqual(job.authorAssociation, "MEMBER")
				assert.isUndefined(job.plainReply)
			}).pipe(Effect.provide(providerLayer()))

			// maps a reply without a mention as plain, and drops a thread's first comment without one
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const map = (body: string) =>
					provider.webhookToJobs({
						headers: {
							"x-github-event": "pull_request_review_comment",
							"x-hub-signature-256": sign(body),
						},
						rawBody: body,
					})
				const plain = { body: "This runs in a single worker." }
				const job = nth(yield* map(commentBody("pull_request_review_comment", plain)), 0)
				assert.strictEqual(job.kind, "pull-request-comment")
				if (job.kind !== "pull-request-comment") return
				assert.isTrue(job.plainReply)
				assert.strictEqual(job.threadRootId, "800")
				const root = commentBody("pull_request_review_comment", { ...plain, in_reply_to_id: null })
				assert.lengthOf(yield* map(root), 0)
			}).pipe(Effect.provide(providerLayer()))

			// drops comments that do not mention the reviewer, come from a bot, or are on an issue
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const map = (event: "issue_comment" | "pull_request_review_comment", body: string) =>
					provider.webhookToJobs({
						headers: { "x-github-event": event, "x-hub-signature-256": sign(body) },
						rawBody: body,
					})
				assert.lengthOf(yield* map("issue_comment", commentBody("issue_comment")), 1)
				assert.lengthOf(
					yield* map("issue_comment", commentBody("issue_comment", { body: "lgtm" })),
					0,
				)
				assert.lengthOf(
					yield* map(
						"issue_comment",
						commentBody("issue_comment", { user: { login: "maplelabsapp[bot]", type: "Bot" } }),
					),
					0,
				)
				const onIssue = JSON.stringify({
					...JSON.parse(commentBody("issue_comment")),
					issue: { number: 3, html_url: "https://github.com/octo/repo/issues/3" },
				})
				assert.lengthOf(yield* map("issue_comment", onIssue), 0)
			}).pipe(Effect.provide(providerLayer()))

			// maps a person ticking a box on the App's review comment to a checklist job
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const review = (box: " " | "x", extra = "") =>
					Arr.join(
						[
							"<!-- maple-pr-review r1 0 -->",
							"## Maple review",
							`- [${box}] **Secret** · Add secret \`FOO\` <!-- ms:secret:FOO -->`,
							`- [ ] **Manual** · Create the flag <!-- ms:manual:create-the-flag -->${extra}`,
						],
						"\n",
					)
				const edit = (overrides: {
					readonly from?: string
					readonly to?: string
					readonly author?: { readonly login: string; readonly type: string }
					readonly sender?: { readonly login: string; readonly type: string }
				}) =>
					JSON.stringify({
						action: "edited",
						issue: {
							number: 612,
							html_url: "https://github.com/octo/repo/pull/612",
							pull_request: { url: "u" },
						},
						comment: {
							id: 901,
							body: overrides.to ?? review("x"),
							html_url: "https://github.com/octo/repo/pull/612#c901",
							user: overrides.author ?? { login: "maplelabsapp[bot]", type: "Bot" },
						},
						changes: { body: { from: overrides.from ?? review(" ") } },
						sender: overrides.sender ?? { login: "christo", type: "User" },
						repository: { id: 7, full_name: "octo/repo" },
						installation: { id: 42 },
					})
				const map = (body: string) =>
					provider.webhookToJobs({
						headers: { "x-github-event": "issue_comment", "x-hub-signature-256": sign(body) },
						rawBody: body,
					})

				const jobs = yield* map(edit({}))
				assert.lengthOf(jobs, 1)
				const job = nth(jobs, 0)
				assert.strictEqual(job.kind, "pull-request-checklist")
				if (job.kind !== "pull-request-checklist") return
				assert.strictEqual(job.editorLogin, "christo")
				assert.deepStrictEqual(job.ticks, [{ key: "secret:FOO", done: true }])

				// The App re-rendering its own comment, another bot's comment, a person's own comment
				// carrying the marker, and an edit that touched no box: none of them is a tick.
				assert.lengthOf(yield* map(edit({ sender: { login: "maplelabsapp[bot]", type: "Bot" } })), 0)
				assert.lengthOf(yield* map(edit({ author: { login: "other[bot]", type: "Bot" } })), 0)
				assert.lengthOf(yield* map(edit({ author: { login: "mallory", type: "User" } })), 0)
				assert.lengthOf(yield* map(edit({ from: review("x"), to: review("x", " edited") })), 0)
			}).pipe(Effect.provide(providerLayer({ GITHUB_APP_SLUG: "maplelabsapp" })))
		}),
	)

	it.effect("carries the PR's own state, so an edit to a closed PR stays closed", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = pullRequestBody({
				action: "edited",
				pull_request: { merged: false, merged_at: null, state: "closed" },
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			const job = nth(jobs, 0)
			if (job.kind !== "pull-request-event") return assert.fail("expected a pull-request job")
			assert.strictEqual(job.prState, "closed")
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("carries the head and base commits the review runs against", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = pullRequestBody({
				action: "ready_for_review",
				pull_request: {
					merged: false,
					merged_at: null,
					draft: false,
					head: { sha: Str.toUpperCase(SHA), ref: "feat/x", repo: { full_name: "fork/repo" } },
					base: { sha: "not a sha", ref: "main" },
				},
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			const job = nth(jobs, 0)
			if (job.kind !== "pull-request-event") return assert.fail("expected a pull-request job")
			assert.strictEqual(job.action, "ready_for_review")
			// Normalized to lowercase by the brand; a malformed base is dropped, not fatal.
			assert.strictEqual(job.headSha, SHA)
			assert.strictEqual(job.baseSha, undefined)
			assert.strictEqual(job.headRef, "feat/x")
			assert.strictEqual(job.baseRef, "main")
			assert.strictEqual(job.draft, false)
			assert.strictEqual(job.headRepoFullName, "fork/repo")
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("leaves a push commit's avatar null when the committer has no login", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const body = JSON.stringify({
					ref: "refs/heads/main",
					repository: { id: 7, owner: { login: "octo" } },
					installation: { id: 42 },
					commits: [
						{
							id: SHA,
							message: "no linked account",
							timestamp: "2026-01-01T00:00:00Z",
							url: `https://github.com/octo/repo/commit/${SHA}`,
							author: { name: "Octo Cat", email: "octo@x.io" },
						},
					],
				})
				const jobs = yield* provider.webhookToJobs({
					headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
					rawBody: body,
				})
				const job = nth(jobs, 0)
				if (job.kind !== "push") return assert.fail("expected a push job")
				assert.strictEqual(nth(job.commits, 0).authorLogin, null)
				assert.strictEqual(nth(job.commits, 0).authorAvatarUrl, null)
			}).pipe(Effect.provide(providerLayer()))

			// rejects an invalid signature with VcsWebhookSignatureError
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const exit = yield* provider
					.webhookToJobs({
						headers: { "x-github-event": "push", "x-hub-signature-256": "sha256=deadbeef" },
						rawBody: pushBody,
					})
					.pipe(Effect.exit)
				assert.ok(Exit.isFailure(exit))
				assert.ok(Schema.is(VcsWebhookSignatureError)(findError(exit)))
			}).pipe(Effect.provide(providerLayer()))

			// Cloudflare Queue caps at 128 KB; a large push splits by byte size, not commit count.
			// splits a large push into multiple jobs that each stay under the 128 KB queue cap
			yield* Effect.gen(function* () {
				const QUEUE_MESSAGE_LIMIT = 128 * 1024
				const provider = yield* GithubProvider
				const shas = hexShas(400)
				const message = Str.repeat(1024)("x") // ~1 KB messages ⇒ ~440 KB total ⇒ several jobs
				const body = JSON.stringify({
					ref: "refs/heads/main",
					repository: { id: 7, owner: { login: "octo" } },
					installation: { id: 42 },
					commits: Arr.map(shas, (sha) => ({
						id: sha,
						message,
						timestamp: "2026-01-01T00:00:00Z",
						url: `https://github.com/octo/repo/commit/${sha}`,
						author: { name: "Octo Cat", email: "octo@x.io", username: "octocat" },
					})),
				})
				const jobs = yield* provider.webhookToJobs({
					headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
					rawBody: body,
				})
				assert.ok(jobs.length > 1)
				for (const job of jobs) {
					assert.strictEqual(job.kind, "push")
					if (job.kind !== "push") return
					// Every job is independently enqueueable, regardless of the (count-blind) split.
					const wireBytes = Buffer.byteLength(JSON.stringify(Schema.encodeSync(VcsSyncJob)(job)))
					assert.ok(wireBytes < QUEUE_MESSAGE_LIMIT)
					assert.strictEqual(job.externalInstallationId, "42")
					assert.strictEqual(job.externalRepoId, "7")
					assert.strictEqual(job.branch, "main")
				}
				// Every commit is preserved across the slices, in order — none dropped.
				const splitShas = Arr.flatMap(jobs, (job) =>
					job.kind === "push" ? Arr.map(job.commits, (c) => c.sha) : [],
				)
				assert.deepStrictEqual(splitShas, shas)
			}).pipe(Effect.provide(providerLayer()))
		}),
	)

	it.effect("adds an audit-event job for a delivery the audit log keeps, beside its own jobs", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const removed = JSON.stringify({
					action: "deleted",
					installation: { id: 99, account: { login: "acme" } },
					sender: { login: "octocat", id: 1, type: "User" },
				})
				const jobs = yield* provider.webhookToJobs({
					headers: {
						"x-github-event": "installation",
						"x-github-delivery": "d-1",
						"x-hub-signature-256": sign(removed),
					},
					rawBody: removed,
				})
				assert.deepStrictEqual(
					Arr.map(jobs, (job) => job.kind),
					["installation-sync", "audit-event"],
				)
				const audit = jobs[1]
				if (audit?.kind !== "audit-event") return assert.fail("no audit job")
				assert.strictEqual(audit.externalInstallationId, "99")
				assert.strictEqual(audit.event.action, "installation.deleted")
				assert.strictEqual(audit.event.providerEventId, "d-1")
				assert.strictEqual(audit.deliveryId, "d-1")

				// An installation action with no sync still reaches the audit log.
				const accepted = JSON.stringify({
					action: "new_permissions_accepted",
					installation: { id: 99, account: { login: "acme" } },
					sender: { login: "octocat", id: 1, type: "User" },
				})
				const acceptedJobs = yield* provider.webhookToJobs({
					headers: {
						"x-github-event": "installation",
						"x-github-delivery": "d-3",
						"x-hub-signature-256": sign(accepted),
					},
					rawBody: accepted,
				})
				assert.deepStrictEqual(
					Arr.map(acceptedJobs, (job) => job.kind),
					["audit-event"],
				)

				// An organization event makes no sync job, only the audit one.
				const memberAdded = JSON.stringify({
					action: "member_added",
					membership: { user: { login: "newhire", id: 22 } },
					organization: { login: "acme" },
					installation: { id: 99 },
					sender: { login: "octocat", id: 1, type: "User" },
				})
				const orgJobs = yield* provider.webhookToJobs({
					headers: {
						"x-github-event": "organization",
						"x-github-delivery": "d-2",
						"x-hub-signature-256": sign(memberAdded),
					},
					rawBody: memberAdded,
				})
				assert.deepStrictEqual(
					Arr.map(orgJobs, (job) => job.kind),
					["audit-event"],
				)
				// Every job still fits through the queue's codec.
				Arr.forEach([...jobs, ...orgJobs], (job) => {
					Schema.encodeSync(VcsSyncJob)(job)
				})
			}).pipe(Effect.provide(providerLayer()))

			// maps a branch 'delete' event to a branch-event deleted job
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const body = JSON.stringify({
					ref: "feature/x",
					ref_type: "branch",
					repository: { id: 7 },
					installation: { id: 42 },
				})
				const jobs = yield* provider.webhookToJobs({
					headers: { "x-github-event": "delete", "x-hub-signature-256": sign(body) },
					rawBody: body,
				})
				assert.strictEqual(jobs.length, 1)
				const job = nth(jobs, 0)
				assert.strictEqual(job.kind, "branch-event")
				if (job.kind !== "branch-event") return
				assert.strictEqual(job.action, "deleted")
			}).pipe(Effect.provide(providerLayer()))

			// ignores a tag create/delete (ref_type=tag)
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const body = JSON.stringify({
					ref: "v1.0.0",
					ref_type: "tag",
					repository: { id: 7 },
					installation: { id: 42 },
				})
				const jobs = yield* provider.webhookToJobs({
					headers: { "x-github-event": "create", "x-hub-signature-256": sign(body) },
					rawBody: body,
				})
				assert.strictEqual(jobs.length, 0)
			}).pipe(Effect.provide(providerLayer()))
		}),
	)

	// installation events: every recognized action maps to its sync reason; an
	// unrecognized action is ignored (no job). The "created" case is covered above.
	it.effect("maps installation lifecycle actions to their sync reasons (ignoring unknown ones)", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const cases = [
					{ action: "unsuspend", reason: "unsuspend" },
					{ action: "suspend", reason: "suspend" },
					{ action: "deleted", reason: "deleted" },
				] as const
				for (const { action, reason } of cases) {
					const body = JSON.stringify({ action, installation: { id: 99 } })
					const jobs = yield* provider.webhookToJobs({
						headers: { "x-github-event": "installation", "x-hub-signature-256": sign(body) },
						rawBody: body,
					})
					assert.strictEqual(jobs.length, 1, `${action} → one job`)
					const job = nth(jobs, 0)
					assert.strictEqual(job.kind, "installation-sync")
					if (job.kind !== "installation-sync") return
					assert.strictEqual(job.reason, reason)
					assert.strictEqual(job.externalInstallationId, "99")
				}
				// An action we don't act on (e.g. new_permissions_accepted) is dropped.
				const ignoredBody = JSON.stringify({
					action: "new_permissions_accepted",
					installation: { id: 99 },
				})
				const ignored = yield* provider.webhookToJobs({
					headers: { "x-github-event": "installation", "x-hub-signature-256": sign(ignoredBody) },
					rawBody: ignoredBody,
				})
				assert.strictEqual(ignored.length, 0)
			}).pipe(Effect.provide(providerLayer()))

			// maps installation_repositories added/removed to repositories_added/removed jobs
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const cases = [
					{ action: "added", reason: "repositories_added" },
					{ action: "removed", reason: "repositories_removed" },
				] as const
				for (const { action, reason } of cases) {
					const body = JSON.stringify({ action, installation: { id: 99 } })
					const jobs = yield* provider.webhookToJobs({
						headers: {
							"x-github-event": "installation_repositories",
							"x-hub-signature-256": sign(body),
						},
						rawBody: body,
					})
					assert.strictEqual(jobs.length, 1, `${action} → one job`)
					const job = nth(jobs, 0)
					assert.strictEqual(job.kind, "installation-sync")
					if (job.kind !== "installation-sync") return
					assert.strictEqual(job.reason, reason)
					assert.strictEqual(job.externalInstallationId, "99")
				}
			}).pipe(Effect.provide(providerLayer()))

			// re-lists repositories when one is made public or private, and ignores other repository actions
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const reasons = yield* Effect.forEach(["publicized", "privatized", "renamed"], (action) => {
					const body = JSON.stringify({ action, installation: { id: 99 }, repository: { id: 1 } })
					return provider
						.webhookToJobs({
							headers: { "x-github-event": "repository", "x-hub-signature-256": sign(body) },
							rawBody: body,
						})
						.pipe(
							Effect.map((jobs) =>
								Arr.flatMap(jobs, (job) =>
									job.kind === "installation-sync" ? [job.reason] : [],
								),
							),
						)
				})
				assert.deepStrictEqual(reasons, [["repositories_added"], ["repositories_added"], []])
			}).pipe(Effect.provide(providerLayer()))

			// Signature is the security boundary; each rejection reason is a distinct branch.
			// A missing header must be rejected BEFORE any HMAC compute (the existing
			// invalid-signature test only covers the `mismatch` branch).
			// rejects a missing x-hub-signature-256 header with VcsWebhookSignatureError
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const exit = yield* provider
					.webhookToJobs({ headers: { "x-github-event": "push" }, rawBody: pushBody })
					.pipe(Effect.exit)
				assert.ok(Exit.isFailure(exit))
				assert.ok(Schema.is(VcsWebhookSignatureError)(findError(exit)))
			}).pipe(Effect.provide(providerLayer()))

			// A header without the `sha256=` prefix is malformed — a separate branch from a
			// well-formed-but-wrong signature.
			// rejects a malformed (prefix-less) signature header with VcsWebhookSignatureError
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const exit = yield* provider
					.webhookToJobs({
						headers: { "x-github-event": "push", "x-hub-signature-256": "deadbeef" },
						rawBody: pushBody,
					})
					.pipe(Effect.exit)
				assert.ok(Exit.isFailure(exit))
				assert.ok(Schema.is(VcsWebhookSignatureError)(findError(exit)))
			}).pipe(Effect.provide(providerLayer()))
		}),
	)

	// Operator misconfig: no webhook secret set. Every webhook must be rejected (never
	// silently accepted) — a distinct reason from an attacker mismatch.
	it.effect("rejects every webhook with VcsWebhookSignatureError when no secret is configured", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const exit = yield* provider
				.webhookToJobs({
					headers: { "x-github-event": "push", "x-hub-signature-256": sign(pushBody) },
					rawBody: pushBody,
				})
				.pipe(Effect.exit)
			assert.ok(Exit.isFailure(exit))
			assert.ok(Schema.is(VcsWebhookSignatureError)(findError(exit)))
		}).pipe(Effect.provide(providerLayerNoSecret())),
	)

	// An unrecognized event (e.g. GitHub's `ping`, sent on every webhook reconfigure)
	// is accepted as a no-op — it must NOT throw / 500 the receiver.
	const workflowRunBody = (overrides: Record<string, unknown> = {}) =>
		JSON.stringify({
			action: "completed",
			workflow_run: {
				id: 9001,
				name: "CI",
				path: ".github/workflows/ci.yml",
				run_number: 314,
				run_attempt: 2,
				event: "pull_request",
				conclusion: "failure",
				head_branch: "feat/x",
				head_sha: SHA,
				html_url: "https://github.com/octo/repo/actions/runs/9001",
				created_at: "2026-01-01T00:00:00Z",
				run_started_at: "2026-01-01T00:00:05Z",
				updated_at: "2026-01-01T00:05:00Z",
				actor: { login: "octocat" },
				pull_requests: [{ number: 612 }],
				...overrides,
			},
			repository: { id: 7, full_name: "octo/repo" },
			installation: { id: 42 },
		})

	const workflowJobBody = (action = "completed", overrides: Record<string, unknown> = {}) =>
		JSON.stringify({
			action,
			workflow_job: {
				id: 555,
				run_id: 9001,
				run_attempt: 2,
				name: "test (1/4)",
				workflow_name: "CI",
				conclusion: "success",
				head_branch: "feat/x",
				head_sha: SHA,
				html_url: "https://github.com/octo/repo/actions/runs/9001/job/555",
				created_at: "2026-01-01T00:00:10Z",
				started_at: "2026-01-01T00:00:40Z",
				completed_at: "2026-01-01T00:03:00Z",
				runner_name: "GitHub Actions 12",
				labels: ["ubuntu-latest"],
				steps: [
					{
						number: 1,
						name: "Set up job",
						conclusion: "success",
						started_at: "2026-01-01T00:00:40Z",
						completed_at: "2026-01-01T00:00:42Z",
					},
					{
						number: 2,
						name: "Deploy",
						conclusion: "skipped",
						started_at: null,
						completed_at: null,
					},
				],
				...overrides,
			},
			repository: { id: 7, full_name: "octo/repo" },
			installation: { id: 42 },
		})

	const mapWorkflow = (event: "workflow_run" | "workflow_job", body: string) =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			return yield* provider.webhookToJobs({
				headers: { "x-github-event": event, "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
		})

	it.effect("maps a completed workflow job with only the steps that ran", () =>
		Effect.gen(function* () {
			const jobs = yield* mapWorkflow("workflow_job", workflowJobBody())
			assert.strictEqual(jobs.length, 1)
			const job = nth(jobs, 0)
			assert.strictEqual(job.kind, "workflow-job")
			if (job.kind !== "workflow-job") return
			assert.strictEqual(job.runId, "9001")
			assert.strictEqual(job.jobId, "555")
			assert.strictEqual(job.queuedAtMs, Date.parse("2026-01-01T00:00:10Z"))
			assert.strictEqual(job.startedAtMs, Date.parse("2026-01-01T00:00:40Z"))
			assert.deepStrictEqual(
				Arr.map(job.steps, (step) => step.name),
				["Set up job"],
			)
		}).pipe(Effect.provide(providerLayer())),
	)

	// Approving a fork's held run re-attempts it with the approver as `triggering_actor`; GitHub
	// sends `in_progress`, then `completed`, and no pull request number for a fork.
	const approvedForkRun = (action: string, overrides: Record<string, unknown> = {}) =>
		JSON.stringify({
			...JSON.parse(
				workflowRunBody({
					conclusion: action === "completed" ? "success" : null,
					triggering_actor: { login: "maintainer", type: "User" },
					head_repository: { full_name: "octocat/repo" },
					pull_requests: [],
					...overrides,
				}),
			),
			action,
		})

	it.effect("maps a fork run a maintainer approved to a CI approval", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const started = yield* mapWorkflow("workflow_run", approvedForkRun("in_progress"))
				assert.strictEqual(started.length, 1)
				const job = nth(started, 0)
				if (job.kind !== "pull-request-ci-approved") return assert.fail(`unexpected ${job.kind}`)
				assert.strictEqual(job.approverLogin, "maintainer")
				assert.strictEqual(job.authorLogin, "octocat")
				assert.strictEqual(job.headRepoFullName, "octocat/repo")
				assert.strictEqual(job.headBranch, "feat/x")
				assert.strictEqual(job.headSha, SHA)
				assert.deepStrictEqual(job.pullRequestNumbers, [])

				const finished = yield* mapWorkflow("workflow_run", approvedForkRun("completed"))
				assert.deepStrictEqual(
					Arr.map(finished, (each) => each.kind),
					["workflow-run", "pull-request-ci-approved"],
				)
			}).pipe(Effect.provide(providerLayer()))

			// finds no approval in a run the author started, a held run, or a bot's re-run
			yield* Effect.gen(function* () {
				const kinds = (body: string) =>
					mapWorkflow("workflow_run", body).pipe(
						Effect.map((jobs) => Arr.map(jobs, (job) => job.kind)),
					)
				assert.deepStrictEqual(
					yield* kinds(
						approvedForkRun("in_progress", {
							triggering_actor: { login: "OctoCat", type: "User" },
						}),
					),
					[],
				)
				assert.deepStrictEqual(
					yield* kinds(approvedForkRun("completed", { conclusion: "action_required" })),
					["workflow-run"],
				)
				assert.deepStrictEqual(
					yield* kinds(
						approvedForkRun("in_progress", {
							triggering_actor: { login: "renovate[bot]", type: "Bot" },
						}),
					),
					[],
				)
				assert.deepStrictEqual(yield* kinds(approvedForkRun("in_progress", { event: "push" })), [])
			}).pipe(Effect.provide(providerLayer()))
		}),
	)
})

// fetchBranches only reads externalInstallationId off the installation.
const BRANCH_INSTALLATION = Schema.decodeSync(VcsInstallation)({
	id: "00000000-0000-4000-8000-000000000042",
	orgId: "org_test",
	provider: "github",
	externalInstallationId: "42",
	accountLogin: "octo",
	accountType: "organization",
	externalAccountId: "1",
	accountAvatarUrl: null,
	repositorySelection: "all",
	status: "active",
	suspendedAt: null,
	ciTracesEnabled: true,
	auditLogEnabled: true,
	auditCategories: {},
	repositoryDiscovery: null,
	installedByUserId: "user_1",
	createdAt: 0,
	updatedAt: 0,
})

it.effect("GithubProvider.fetchBranches", () =>
	Effect.gen(function* () {
		// lists branch names + heads and reports not-truncated
		yield* Effect.gen(function* () {
			const provider = yield* GithubProvider
			const installation = BRANCH_INSTALLATION
			const result = yield* provider.fetchBranches(installation, {
				externalRepoId: "7",
				owner: "octo",
				name: "repo",
			})
			assert.strictEqual(result.truncated, false)
			// The provider is oblivious to which branch is the default (the repo layer
			// derives that display hint) — it returns names + heads only.
			assert.deepStrictEqual(
				[...result.branches].sort((a, b) => Str.localeCompare(b.name)(a.name)),
				[
					{ name: "feature", headSha: Str.repeat(40)("b") },
					{ name: "main", headSha: Str.repeat(40)("a") },
				],
			)
		}).pipe(
			Effect.provide(
				stubbedProviderLayer([
					tokenResponse,
					() =>
						jsonResponse([
							{ name: "main", commit: { sha: Str.repeat(40)("a") } },
							{ name: "feature", commit: { sha: Str.repeat(40)("b") } },
						]),
				]),
			),
		)

		// The same block body also arrives as a 403. A plain 403 (permissions) stays
		// retryable — the body, not the status, is what makes it terminal.
		// classifies a 403 carrying a block body as terminal, a plain 403 as transient
		yield* Effect.gen(function* () {
			const provider = yield* GithubProvider
			const installation = BRANCH_INSTALLATION
			const ref = { externalRepoId: "7", owner: "octo", name: "repo" }
			const blocked = yield* Effect.flip(provider.fetchBranches(installation, ref))
			assert.strictEqual(blocked._tag, "@maple/http/errors/VcsRepositoryBlockedError")
			const transient = yield* Effect.flip(provider.fetchBranches(installation, ref))
			assert.strictEqual(transient._tag, "@maple/http/errors/VcsProviderError")
		}).pipe(
			Effect.provide(
				stubbedProviderLayer([
					tokenResponse,
					() =>
						jsonResponse(
							{ message: "Repository access blocked", block: { reason: "dmca" } },
							{ status: 403, headers: { "x-ratelimit-remaining": "42" } },
						),
					() =>
						jsonResponse(
							{ message: "Resource not accessible by integration" },
							{ status: 403, headers: { "x-ratelimit-remaining": "42" } },
						),
				]),
			),
		)
	}),
)

describe("VcsRepository", () => {
	it.effect("branches: upsert list, tracked-branch change wipes commits, reconcile, delete", () => {
		const testDb = freshDb()
		const SHA_X = Str.repeat(40)("a")
		const SHA_Y = Str.repeat(40)("b")
		const mk = (sha: string, committedAt: number) => ({
			sha,
			message: "m",
			authorName: null,
			authorEmail: null,
			authorLogin: null,
			authorAvatarUrl: null,
			authoredAt: null,
			committedAt,
			htmlUrl: `https://github.com/o/r/commit/${sha}`,
		})
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_branch")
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
			let r = yield* repoFor(repo, orgId, "7")
			// The tracked branch is seeded to the repo's default on discovery.
			assert.strictEqual(r.trackedBranch, "main")

			yield* repo.upsertBranches(r, [
				{ name: "main", headSha: null },
				{ name: "feature", headSha: null },
				{ name: "stale", headSha: null },
			])
			const branches = yield* repo.listBranchesByRepository(r.id)
			assert.strictEqual(branches.length, 3)
			// isDefault is a display hint derived from the repo's defaultBranch ("main");
			// the branch table no longer carries a per-branch tracked flag.
			assert.ok(Option.getOrThrow(Arr.findFirst(branches, (b) => b.name === "main")).isDefault)
			assert.ok(
				Arr.every(
					Arr.filter(branches, (b) => b.name !== "main"),
					(b) => !b.isDefault,
				),
			)

			yield* repo.upsertCommits(r, [mk(SHA_X, 100), mk(SHA_Y, 200)])
			assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_X))))

			// Changing the tracked branch wipes the repo's stored (old-branch) commits.
			yield* repo.changeTrackedBranch(orgId, r.id, "feature")
			r = yield* repoFor(repo, orgId, "7")
			assert.strictEqual(r.trackedBranch, "feature")
			assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_X))))
			assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_Y))))

			// Reconcile: remote lacks "stale" → deleted; its name is returned.
			const deleted = yield* repo.reconcileBranchDeletions(r.id, new Set(["main", "feature"]), {
				truncated: false,
			})
			assert.deepStrictEqual([...deleted], ["stale"])
			assert.deepStrictEqual(
				Arr.map(yield* repo.listBranchesByRepository(r.id), (b) => b.name).sort(),
				["feature", "main"],
			)
			// A truncated listing is never authoritative → no deletions, empty result.
			const none = yield* repo.reconcileBranchDeletions(r.id, new Set(["main"]), { truncated: true })
			assert.strictEqual(none.length, 0)
			assert.strictEqual((yield* repo.listBranchesByRepository(r.id)).length, 2)

			assert.ok(yield* repo.deleteBranch(r.id, "feature"))
			assert.deepStrictEqual(
				Arr.map(yield* repo.listBranchesByRepository(r.id), (b) => b.name),
				["main"],
			)
			// Deleting an absent branch is a reported no-op.
			assert.ok(!(yield* repo.deleteBranch(r.id, "feature")))
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	it.effect("upserts + reads an installation and commits (validated)", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_test")
					const installation = yield* repo.upsertInstallation({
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
					assert.strictEqual(installation.orgId, orgId)
					assert.strictEqual(installation.accountType, "organization")

					const found = yield* repo.resolveInstallation("github", "42")
					assert.ok(Option.isSome(found))
					assert.strictEqual(found.value.externalInstallationId, "42")
					// status is not passed to upsertInstallation — it comes from the schema default.
					assert.strictEqual(found.value.status, "active")

					// A commit requires its repo row to exist first (it references it by id).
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
					const repoRow = yield* repo.resolveRepository(orgId, "github", "7")
					assert.ok(Option.isSome(repoRow))

					const count = yield* upsertCommitsFor(repo, orgId, "7", [
						{
							sha: SHA,
							message: "hello",
							authorName: "Octo",
							authorEmail: null,
							authorLogin: "octocat",
							authorAvatarUrl: null,
							authoredAt: null,
							committedAt: 123,
							htmlUrl: `https://github.com/octo/repo/commit/${SHA}`,
						},
					])
					assert.strictEqual(count, 1)

					const commit = yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA))
					assert.ok(Option.isSome(commit))
					assert.strictEqual(commit.value.authorLogin, "octocat")
					assert.strictEqual(commit.value.repositoryId, repoRow.value.id)

					// A push payload can list one commit twice; the last copy wins and the batch still lands.
					const pushed = (message: string) => ({
						sha: SHA,
						message,
						authorName: "Octo",
						authorEmail: null,
						authorLogin: "octocat",
						authorAvatarUrl: null,
						authoredAt: null,
						committedAt: 123,
						htmlUrl: `https://github.com/octo/repo/commit/${SHA}`,
						branch: "main",
					})
					const dupCount = yield* upsertCommitsFor(repo, orgId, "7", [
						pushed("first"),
						pushed("second"),
					])
					assert.strictEqual(dupCount, 1)
					const updated = yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA))
					assert.strictEqual(Option.getOrThrow(updated).message, "second")

					// Large commit messages split into byte-bounded INSERT batches rather than one oversized SQL statement.
					const hugeRows = Arr.makeBy(5, (index) => pushed(`${index}:${Str.repeat(100_000)("m")}`))
					const chunks = chunkCommitRows(hugeRows)
					assert.isAbove(chunks.length, 1)
					for (const chunk of chunks) {
						assert.isAtMost(chunk.length, COMMIT_INSERT_MAX_ROWS)
						if (chunk.length > 1) {
							const totalMessageBytes = Arr.reduce(
								chunk,
								0,
								(acc, row) => acc + Buffer.byteLength(row.message),
							)
							assert.isAtMost(totalMessageBytes, COMMIT_INSERT_MAX_BYTES)
						}
					}
					assert.strictEqual(
						Arr.reduce(chunks, 0, (acc, chunk) => acc + chunk.length),
						hugeRows.length,
					)
				}).pipe(Effect.provide(repoLayer(testDb)))
			}
			{
				// raises VcsRepoDecodeError when a row has an invalid enum
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const repo = yield* VcsRepository
					// Resolving the service forces the Database layer (and the bundled schema
					// migration) to build, so the raw INSERT below hits an existing table.
					// Corrupt a row directly (account_type is not a valid VcsAccountType);
					// timestamps are real `timestamptz` values so only the enum decode fails.
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							`WITH source AS (INSERT INTO sources (id, org_id, name, platform, kind, created_at, updated_at) VALUES (gen_random_uuid()::text, $2, 'Source', 'github', 'integration', now(), now()) RETURNING id) INSERT INTO vcs_installations
						(id, org_id, provider, external_installation_id, account_login, account_type,
						 external_account_id, repository_selection, status, installed_by_user_id, created_at, updated_at, source_id)
					 SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now(), now(), source.id FROM source`,
							[
								randomUUID(),
								"org_x",
								"github",
								"55",
								"octo",
								"team",
								"1",
								"all",
								"active",
								"user_1",
							],
						),
					)
					const exit = yield* repo.resolveInstallation("github", "55").pipe(Effect.exit)
					assert.ok(Exit.isFailure(exit))
					assert.ok(Schema.is(VcsRepoDecodeError)(findError(exit)))
				}).pipe(Effect.provide(repoLayer(testDb)))
			}
		}),
	)

	it.effect(
		"a status transition that loses the race to a concurrent writer decides again on the new row",
		() => {
			const testDb = freshDb()
			// Runs `write` once, right after the next statement, so the transition's read goes stale.
			let pendingWrite: string | null = null
			const racingDb = Layer.effect(
				Database,
				Effect.gen(function* () {
					const inner = yield* Database
					return {
						execute: (fn) =>
							inner.execute(fn).pipe(
								Effect.tap(() => {
									const write = pendingWrite
									if (write === null) return Effect.void
									pendingWrite = null
									return Effect.promise(() => executeSql(testDb, write))
								}),
							),
					} satisfies DatabaseApi
				}),
			).pipe(Layer.provide(testDb.layer))
			const layer = VcsRepository.layer.pipe(Layer.provide(racingDb), Layer.provide(testEnv()))
			return Effect.gen(function* () {
				const repo = yield* VcsRepository
				const installation = yield* repo.upsertInstallation({
					orgId: asOrgId("org_race"),
					provider: "github",
					externalInstallationId: "77",
					accountLogin: "octo",
					accountType: "organization",
					externalAccountId: "100",
					accountAvatarUrl: null,
					repositorySelection: "all",
					installedByUserId: asUserId("user_1"),
				})
				yield* repo.transitionInstallationStatus(installation.id, "created", 1_000)
				const markOf = () =>
					Effect.promise(() =>
						queryFirstRow<{ status: string; ms: number }>(
							testDb,
							`SELECT status, (extract(epoch FROM status_changed_at) * 1000)::float8 AS ms FROM vcs_installations WHERE id = $1`,
							[installation.id],
						),
					)

				// An older suspend lands between the read and the write: the retry still applies the delete.
				pendingWrite = `UPDATE vcs_installations SET status = 'suspended', status_changed_at = to_timestamp(2) WHERE id = '${installation.id}'`
				const applied = expectSome(
					yield* repo.transitionInstallationStatus(installation.id, "deleted", 3_000),
				)
				assert.deepStrictEqual([applied.applied, applied.status], [true, "disconnected"])
				assert.deepStrictEqual(yield* markOf(), { status: "disconnected", ms: 3_000 })

				// A newer reactivation lands in between: the retry sees it and drops the older delete.
				pendingWrite = `UPDATE vcs_installations SET status = 'active', status_changed_at = to_timestamp(6) WHERE id = '${installation.id}'`
				const ignored = expectSome(
					yield* repo.transitionInstallationStatus(installation.id, "deleted", 4_000),
				)
				assert.deepStrictEqual([ignored.applied, ignored.status], [false, "active"])
				assert.deepStrictEqual(yield* markOf(), { status: "active", ms: 6_000 })
			}).pipe(Effect.provide(layer))
		},
	)

	it.effect(
		"purgeInstallation deletes the installation with its repos + commits, leaving other installations intact",
		() => {
			const testDb = freshDb()
			return Effect.gen(function* () {
				const repo = yield* VcsRepository
				const orgId = asOrgId("org_purge")
				const repoFixture = (externalRepoId: string, fullName: string) => ({
					externalRepoId,
					owner: nth(Str.split("/")(fullName), 0),
					name: nth(Str.split("/")(fullName), 1),
					fullName,
					defaultBranch: "main",
					htmlUrl: `https://github.com/${fullName}`,
					isPrivate: true,
					isArchived: false,
				})
				const commitFixture = (sha: string) => ({
					sha,
					message: "m",
					authorName: null,
					authorEmail: null,
					authorLogin: null,
					authorAvatarUrl: null,
					authoredAt: null,
					committedAt: 1,
					htmlUrl: `https://github.com/octo/repo/commit/${sha}`,
					branch: "main",
				})
				const seed = (
					externalInstallationId: string,
					accountLogin: string,
					externalAccountId: string,
				) =>
					repo.upsertInstallation({
						orgId,
						provider: "github",
						externalInstallationId,
						accountLogin,
						accountType: "organization",
						externalAccountId,
						accountAvatarUrl: null,
						repositorySelection: "all",
						installedByUserId: asUserId("user_1"),
					})

				// Two installations in the same org, each with a repo + a commit.
				yield* seed("42", "octo", "100")
				yield* seed("99", "other", "200")
				yield* upsertReposFor(repo, "42", [repoFixture("7", "octo/repo")])
				yield* upsertReposFor(repo, "99", [repoFixture("8", "other/repo")])
				const SHA_42 = Str.repeat(40)("a")
				const SHA_99 = Str.repeat(40)("b")
				yield* upsertCommitsFor(repo, orgId, "7", [commitFixture(SHA_42)])
				yield* upsertCommitsFor(repo, orgId, "8", [commitFixture(SHA_99)])

				// Each installation sends CI traces as its own source, purged with it.
				const sources = () =>
					Effect.promise(() =>
						testDb.pglite.query<{ name: string }>("SELECT name FROM sources ORDER BY name"),
					).pipe(Effect.map((result) => Arr.map(result.rows, (row) => row.name)))
				assert.deepStrictEqual(yield* sources(), ["GitHub octo", "GitHub other"])

				yield* purgeInstallationFor(repo, orgId, "42")

				assert.deepStrictEqual(yield* sources(), ["GitHub other"])
				assert.ok(Option.isNone(yield* repo.resolveInstallation("github", "42")))
				assert.strictEqual((yield* reposOfInstallation(repo, "42", "all")).length, 0)
				assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_42))))

				// Installation 99 is untouched (delete was scoped to 42's repo ids).
				assert.ok(Option.isSome(yield* repo.resolveInstallation("github", "99")))
				assert.strictEqual((yield* reposOfInstallation(repo, "99", "all")).length, 1)
				assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_99))))

				// Idempotent: purging again is a no-op, not an error.
				yield* purgeInstallationFor(repo, orgId, "42")
			}).pipe(Effect.provide(repoLayer(testDb)))
		},
	)

	// Regression: every scheduled sync rewrote each repository's last 90 days of commits, and the WAL
	// from that filled the database volume. `ctid` moves on an update and `xmax` is set by a row lock.
	it.effect("re-syncing stored commits writes only the new and changed ones", () => {
		const testDb = freshDb()
		const commit = (char: string, message: string) => ({
			sha: Str.repeat(40)(char),
			message,
			authorName: "Octo",
			authorEmail: null,
			authorLogin: "octocat",
			authorAvatarUrl: null,
			authoredAt: 1_700_000_000_000,
			committedAt: 1_700_000_001_000,
			htmlUrl: `https://github.com/octo/repo/commit/${char}`,
		})
		const rowVersion = (char: string) =>
			Effect.promise(() =>
				queryFirstRow<{ version: string; message: string }>(
					testDb,
					"SELECT concat_ws(' ', id, ctid, xmin, xmax) AS version, message FROM vcs_commits WHERE sha = $1",
					[Str.repeat(40)(char)],
				),
			)
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_resync")
			yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
			yield* upsertReposFor(repo, "42", [repoFixture()])
			yield* upsertCommitsFor(repo, orgId, "7", [commit("a", "same"), commit("b", "before")])
			const unchanged = yield* rowVersion("a")
			const before = yield* rowVersion("b")
			assert.isDefined(unchanged)

			const count = yield* upsertCommitsFor(repo, orgId, "7", [
				commit("a", "same"),
				commit("b", "after"),
				commit("c", "new"),
			])

			assert.strictEqual(count, 3)
			assert.deepStrictEqual(yield* rowVersion("a"), unchanged)
			const after = yield* rowVersion("b")
			assert.strictEqual(after?.message, "after")
			assert.notStrictEqual(after?.version, before?.version)
			assert.strictEqual((yield* rowVersion("c"))?.message, "new")
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	// Regression: a queue worker resolved its installation/repo, waited on GitHub,
	// and raced a purge — its late writes used to recreate rows under a deleted
	// parent, and a purged private commit stayed queryable by (org, sha). With no
	// FK (house style), the repo layer must make the stale write a silent no-op
	// and shield the (org, sha) reads from any orphan.
	it.effect("stale snapshots cannot resurrect purged data, and orphans are unreadable", () => {
		const testDb = freshDb()
		const SHA = Str.repeat(40)("c")
		const commitFixture = {
			sha: SHA,
			message: "m",
			authorName: null,
			authorEmail: null,
			authorLogin: null,
			authorAvatarUrl: null,
			authoredAt: null,
			committedAt: 1,
			htmlUrl: `https://github.com/octo/repo/commit/${SHA}`,
			branch: "main",
		}
		const countRows = (table: string) =>
			Effect.promise(() =>
				queryFirstRow<{ n: number }>(testDb, `SELECT count(*)::int AS n FROM ${table}`),
			).pipe(Effect.map((row) => row?.n ?? 0))
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_fk")
			const installation = yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
			yield* repo.upsertRepositories(installation, [repoFixture()])
			const r = yield* repoFor(repo, orgId, "7")
			assert.strictEqual(yield* repo.upsertCommits(r, [commitFixture], { trackedBranch: "main" }), 1)
			// A write for a branch the repo no longer tracks stores nothing, whatever snapshot it holds.
			assert.strictEqual(yield* repo.upsertCommits(r, [commitFixture], { trackedBranch: "old" }), 0)

			// Purge the repo, then replay the writes of a worker still holding `r`:
			// every one must be a no-op, not a resurrection.
			assert.ok(yield* repo.purgeRepository(orgId, r.id))
			assert.strictEqual(yield* repo.upsertCommits(r, [commitFixture]), 0)
			yield* repo.upsertBranches(r, [{ name: "main", headSha: null }])
			assert.ok(Option.isNone(yield* repo.getOrCreateBranch(r, "feature/late")))
			yield* repo.recordPullRequestOpened(orgId, r.id, 1_700_000_000_000)
			assert.strictEqual(yield* countRows("vcs_commits"), 0)
			assert.strictEqual(yield* countRows("vcs_repository_branches"), 0)
			assert.strictEqual(yield* countRows("vcs_repository_pr_activity"), 0)
			assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA))))

			// Purge the installation, then replay a repo upsert from a stale snapshot.
			yield* repo.purgeInstallation(orgId, installation.id)
			yield* repo.upsertRepositories(installation, [repoFixture()])
			assert.strictEqual(yield* countRows("vcs_repositories"), 0)
			assert.ok(Option.isNone(yield* repo.resolveRepository(orgId, "github", "7")))

			// Read shield: even a manufactured orphan (no parent repo row) must not
			// surface through the (org, sha) lookups. The shield is application-level:
			// there is deliberately no FK, so the row inserts and only the join hides it.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO vcs_commits
						(id, org_id, provider, repository_id, sha, message, html_url, committed_at, created_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7, now(), now())`,
					[randomUUID(), orgId, "github", randomUUID(), SHA, "m", "https://example.com"],
				),
			)
			assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA))))
			assert.strictEqual((yield* repo.findCommitsByShas(orgId, [decodeGitCommitSha(SHA)])).length, 0)
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	const installationSeed = (externalInstallationId: string, externalAccountId: string) => ({
		provider: "github" as const,
		externalInstallationId,
		accountLogin: "octo",
		accountType: "organization" as const,
		externalAccountId,
		accountAvatarUrl: null,
		repositorySelection: "all" as const,
		installedByUserId: asUserId("user_1"),
	})

	const repoFixture = (over: Partial<Parameters<VcsRepo["upsertRepositories"]>[1][number]> = {}) => ({
		externalRepoId: "7",
		owner: "octo",
		name: "repo",
		fullName: "octo/repo",
		defaultBranch: "main",
		htmlUrl: "https://github.com/octo/repo",
		isPrivate: true,
		isArchived: false,
		...over,
	})

	// upsertRepositories' ON CONFLICT clause is the whole point of the upsert: a
	// re-listed repo must refresh its mutable metadata AND reactivate a prior
	// soft-removal, while leaving the user-owned trackedBranch untouched and never
	// duplicating the row.
	it.effect("re-upserting a repo refreshes metadata + reactivates it but preserves trackedBranch", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_conflict")
					yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
					yield* upsertReposFor(repo, "42", [repoFixture()])
					const r = yield* repoFor(repo, orgId, "7")
					// The user picks a non-default tracked branch, then the provider revokes access.
					yield* repo.changeTrackedBranch(orgId, r.id, "feature")
					yield* repo.markRepositoryRemoved(r.id)
					// Access is re-granted and the repo has been renamed + made public upstream.
					yield* upsertReposFor(repo, "42", [
						repoFixture({
							name: "repo-renamed",
							fullName: "octo/repo-renamed",
							isPrivate: false,
						}),
					])

					const all = yield* reposOfInstallation(repo, "42", "all")
					assert.strictEqual(all.length, 1) // updated in place, never duplicated
					const updated = yield* repoFor(repo, orgId, "7")
					assert.strictEqual(updated.status, "active") // soft-removal cleared
					assert.strictEqual(updated.name, "repo-renamed") // metadata refreshed
					assert.strictEqual(updated.isPrivate, false)
					assert.strictEqual(updated.trackedBranch, "feature") // the user's choice survives
				}).pipe(Effect.provide(repoLayer(testDb)))
			}

			// findCommitBySha is org-scoped: the same SHA legitimately exists in two orgs
			// (the unique key is (repositoryId, sha), not org-global). Each org must resolve
			// only its own row — a missing org filter would leak another tenant's commit.
			{
				// findCommitBySha is org-scoped — the same SHA in two orgs never crosses over
				const testDb = freshDb()
				const SHARED = Str.repeat(40)("a")
				const commitFixture = {
					sha: SHARED,
					message: "m",
					authorName: null,
					authorEmail: null,
					authorLogin: null,
					authorAvatarUrl: null,
					authoredAt: null,
					committedAt: 1,
					htmlUrl: `https://github.com/o/r/commit/${SHARED}`,
					branch: "main",
				}
				yield* Effect.gen(function* () {
					const repo = yield* VcsRepository
					const orgA = asOrgId("org_a")
					const orgB = asOrgId("org_b")
					yield* repo.upsertInstallation({ orgId: orgA, ...installationSeed("42", "100") })
					yield* repo.upsertInstallation({ orgId: orgB, ...installationSeed("43", "200") })
					yield* upsertReposFor(repo, "42", [repoFixture({ externalRepoId: "7" })])
					yield* upsertReposFor(repo, "43", [repoFixture({ externalRepoId: "8" })])
					yield* upsertCommitsFor(repo, orgA, "7", [commitFixture])
					yield* upsertCommitsFor(repo, orgB, "8", [commitFixture])

					const repoA = yield* repoFor(repo, orgA, "7")
					const repoB = yield* repoFor(repo, orgB, "8")
					const foundA = yield* repo.findCommitBySha(orgA, decodeGitCommitSha(SHARED))
					const foundB = yield* repo.findCommitBySha(orgB, decodeGitCommitSha(SHARED))
					assert.strictEqual(expectSome(foundA).repositoryId, repoA.id)
					assert.strictEqual(expectSome(foundB).repositoryId, repoB.id)
					// And never the other org's row.
					assert.notStrictEqual(expectSome(foundA).repositoryId, repoB.id)
				}).pipe(Effect.provide(repoLayer(testDb)))
			}

			// changeTrackedBranch org-scopes BOTH the update and the commit-wipe. Calling it
			// with a foreign orgId for a real repo id must be a complete no-op — neither
			// retargeting the branch nor deleting that repo's commits (the over-delete guard
			// the inline comment warns about).
			{
				// changeTrackedBranch with a foreign orgId neither retargets nor wipes commits
				const testDb = freshDb()
				const SHA_X = Str.repeat(40)("a")
				yield* Effect.gen(function* () {
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_owner")
					yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
					yield* upsertReposFor(repo, "42", [repoFixture()])
					yield* upsertCommitsFor(repo, orgId, "7", [
						{
							sha: SHA_X,
							message: "m",
							authorName: null,
							authorEmail: null,
							authorLogin: null,
							authorAvatarUrl: null,
							authoredAt: null,
							committedAt: 1,
							htmlUrl: `https://github.com/o/r/commit/${SHA_X}`,
						},
					])
					const r = yield* repoFor(repo, orgId, "7")
					// Wrong org, real repo id.
					yield* repo.changeTrackedBranch(asOrgId("org_intruder"), r.id, "feature")

					const after = yield* repoFor(repo, orgId, "7")
					assert.strictEqual(after.trackedBranch, "main") // untouched
					assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_X)))) // not wiped
				}).pipe(Effect.provide(repoLayer(testDb)))
			}
		}),
	)

	it.effect("listActiveRepositoriesByOrg reads every installation's active repos, only the org's own", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_scope")
					yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
					yield* repo.upsertInstallation({ orgId, ...installationSeed("43", "101") })
					yield* repo.upsertInstallation({
						orgId: asOrgId("org_other"),
						...installationSeed("99", "102"),
					})
					yield* upsertReposFor(repo, "42", [
						repoFixture({ externalRepoId: "7", fullName: "octo/a", name: "a" }),
						repoFixture({ externalRepoId: "8", fullName: "octo/b", name: "b" }),
					])
					yield* upsertReposFor(repo, "43", [
						repoFixture({ externalRepoId: "9", fullName: "octo/c", name: "c" }),
					])
					yield* upsertReposFor(repo, "99", [
						repoFixture({ externalRepoId: "10", fullName: "other/d", name: "d" }),
					])
					yield* markRemovedFor(repo, orgId, "8")

					const active = yield* repo.listActiveRepositoriesByOrg(orgId)
					assert.deepStrictEqual(Arr.map(active, (r) => r.externalRepoId).sort(), ["7", "9"])
				}).pipe(Effect.provide(repoLayer(testDb)))
			}
			{
				// an overlapping sync cannot regress a settled repo or write a removed one
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_sync_race")
					yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
					yield* upsertReposFor(repo, "42", [
						repoFixture({ externalRepoId: "7", fullName: "octo/a", name: "a" }),
						repoFixture({ externalRepoId: "8", fullName: "octo/b", name: "b" }),
					])
					const a = yield* repoFor(repo, orgId, "7")
					const b = yield* repoFor(repo, orgId, "8")

					// Walks A and B both start; B finishes first.
					yield* repo.updateRepoSyncStatus(a.id, {
						status: "backfilling",
						from: ANY_REPO_SYNC_STATUS,
					})
					yield* repo.updateRepoSyncStatus(a.id, {
						status: "ready",
						from: ["backfilling"],
						syncedAt: 5,
					})
					// A's continuation checkpoint and its exhausted-retries error both find the repo settled.
					const checkpoint = yield* repo.updateRepoSyncStatus(a.id, {
						status: "backfilling",
						from: ["backfilling"],
					})
					yield* repo.markRepoSyncError(a.id, "backfill failed", ["pending", "backfilling"])
					assert.isFalse(checkpoint)
					const settled = yield* repoFor(repo, orgId, "7")
					assert.strictEqual(settled.syncStatus, "ready")
					assert.strictEqual(settled.lastSyncError, null)

					yield* repo.markRepositoryRemoved(b.id)
					const written = yield* repo.updateRepoSyncStatus(b.id, {
						status: "backfilling",
						from: ANY_REPO_SYNC_STATUS,
					})
					assert.isFalse(written)
					const removed = Option.getOrThrow(yield* repo.getRepositoryById(orgId, b.id))
					assert.strictEqual(removed.syncStatus, "pending")
				}).pipe(Effect.provide(repoLayer(testDb)))
			}
		}),
	)
})

describe("VcsSyncService orchestrator", () => {
	const SHA_A = Str.repeat(40)("a")
	const SHA_B = Str.repeat(40)("b")

	const commit = (sha: string, committedAt: number) => ({
		sha,
		message: `commit ${Str.slice(0, 7)(sha)}`,
		authorName: null,
		authorEmail: null,
		authorLogin: null,
		authorAvatarUrl: null,
		authoredAt: null,
		committedAt,
		htmlUrl: `https://github.com/o/r/commit/${sha}`,
		branch: "main",
	})

	interface StubOpts {
		readonly sent: Array<VcsSyncJob>
		/** What the stubbed provider answers when asked why a CI job failed. */
		readonly workflowAnnotations?: ReadonlyArray<WorkflowJobAnnotation>
		readonly workflowAnnotationsError?: VcsProviderError
		/** Completed when the provider is asked, which then never answers (GitHub stuck in backoff). */
		readonly workflowAnnotationsHang?: Deferred.Deferred<void>
		/** The annotations each forwarded CI job came with, in order. */
		readonly forwardedAnnotations?: Array<ReadonlyArray<WorkflowJobAnnotation>>
		readonly sentDelays?: Array<number | undefined>
		/**
		 * Pull-request events the sync service forwarded, in order. The sink is a
		 * port precisely so this can be a plain array rather than the whole
		 * error-issue stack.
		 */
		readonly forwardedPullRequests?: Array<{ orgId: string; job: PullRequestEventJob }>
		/** CI runs and jobs the sync service forwarded; absent means no workflow sink is bound. */
		readonly forwardedWorkflows?: Array<{ orgId: string; kind: string; runId: string }>
		/** Audit events the sync service forwarded; absent means no audit sink is bound. */
		readonly forwardedAudit?: Array<{ orgId: string; action: string }>
		/** The audit sink fails every write. */
		readonly auditWriteFails?: boolean
		/** The open pull requests the stubbed provider lists for any branch. */
		readonly pullRequests?: ReadonlyArray<PullRequestSummary>
		readonly pullRequestsError?: VcsRateLimitedError
		/** The `head` of every pull request listing the stubbed provider was asked for. */
		readonly pullRequestHeads?: Array<string | undefined>
		/** What the stubbed provider answers for a repository's refused pushes; none by default. */
		readonly refusedPushes?: (repoName: string) => ReturnType<VcsProviderClient["fetchRefusedPushes"]>
		/** Each refused-push read the stubbed provider served: the repository and its cursor. */
		readonly refusedPushReads?: Array<{ repo: string; sinceMs: number }>
		/** False when the stubbed installation has not granted access to rule insights. */
		readonly ruleSuitesReadable?: boolean
		/** The audit sink fails the write of this event id only. */
		readonly auditWriteFailsOn?: string
		/** CI job logs the sync service forwarded, read to the end. */
		readonly forwardedLogs?: Array<{ orgId: string; jobId: string; lines: ReadonlyArray<string> }>
		/** The lines the stubbed provider serves as any job's log. */
		readonly workflowLog?: ReadonlyArray<string>
		/** Completed when the stubbed provider is asked for a log it then never finishes sending. */
		readonly workflowLogHang?: Deferred.Deferred<void>
		/** False when the stubbed installation has not granted access to CI logs. */
		readonly workflowLogsReadable?: boolean
		/** Completed when the first permission check starts, which then never answers. */
		readonly workflowLogsCheckHang?: Deferred.Deferred<void>
		/** Job ids whose log the stubbed provider was asked to stream. */
		readonly workflowLogRequests?: Array<string>
		readonly repos?: ReadonlyArray<{
			externalRepoId: string
			owner: string
			name: string
			fullName: string
			defaultBranch: string
			htmlUrl: string
			isPrivate: boolean
			isArchived: boolean
		}>
		readonly commits?: ReadonlyArray<ReturnType<typeof commit>>
		/**
		 * Runs inside the stubbed provider's fetchCommits, before it answers —
		 * the hook point for simulating a concurrent write (e.g. a tracked-branch
		 * retarget) landing while the sync is mid-flight at the provider.
		 */
		readonly onFetchCommits?: () => Promise<void>
		/** The same hook for a branch listing. */
		readonly onFetchBranches?: () => Promise<void>
		/** The same hook for a batch enqueue. */
		readonly onSendBatch?: () => Promise<void>
		readonly commitFetchNext?: {
			untilMs: number
			retryAfterSeconds: number
			reason: "rate-limited" | "page-budget"
		}
		readonly fetchCommitsError?: VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError
		readonly fetchReposError?: VcsRateLimitedError | VcsProviderError | VcsInstallationGoneError
		readonly fetchRepositories?: VcsProviderClient["fetchRepositories"]
		readonly branches?: ReadonlyArray<{ name: string; headSha: string | null }>
		readonly branchesTruncated?: boolean
		/** Scan requests the dependency scanner hook received; absent leaves the hook out. */
		readonly scanRequests?: Array<{ repository: string; trigger: string; commitSha: string | undefined }>
		/** Repo-scan requests the secret/misconfiguration scanner hook received; absent leaves it out. */
		readonly repoScanRequests?: Array<{ repository: string; trigger: string }>
		readonly fetchBranchesError?:
			| VcsProviderError
			| VcsInstallationGoneError
			| VcsRepoUnavailableError
			| VcsRepositoryBlockedError
			| VcsRateLimitedError
	}

	// Real VcsRepository (in-memory PGlite) + stubbed provider/queue ports, so
	// dispatch, cursor direction, and the drop guards are exercised against real
	// persistence.
	const orchestratorLayer = (testDb: TestDb, opts: StubOpts) => {
		const fakeProvider: VcsProviderClient = {
			...unusedVcsProvider,
			webhookToJobs: () => Effect.succeed([]),
			fetchRepositories:
				opts.fetchRepositories ??
				(() =>
					opts.fetchReposError
						? Effect.fail(opts.fetchReposError)
						: Effect.succeed(opts.repos ?? [])),
			fetchCommits: () =>
				Effect.promise(async () => opts.onFetchCommits?.()).pipe(
					Effect.andThen(
						opts.fetchCommitsError
							? Effect.fail(opts.fetchCommitsError)
							: Effect.succeed({
									commits: opts.commits ?? [],
									...(opts.commitFetchNext ? { next: opts.commitFetchNext } : undefined),
								}),
					),
				),
			fetchBranches: () =>
				Effect.promise(async () => opts.onFetchBranches?.()).pipe(
					Effect.andThen(
						opts.fetchBranchesError
							? Effect.fail(opts.fetchBranchesError)
							: Effect.succeed({
									branches: opts.branches ?? [],
									truncated: opts.branchesTruncated ?? false,
								}),
					),
				),
			fetchWorkflowJobAnnotations: () =>
				opts.workflowAnnotationsHang
					? Deferred.succeed(opts.workflowAnnotationsHang, undefined).pipe(
							Effect.andThen(Effect.never),
						)
					: opts.workflowAnnotationsError
						? Effect.fail(opts.workflowAnnotationsError)
						: Effect.succeed(opts.workflowAnnotations ?? []),
			canReadRuleSuites: () => Effect.succeed(opts.ruleSuitesReadable ?? true),
			fetchRefusedPushes: (_installation, repo, request) =>
				Effect.sync(() =>
					opts.refusedPushReads?.push({ repo: repo.name, sinceMs: request.sinceMs }),
				).pipe(
					Effect.andThen(
						opts.refusedPushes?.(repo.name) ??
							Effect.succeed({ events: [], newestMs: undefined, truncated: false }),
					),
				),
			fetchPullRequests: (_installation, _repo, request) =>
				Effect.sync(() => opts.pullRequestHeads?.push(request.head)).pipe(
					Effect.andThen(
						opts.pullRequestsError === undefined
							? Effect.succeed(opts.pullRequests ?? [])
							: Effect.fail(opts.pullRequestsError),
					),
				),
			canReadWorkflowLogs: () =>
				opts.workflowLogsCheckHang === undefined
					? Effect.succeed(opts.workflowLogsReadable ?? true)
					: Deferred.succeed(opts.workflowLogsCheckHang, undefined).pipe(
							// Only the first check stalls, as a throttled token mint would.
							Effect.flatMap((first) => (first ? Effect.never : Effect.succeed(true))),
						),
			streamWorkflowJobLog: (_installation, _repo, jobId) => {
				opts.workflowLogRequests?.push(jobId)
				return opts.workflowLogHang
					? Stream.fromEffect(
							Deferred.succeed(opts.workflowLogHang, undefined).pipe(
								Effect.andThen(Effect.never),
							),
						)
					: Stream.fromIterable(opts.workflowLog ?? [])
			},
		}
		const registry = Layer.succeed(VcsProviderRegistry, {
			ids: ["github"],
			resolve: () => Effect.succeed(fakeProvider),
		} satisfies VcsProviderRegistryApi)
		const recording = recordingQueue(
			opts.sent,
			opts.sentDelays === undefined ? {} : { sentDelays: opts.sentDelays },
		)
		const queue = Layer.succeed(VcsSyncQueue, {
			...recording,
			sendBatch: (jobs) =>
				Effect.promise(async () => opts.onSendBatch?.()).pipe(
					Effect.andThen(recording.sendBatch(jobs)),
				),
		})
		const repoLive = testRepoLayer(testDb)
		const forwarded = opts.forwardedPullRequests
		const sink = Layer.succeed(PullRequestEventSink, {
			onPullRequestEvent: (orgId, job) =>
				Effect.sync(() => {
					forwarded?.push({ orgId, job })
				}),
		})
		const workflows = opts.forwardedWorkflows
		const workflowSink =
			workflows === undefined
				? Layer.empty
				: Layer.succeed(WorkflowEventSink, {
						onWorkflowRun: (orgId, job) =>
							Effect.sync(() => {
								workflows.push({ orgId, kind: job.kind, runId: job.runId })
							}),
						onWorkflowJob: (orgId, job, annotations) =>
							Effect.sync(() => {
								workflows.push({ orgId, kind: job.kind, runId: job.runId })
								opts.forwardedAnnotations?.push(annotations)
							}),
						onWorkflowJobLog: (orgId, job, lines) =>
							Stream.runCollect(lines).pipe(
								Effect.tap((collected) =>
									Effect.sync(() => {
										opts.forwardedLogs?.push({
											orgId,
											jobId: job.jobId,
											lines: collected,
										})
									}),
								),
								Effect.ignore,
							),
					})
		const audit = opts.forwardedAudit
		const auditSink =
			audit === undefined
				? Layer.empty
				: Layer.succeed(AuditEventSink, {
						onAuditEvent: (orgId, event) =>
							opts.auditWriteFails === true || opts.auditWriteFailsOn === event.providerEventId
								? Effect.fail(
										new AuditTrailPersistenceError({
											message: "The audit trail could not be written",
											cause: "test",
										}),
									)
								: Effect.sync(() => {
										audit.push({ orgId, action: event.action })
									}),
					})
		const scanRequests = opts.scanRequests
		const scanSink =
			scanRequests === undefined
				? Layer.empty
				: Layer.succeed(DependencyScanSink, {
						onScanRequested: (_installation, repository, job) =>
							Effect.sync(() => {
								scanRequests.push({
									repository: repository.fullName,
									trigger: job.trigger,
									commitSha: job.commitSha,
								})
							}),
					})
		const repoScanRequests = opts.repoScanRequests
		const repoScanSink =
			repoScanRequests === undefined
				? Layer.empty
				: Layer.succeed(RepoScanSink, {
						onScanRequested: (_installation, repository, job) =>
							Effect.sync(() => {
								repoScanRequests.push({
									repository: repository.fullName,
									trigger: job.trigger,
								})
							}),
					})
		return Layer.effect(VcsSyncService, VcsSyncService.make).pipe(
			Layer.provideMerge(
				Layer.mergeAll(
					repoLive,
					VcsWebhookDedupeService.layer.pipe(Layer.provide(testDb.layer)),
					registry,
					queue,
					sink,
					workflowSink,
					scanSink,
					repoScanSink,
					auditSink,
				),
			),
		)
	}

	const discoveryOf = (repo: VcsRepo) =>
		installationFor(repo, "42").pipe(Effect.map((installation) => installation.repositoryDiscovery))

	const seedInstallation = (repo: VcsRepo, orgId: ReturnType<typeof asOrgId>) =>
		repo.upsertInstallation({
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

	const oneRepo = [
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
	]

	it.effect("routes review jobs to the installed sinks for the owning org without a synced repo", () => {
		const testDb = freshDb()
		const forwarded: Array<readonly [string, string]> = []
		const reviews = Layer.mergeAll(
			Layer.succeed(PullRequestCommentSink, {
				onPullRequestComment: (orgId, job) =>
					Effect.sync(() => {
						forwarded.push([orgId, job.commentId])
					}),
			}),
			Layer.succeed(PullRequestChecklistSink, {
				onMergeStepsTicked: (orgId, job) =>
					Effect.sync(() => {
						forwarded.push([orgId, job.editorLogin])
					}),
			}),
			Layer.succeed(PullRequestCiApprovalSink, {
				onCiApproved: (orgId, job) =>
					Effect.sync(() => {
						forwarded.push([orgId, job.runId])
					}),
			}),
		)
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_reviews")
			yield* seedInstallation(repo, orgId)
			const target = {
				provider: "github",
				externalInstallationId: "42",
				externalRepoId: "7",
				repoFullName: "octo/repo",
			}
			yield* svc.processMessage({
				...target,
				kind: "pull-request-comment",
				number: 3,
				commentId: "comment",
				surface: "conversation",
				authorLogin: "octo",
				authorAssociation: "MEMBER",
				body: "@maple review",
				url: "https://github.com/octo/repo/pull/3",
			})
			yield* svc.processMessage({
				...target,
				kind: "pull-request-checklist",
				number: 3,
				commentId: "checklist",
				editorLogin: "editor",
				ticks: [{ key: "merge", done: true }],
			})
			yield* svc.processMessage({
				...target,
				kind: "pull-request-ci-approved",
				runId: "run",
				headSha: SHA_A,
				headBranch: "feature",
				headRepoFullName: "fork/repo",
				approverLogin: "maintainer",
				authorLogin: "author",
				pullRequestNumbers: [3],
			})
			assert.deepStrictEqual(forwarded, [
				[orgId, "comment"],
				[orgId, "editor"],
				[orgId, "run"],
			])
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent: [] }).pipe(Layer.provide(reviews))))
	})

	it.effect("forwards a pull-request event to the sink, resolved to the installation's org", () => {
		const testDb = freshDb()
		const sent: Array<VcsSyncJob> = []
		const forwardedPullRequests: Array<{ orgId: string; job: PullRequestEventJob }> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* upsertReposFor(repo, "42", oneRepo)

			const job: VcsSyncJob = {
				kind: "pull-request-event",
				provider: "github",
				externalInstallationId: "42",
				externalRepoId: "7",
				repoFullName: "octo/repo",
				number: 612,
				action: "closed",
				url: "https://github.com/octo/repo/pull/612",
				title: "Fix the thing",
				body: "maple-issue:3f1c8a2e-9b4d-4f7a-8c1e-2d5b6a7c8e90",
				authorLogin: "octocat",
				merged: true,
				mergeCommitSha: "abc123",
				mergedAtMs: 1_700_000_000_000,
				deliveryId: "delivery-1",
			}
			// Round-trips through the queue encoding like every other job kind: this
			// is the one union member the encode sweep above does not cover, and
			// `deliveryId` is an `optionalKey` that a wire-shape drift would drop.
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))

			assert.strictEqual(forwardedPullRequests.length, 1)
			const forwarded = forwardedPullRequests[0]
			assert.strictEqual(forwarded?.orgId, orgId)
			assert.deepStrictEqual(forwarded?.job, job)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, forwardedPullRequests })))
	})

	const workflowJob = (
		externalInstallationId: string,
		conclusion = "success",
		steps: WorkflowJobJob["steps"] = [
			{
				number: 1,
				name: "Run tests",
				conclusion: "success",
				startedAtMs: 1_700_000_001_000,
				completedAtMs: 1_700_000_059_000,
			},
		],
	): VcsSyncJob => ({
		kind: "workflow-job",
		provider: "github",
		externalInstallationId,
		externalRepoId: "7",
		repoFullName: "octo/repo",
		runId: "9001",
		runAttempt: 1,
		jobId: "555",
		name: "test",
		workflowName: "CI",
		conclusion,
		headBranch: "main",
		headSha: null,
		runnerName: null,
		labels: [],
		url: "https://github.com/octo/repo/actions/runs/9001/job/555",
		queuedAtMs: 1_700_000_000_000,
		startedAtMs: 1_700_000_001_000,
		completedAtMs: 1_700_000_060_000,
		steps,
	})

	it.effect("forwards CI runs and jobs to the workflow sink under the installation's org", () => {
		const testDb = freshDb()
		const forwardedWorkflows: Array<{ orgId: string; kind: string; runId: string }> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_ci")
			yield* seedInstallation(repo, orgId)
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42")))
			yield* svc.processMessage(
				Schema.encodeSync(VcsSyncJob)({
					kind: "workflow-run",
					provider: "github",
					externalInstallationId: "42",
					externalRepoId: "7",
					repoFullName: "octo/repo",
					runId: "9001",
					runAttempt: 1,
					runNumber: 3,
					workflowName: "CI",
					workflowPath: null,
					triggerEvent: "push",
					conclusion: "success",
					headBranch: "main",
					headSha: null,
					actorLogin: null,
					pullRequestNumbers: [],
					url: "https://github.com/octo/repo/actions/runs/9001",
					startedAtMs: 1_700_000_000_000,
					completedAtMs: 1_700_000_060_000,
				}),
			)
			// An installation Maple does not know has no org to write the spans into.
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("does-not-exist")))
			assert.deepStrictEqual(forwardedWorkflows, [
				{ orgId, kind: "workflow-job", runId: "9001" },
				{ orgId, kind: "workflow-run", runId: "9001" },
			])

			// An org that turned CI traces off gets nothing forwarded.
			const installation = yield* repo.resolveInstallation("github", "42")
			if (Option.isNone(installation)) return assert.fail("installation not seeded")
			yield* repo.setCiTracesEnabled(orgId, installation.value.id, false)
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42")))
			assert.strictEqual(forwardedWorkflows.length, 2)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent: [], forwardedWorkflows })))
	})

	const auditJob = (
		externalInstallationId: string,
		action: string,
	): Extract<VcsSyncJob, { readonly kind: "audit-event" }> => ({
		kind: "audit-event",
		provider: "github",
		externalInstallationId,
		event: {
			provider: "github",
			providerEventId: `delivery-${action}`,
			account: "octo",
			occurredAtMs: 1_700_000_000_000,
			actor: { type: "user", id: "1", name: "octocat" },
			action,
			category: "membership",
			outcome: "success",
		},
	})

	it.effect("releases an exhausted audit event's replay keys so GitHub can redeliver it", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const dedupe = yield* VcsWebhookDedupeService
					const delivery = {
						rawBody: '{"action":"member_added"}',
						auditDeliveryId: "delivery-exhausted",
					}
					const claimed = yield* dedupe.claim("github", delivery)
					if (claimed._tag !== "fresh") return assert.fail("first claim was not fresh")
					yield* dedupe.confirm("github", claimed.keys)
					assert.strictEqual((yield* dedupe.claim("github", delivery))._tag, "duplicate")
					yield* svc.recordExhaustedFailure(
						Schema.encodeSync(VcsSyncJob)({
							...auditJob("42", "organization.member_added"),
							replayKeys: claimed.keys,
						}),
					)
					assert.strictEqual((yield* dedupe.claim("github", delivery))._tag, "fresh")
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent: [] })))
			}
			{
				// writes audit events under the installation's org, also once it is disconnected
				const testDb = freshDb()
				const forwardedAudit: Array<{ orgId: string; action: string }> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_audit")
					yield* seedInstallation(repo, orgId)
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)(auditJob("42", "organization.member_added")),
					)
					// The removal is itself the event: a disconnected installation still records it.
					yield* markInstStatusFor(repo, "42", "disconnected")
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)(auditJob("42", "installation.deleted")),
					)
					assert.deepStrictEqual(forwardedAudit, [
						{ orgId, action: "organization.member_added" },
						{ orgId, action: "installation.deleted" },
					])

					// An org that turned the GitHub audit log off gets nothing forwarded. The switch only
					// writes to an active installation, so it is reconnected first.
					const installation = yield* repo.resolveInstallation("github", "42")
					if (Option.isNone(installation)) return assert.fail("installation not seeded")
					assert.isFalse(yield* repo.setAuditLogEnabled(orgId, installation.value.id, false))
					yield* markInstStatusFor(repo, "42", "active")
					assert.isTrue(yield* repo.setAuditLogEnabled(orgId, installation.value.id, false))
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(auditJob("42", "team.created")))
					assert.strictEqual(forwardedAudit.length, 2)
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent: [], forwardedAudit })))
			}
			{
				// forwards an audit event only when the org collects its category
				const testDb = freshDb()
				const forwardedAudit: Array<{ orgId: string; action: string }> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_audit_categories")
					yield* seedInstallation(repo, orgId)
					const installation = yield* repo.resolveInstallation("github", "42")
					if (Option.isNone(installation)) return assert.fail("installation not seeded")
					const send = (action: string) =>
						svc.processMessage(Schema.encodeSync(VcsSyncJob)(auditJob("42", action)))

					// Defaults: force pushes are collected, branch creations are not.
					yield* send("push.forced")
					yield* send("create.branch")
					// Two saves of different categories both stick.
					yield* repo.setAuditCategories(orgId, installation.value.id, { forcePushes: false })
					const saved = yield* repo.setAuditCategories(orgId, installation.value.id, {
						refCreations: true,
					})
					assert.deepStrictEqual(saved, Option.some({ forcePushes: false, refCreations: true }))
					yield* send("push.forced")
					yield* send("create.tag")
					// An action outside every category, from an older job, still lands.
					yield* send("workflow_run.completed")
					assert.deepStrictEqual(
						Arr.map(forwardedAudit, (row) => row.action),
						["push.forced", "create.tag", "workflow_run.completed"],
					)
					const stored = yield* repo.resolveInstallation("github", "42")
					assert.deepStrictEqual(
						Option.map(stored, (row) => row.auditCategories),
						Option.some({ forcePushes: false, refCreations: true }),
					)
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent: [], forwardedAudit })))
			}
		}),
	)

	it.effect(
		"names a force push to someone else's pull request branch, and keeps it when GitHub cannot say",
		() => {
			const pullRequest = (authorLogin: string): PullRequestSummary => ({
				number: 12,
				title: "Add retries",
				url: "https://github.com/acme/api/pull/12",
				authorLogin,
				state: "open",
				headRef: "feature/x",
				baseRef: "main",
				isDraft: false,
				updatedAtMs: 1_700_000_000_000,
				mergedAtMs: null,
				mergeCommitSha: null,
			})
			const forcePush: VcsSyncJob = {
				...auditJob("42", "push.forced"),
				forcedBranch: {
					repository: { externalRepoId: "7", owner: "acme", name: "api" },
					branch: "feature/x",
				},
			}
			const run = (opts: Pick<StubOpts, "pullRequests" | "pullRequestsError">) => {
				const testDb = freshDb()
				const forwardedAudit: Array<{ orgId: string; action: string }> = []
				const pullRequestHeads: Array<string | undefined> = []
				return Effect.gen(function* () {
					const svc = yield* VcsSyncService
					yield* seedInstallation(yield* VcsRepository, asOrgId("org_force_push"))
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(forcePush))
					return { actions: Arr.map(forwardedAudit, (row) => row.action), pullRequestHeads }
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, { sent: [], forwardedAudit, pullRequestHeads, ...opts }),
					),
				)
			}
			return Effect.gen(function* () {
				// The pusher is `octocat`; logins compare without case.
				const foreign = yield* run({ pullRequests: [pullRequest("OctoCat"), pullRequest("alice")] })
				assert.deepStrictEqual(foreign, {
					actions: ["push.forced.non_author"],
					pullRequestHeads: ["acme:feature/x"],
				})
				const own = yield* run({ pullRequests: [pullRequest("OctoCat")] })
				assert.deepStrictEqual(own.actions, ["push.forced"])
				const noPullRequest = yield* run({ pullRequests: [] })
				assert.deepStrictEqual(noPullRequest.actions, ["push.forced"])
				// Merged before the worker asked, so it was open at the push.
				const mergedSince = yield* run({
					pullRequests: [
						{ ...pullRequest("alice"), state: "merged", mergedAtMs: 1_700_000_060_000 },
					],
				})
				assert.deepStrictEqual(mergedSince.actions, ["push.forced.non_author"])
				// Closed, then edited after the push: being changed later does not make it open at the push.
				const closedBefore = yield* run({
					pullRequests: [
						{ ...pullRequest("alice"), state: "closed", updatedAtMs: 1_700_000_060_000 },
					],
				})
				assert.deepStrictEqual(closedBefore.actions, ["push.forced"])
				const lookupFailed = yield* run({
					pullRequestsError: new VcsRateLimitedError({
						message: "rate limited",
						retryAfterSeconds: 60,
					}),
				})
				assert.deepStrictEqual(lookupFailed.actions, ["push.forced"])
			})
		},
	)

	describe("rule suite scan", () => {
		const scanJob: VcsSyncJob = {
			kind: "rule-suite-scan",
			provider: "github",
			externalInstallationId: "42",
		}
		const repoNamed = (name: string, externalRepoId: string) => ({
			...nth(oneRepo, 0),
			externalRepoId,
			name,
			fullName: `octo/${name}`,
			htmlUrl: `https://github.com/octo/${name}`,
		})
		const REFUSED_AT = 1_700_000_000_000
		const refusal = {
			provider: "github" as const,
			providerEventId: "rule-suite-11",
			account: "octo",
			occurredAtMs: REFUSED_AT,
			actor: { type: "user" as const, id: "9", name: "mallory" },
			action: "rule_suite.failed",
			category: "permission" as const,
			outcome: "denied" as const,
		}
		const refusedPushes = (name: string) =>
			name === "locked"
				? Effect.fail(new VcsRepoUnavailableError({ message: "rule insights: 404" }))
				: name === "api"
					? Effect.succeed({ events: [refusal], newestMs: REFUSED_AT, truncated: false })
					: Effect.succeed({ events: [], newestMs: undefined, truncated: false })

		it.effect("turned off and on again, reads only from when it was turned back on", () => {
			const testDb = freshDb()
			const refusedPushReads: Array<{ repo: string; sinceMs: number }> = []
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				const repo = yield* VcsRepository
				const orgId = asOrgId("org_rule_suites_toggle")
				const installation = yield* seedInstallation(repo, orgId)
				yield* repo.upsertRepositories(installation, [repoNamed("api", "7")])
				const scan = svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
				yield* scan
				yield* repo.setAuditCategories(orgId, installation.id, { refusedPushes: false })
				yield* TestClock.adjust("2 hours")
				yield* repo.setAuditCategories(orgId, installation.id, { refusedPushes: true })
				yield* scan
				const twoHours = 2 * 60 * 60 * 1000
				assert.deepStrictEqual(
					Arr.map(refusedPushReads, (read) => read.sinceMs),
					[-60 * 60 * 1000, twoHours],
				)
			}).pipe(
				Effect.provide(
					orchestratorLayer(testDb, {
						sent: [],
						forwardedAudit: [],
						refusedPushReads,
						refusedPushes,
					}),
				),
			)
		})

		it.effect("after a failed write, reads on from just before the first refusal it did not write", () =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					const forwardedAudit: Array<{ orgId: string; action: string }> = []
					const refusedPushReads: Array<{ repo: string; sinceMs: number }> = []
					const second = {
						...refusal,
						providerEventId: "rule-suite-12",
						occurredAtMs: REFUSED_AT + 60_000,
					}
					yield* Effect.gen(function* () {
						const svc = yield* VcsSyncService
						const repo = yield* VcsRepository
						const installation = yield* seedInstallation(repo, asOrgId("org_rule_suites_write"))
						yield* repo.upsertRepositories(installation, [repoNamed("api", "7")])
						const scan = svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
						// The job itself succeeds: the failed write is that repository's alone.
						yield* scan
						assert.strictEqual(forwardedAudit.length, 1)
						yield* scan
						assert.deepStrictEqual(
							Arr.map(refusedPushReads, (read) => read.sinceMs),
							[-60 * 60 * 1000, REFUSED_AT + 59_999],
						)
					}).pipe(
						Effect.provide(
							orchestratorLayer(testDb, {
								sent: [],
								forwardedAudit,
								refusedPushReads,
								auditWriteFailsOn: "rule-suite-12",
								refusedPushes: () =>
									Effect.succeed({
										events: [refusal, second],
										newestMs: second.occurredAtMs,
										truncated: false,
									}),
							}),
						),
					)
				}
				{
					// hands the repositories past one batch to a follow-up scan, after the last one read
					const testDb = freshDb()
					const sent: Array<VcsSyncJob> = []
					yield* Effect.gen(function* () {
						const svc = yield* VcsSyncService
						const repo = yield* VcsRepository
						const installation = yield* seedInstallation(repo, asOrgId("org_rule_suites_batch"))
						yield* repo.upsertRepositories(
							installation,
							Arr.makeBy(51, (i) => repoNamed(`r${i}`, String(100 + i))),
						)
						yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
						const follow = sent[0]
						if (follow?.kind !== "rule-suite-scan") return assert.fail("no follow-up scan")
						const read = yield* repo.listRuleSuiteScanTargets(installation.id, undefined, 50)
						assert.strictEqual(
							follow.afterRepositoryId,
							Arr.last(read).pipe(
								Option.map((r) => r.id),
								Option.getOrUndefined,
							),
						)

						// The follow-up reads the one repository left and stops.
						yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(follow))
						assert.strictEqual(sent.length, 1)
					}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, forwardedAudit: [] })))
				}
				{
					// caps rate-limit self-requeues and skips requeuing when retry-after reaches the 15-minute cadence
					const testDb = freshDb()
					const sent: Array<VcsSyncJob> = []
					const sentDelays: Array<number | undefined> = []
					let retryAfterSeconds = 120
					yield* Effect.gen(function* () {
						const svc = yield* VcsSyncService
						const repo = yield* VcsRepository
						const installation = yield* seedInstallation(repo, asOrgId("org_rule_suites_rl"))
						yield* repo.upsertRepositories(installation, [repoNamed("api", "7")])

						// Attempt 0 -> requeues as attempt 1
						yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
						assert.strictEqual(sent.length, 1)
						const firstRetry = sent[0]
						if (firstRetry?.kind !== "rule-suite-scan") return assert.fail("expected retry 1")
						assert.strictEqual(firstRetry.attempt, 1)
						assert.strictEqual(sentDelays[0], 120)

						// Attempt 1 -> requeues as attempt 2
						yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(firstRetry))
						assert.strictEqual(sent.length, 2)
						const secondRetry = sent[1]
						if (secondRetry?.kind !== "rule-suite-scan") return assert.fail("expected retry 2")
						assert.strictEqual(secondRetry.attempt, 2)

						// Attempt 2 -> hits cap, does not self-requeue again
						yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(secondRetry))
						assert.strictEqual(sent.length, 2)

						// Retry-after >= 15 minutes skips requeue even on attempt 0
						retryAfterSeconds = 900
						yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
						assert.strictEqual(sent.length, 2)
					}).pipe(
						Effect.provide(
							orchestratorLayer(testDb, {
								sent,
								sentDelays,
								forwardedAudit: [],
								refusedPushes: () =>
									Effect.fail(
										new VcsRateLimitedError({
											message: "rate limited",
											retryAfterSeconds,
										}),
									),
							}),
						),
					)
				}
			}),
		)
	})

	it.effect("holds an audit event for an installation a connect has not stored yet, then gives up", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				const sentDelays: Array<number | undefined> = []
				const forwardedAudit: Array<{ orgId: string; action: string }> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)(auditJob("42", "installation.created")),
					)
					const requeued = sent[0]
					if (requeued?.kind !== "audit-event") return assert.fail("not requeued")
					assert.strictEqual(requeued.installationWaits, 1)
					assert.deepStrictEqual(sentDelays, [60])

					// Once the connect stores the installation, the held event lands under its org.
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_audit_wait")
					yield* seedInstallation(repo, orgId)
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(requeued))
					assert.deepStrictEqual(forwardedAudit, [{ orgId, action: "installation.created" }])

					// An installation that never arrives stops waiting.
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							...auditJob("nope", "repository.deleted"),
							installationWaits: 5,
						}),
					)
					assert.strictEqual(sent.length, 1)
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, sentDelays, forwardedAudit })))
			}
			{
				// forwards a job's log alongside its traces, and neither once CI traces is off
				const testDb = freshDb()
				const forwardedLogs: Array<{ orgId: string; jobId: string; lines: ReadonlyArray<string> }> =
					[]
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_ci")
					yield* seedInstallation(repo, orgId)
					const installation = yield* repo.resolveInstallation("github", "42")
					if (Option.isNone(installation)) return assert.fail("installation not seeded")
					const job = Schema.encodeSync(VcsSyncJob)(workflowJob("42"))

					yield* svc.processMessage(job)
					assert.deepStrictEqual(forwardedLogs, [
						{ orgId, jobId: "555", lines: ["first", "second"] },
					])

					// A job none of whose steps ran has no log worth asking for.
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42", "skipped", [])))
					// One switch covers both: CI traces off means no logs either.
					yield* repo.setCiTracesEnabled(orgId, installation.value.id, false)
					yield* svc.processMessage(job)
					assert.lengthOf(forwardedLogs, 1)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent: [],
							forwardedWorkflows: [],
							forwardedLogs,
							workflowLog: ["first", "second"],
						}),
					),
				)
			}
			{
				// skips the log of an installation that has not granted access to it, keeping the traces
				const testDb = freshDb()
				const forwardedWorkflows: Array<{ orgId: string; kind: string; runId: string }> = []
				const forwardedLogs: Array<{ orgId: string; jobId: string; lines: ReadonlyArray<string> }> =
					[]
				const workflowLogRequests: Array<string> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					yield* seedInstallation(repo, asOrgId("org_ci"))
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42")))
					assert.lengthOf(forwardedWorkflows, 1)
					assert.lengthOf(forwardedLogs, 0)
					assert.lengthOf(workflowLogRequests, 0)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent: [],
							forwardedWorkflows,
							forwardedLogs,
							workflowLog: ["first", "second"],
							workflowLogsReadable: false,
							workflowLogRequests,
						}),
					),
				)
			}
		}),
	)

	it.effect(
		"bounds a stalled permission check by the log budget, so the next job in the batch runs",
		() => {
			const testDb = freshDb()
			const forwardedWorkflows: Array<{ orgId: string; kind: string; runId: string }> = []
			const forwardedLogs: Array<{ orgId: string; jobId: string; lines: ReadonlyArray<string> }> = []
			const workflowLogRequests: Array<string> = []
			const checking = Deferred.makeUnsafe<void>()
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				const repo = yield* VcsRepository
				yield* seedInstallation(repo, asOrgId("org_ci"))
				const batch = [workflowJob("42"), { ...workflowJob("42"), jobId: "556" }]
				const processing = yield* Effect.forkChild(
					Effect.forEach(batch, (job) => svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))),
				)
				yield* Deferred.await(checking)
				yield* TestClock.adjust(Duration.seconds(31))
				assert.isTrue(Exit.isSuccess(yield* Fiber.await(processing)))
				assert.lengthOf(forwardedWorkflows, 2)
				// The stalled check never reached the log; the next job's log went out.
				assert.deepStrictEqual(workflowLogRequests, ["556"])
				assert.deepStrictEqual(
					Arr.map(forwardedLogs, (log) => log.jobId),
					["556"],
				)
			}).pipe(
				Effect.provide(
					orchestratorLayer(testDb, {
						sent: [],
						forwardedWorkflows,
						forwardedLogs,
						workflowLog: ["first"],
						workflowLogsCheckHang: checking,
						workflowLogRequests,
					}),
				),
			)
		},
	)

	it.effect("forwards a failed CI job without annotations once their read runs out of time", () => {
		const testDb = freshDb()
		const forwardedWorkflows: Array<{ orgId: string; kind: string; runId: string }> = []
		const forwardedAnnotations: Array<ReadonlyArray<WorkflowJobAnnotation>> = []
		const asked = Deferred.makeUnsafe<void>()
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_ci"))
			const processing = yield* Effect.forkChild(
				svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42", "failure"))),
			)
			yield* Deferred.await(asked)
			yield* TestClock.adjust(Duration.seconds(11))
			yield* Fiber.join(processing)
			assert.deepStrictEqual(forwardedAnnotations, [[]])
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent: [],
					forwardedWorkflows,
					forwardedAnnotations,
					workflowAnnotationsHang: asked,
				}),
			),
		)
	})

	it.effect("sync-branches keeps local branches when the provider listing was truncated", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					const r = yield* repoFor(repo, orgId, "7")
					// A local branch that is absent from the (capped) remote listing.
					yield* repo.upsertBranches(r, [{ name: "kept", headSha: null }])

					const job: VcsSyncJob = {
						kind: "sync-branches",
						provider: "github",
						externalInstallationId: "42",
						externalRepoId: "7",
						owner: "octo",
						name: "repo",
					}
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))

					// Truncated ⇒ absence isn't authoritative ⇒ the reconcile is skipped and
					// "kept" survives (a regression that dropped `truncated` would delete it).
					const names = Arr.map(yield* repo.listBranchesByRepository(r.id), (b) => b.name).sort()
					assert.deepStrictEqual(names, ["kept", "main"])
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							branches: [{ name: "main", headSha: null }],
							branchesTruncated: true,
						}),
					),
				)
			}
			{
				// branch-event creates then deletes a branch (no queue work), keeping commits
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					const r = yield* repoFor(repo, orgId, "7")

					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "branch-event",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							action: "created",
							branch: "feature/x",
						}),
					)
					assert.ok(
						Arr.some(yield* repo.listBranchesByRepository(r.id), (b) => b.name === "feature/x"),
					)

					// Put a commit on the repo, then delete the branch — the commit row survives
					// (commits belong to the repo, not the deleted branch).
					yield* repo.upsertCommits(r, [commit(SHA_A, 1)])
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "branch-event",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							action: "deleted",
							branch: "feature/x",
						}),
					)
					assert.ok(
						!Arr.some(yield* repo.listBranchesByRepository(r.id), (b) => b.name === "feature/x"),
					)
					assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
					assert.strictEqual(sent.length, 0) // branch events make no GitHub/queue calls
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
			}
		}),
	)

	it.effect("keeps a branch picked while the sync was listing branches", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const sent: Array<VcsSyncJob> = []
			yield* Effect.gen(function* () {
				const svc = yield* VcsSyncService
				const repo = yield* VcsRepository
				const orgId = asOrgId("org_orch")
				yield* seedInstallation(repo, orgId)
				yield* upsertReposFor(repo, "42", oneRepo)
				const r = yield* repoFor(repo, orgId, "7")
				yield* repo.changeTrackedBranch(orgId, r.id, "release")
				yield* repo.upsertCommits(r, [commit(SHA_A, 1)])
				yield* svc.processMessage(
					Schema.encodeSync(VcsSyncJob)({
						kind: "sync-branches",
						provider: "github",
						externalInstallationId: "42",
						externalRepoId: "7",
						owner: "octo",
						name: "repo",
					}),
				)
				assert.strictEqual((yield* repoFor(repo, orgId, "7")).trackedBranch, "develop")
				assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
				assert.lengthOf(sent, 0)
			}).pipe(
				Effect.provide(
					orchestratorLayer(testDb, {
						sent,
						repos: oneRepo,
						branches: [
							{ name: "main", headSha: null },
							{ name: "develop", headSha: null },
						],
						onFetchBranches: () =>
							executeSql(
								testDb,
								`UPDATE vcs_repositories SET tracked_branch = 'develop' WHERE external_repo_id = '7'`,
							),
					}),
				),
			)
		}),
	)

	it.effect("deleting the tracked branch falls back to the default: wipes commits + resyncs", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					const r = yield* repoFor(repo, orgId, "7")
					yield* repo.upsertBranches(r, [
						{ name: "main", headSha: null },
						{ name: "release", headSha: null },
					])
					yield* repo.changeTrackedBranch(orgId, r.id, "release")
					yield* repo.upsertCommits(r, [commit(SHA_A, 1)])
					assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))

					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "branch-event",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							action: "deleted",
							branch: "release",
						}),
					)

					// Tracked branch retargeted to the default, the old-branch commits wiped, and a
					// backfill of the default enqueued.
					const updated = yield* repoFor(repo, orgId, "7")
					assert.strictEqual(updated.trackedBranch, "main")
					assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
					const backfills = Arr.filter(sent, (j) => j.kind === "sync-commits")
					assert.strictEqual(backfills.length, 1)
					assert.strictEqual(
						nth(backfills, 0).kind === "sync-commits" ? nth(backfills, 0).branch : "",
						"main",
					)
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
			}
			{
				// sync-branches retargets to the default when the tracked branch vanished upstream
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					const r = yield* repoFor(repo, orgId, "7")
					yield* repo.upsertBranches(r, [
						{ name: "main", headSha: null },
						{ name: "release", headSha: null },
					])
					yield* repo.changeTrackedBranch(orgId, r.id, "release")
					yield* repo.upsertCommits(r, [commit(SHA_A, 1)])

					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "sync-branches",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							owner: "octo",
							name: "repo",
						}),
					)

					// Remote = {main} only ⇒ "release" (the tracked branch) reconciled away ⇒
					// retarget to "main": commits wiped, exactly one backfill, for "main".
					const updated = yield* repoFor(repo, orgId, "7")
					assert.strictEqual(updated.trackedBranch, "main")
					assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
					const backfills = Arr.filter(sent, (j) => j.kind === "sync-commits")
					assert.strictEqual(backfills.length, 1)
					assert.strictEqual(
						nth(backfills, 0).kind === "sync-commits" ? nth(backfills, 0).branch : "",
						"main",
					)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							repos: oneRepo,
							branches: [{ name: "main", headSha: null }],
						}),
					),
				)
			}
			{
				// ... and when a delete webhook dropped the branch's row before this sync
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					const r = yield* repoFor(repo, orgId, "7")
					yield* repo.upsertBranches(r, [
						{ name: "main", headSha: null },
						{ name: "release", headSha: null },
					])
					yield* repo.changeTrackedBranch(orgId, r.id, "release")
					yield* repo.deleteBranch(r.id, "release")
					yield* repo.upsertCommits(r, [commit(SHA_A, 1)])

					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "sync-branches",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							owner: "octo",
							name: "repo",
						}),
					)

					const updated = yield* repoFor(repo, orgId, "7")
					assert.strictEqual(updated.trackedBranch, "main")
					assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
					const backfills = Arr.filter(sent, (j) => j.kind === "sync-commits")
					assert.strictEqual(backfills.length, 1)
					assert.strictEqual(
						nth(backfills, 0).kind === "sync-commits" ? nth(backfills, 0).branch : "",
						"main",
					)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							repos: oneRepo,
							branches: [{ name: "main", headSha: null }],
						}),
					),
				)
			}
		}),
	)

	it.effect("a forced push to the default branch enqueues a reconciling backfill", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "push",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							branch: "main",
							forced: true,
							commits: [commit(SHA_A, 1)],
						}),
					)
					const backfills = Arr.filter(sent, (j) => j.kind === "sync-commits")
					assert.strictEqual(backfills.length, 1)
					assert.strictEqual(
						nth(backfills, 0).kind === "sync-commits" ? nth(backfills, 0).branch : undefined,
						"main",
					)
					// Forced ⇒ the payload is discarded (we re-walk instead), so SHA_A is not stored.
					assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
			}
			{
				// hands a repo-scan job to the repository scanner, and queues none without one
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				const repoScanRequests: Array<{ repository: string; trigger: string }> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					yield* seedInstallation(repo, asOrgId("org_orch"))
					yield* upsertReposFor(repo, "42", oneRepo)
					const job = (externalRepoId: string) =>
						svc.processMessage(
							Schema.encodeSync(VcsSyncJob)({
								kind: "repo-scan",
								provider: "github",
								externalInstallationId: "42",
								externalRepoId,
								trigger: "manual",
							}),
						)
					yield* job("7")
					yield* job("404")
					assert.deepStrictEqual(repoScanRequests, [{ repository: "octo/repo", trigger: "manual" }])
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo, repoScanRequests })))
			}
			{
				// hands a scan job to the scanner with its repository resolved, and drops one for an unknown repository
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				const scanRequests: Array<{
					repository: string
					trigger: string
					commitSha: string | undefined
				}> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					yield* seedInstallation(repo, asOrgId("org_orch"))
					yield* upsertReposFor(repo, "42", oneRepo)
					const scanJob = (externalRepoId: string) =>
						svc.processMessage(
							Schema.encodeSync(VcsSyncJob)({
								kind: "dependency-scan",
								provider: "github",
								externalInstallationId: "42",
								externalRepoId,
								trigger: "manual",
							}),
						)
					yield* scanJob("7")
					yield* scanJob("404")
					assert.deepStrictEqual(scanRequests, [
						{ repository: "octo/repo", trigger: "manual", commitSha: undefined },
					])
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo, scanRequests })))
			}
			{
				// push to an untracked non-default branch keeps the branch row but stores no commits
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					const r = yield* repoFor(repo, orgId, "7")
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "push",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							branch: "feature/x",
							commits: [commit(SHA_A, 1)],
						}),
					)
					// The branch is visible (so it can be tracked later) but is not the tracked one…
					const branches = yield* repo.listBranchesByRepository(r.id)
					assert.ok(Arr.some(branches, (b) => b.name === "feature/x"))
					// …and its commits are NOT stored — only the tracked branch's commits are.
					assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
			}
		}),
	)

	it.effect(
		"push to a tracked non-default branch stores its commits and a push never changes repo sync state",
		() =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					const sent: Array<VcsSyncJob> = []
					yield* Effect.gen(function* () {
						const svc = yield* VcsSyncService
						const repo = yield* VcsRepository
						const orgId = asOrgId("org_orch")
						yield* seedInstallation(repo, orgId)
						yield* seedRepo(repo)
						const r = yield* repoFor(repo, orgId, "7")
						yield* repo.upsertBranches(r, [{ name: "release", headSha: null }])
						yield* repo.changeTrackedBranch(orgId, r.id, "release")
						yield* svc.processMessage(
							Schema.encodeSync(VcsSyncJob)({
								kind: "push",
								provider: "github",
								externalInstallationId: "42",
								externalRepoId: "7",
								branch: "release",
								commits: [commit(SHA_A, 1)],
							}),
						)
						assert.ok(
							Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))),
						)
					}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
				}

				// A push is pure enrichment: it upserts commits but must NEVER move the repo's
				// sync_status (only the backfill owns that). Commit storage on the tracked branch
				// is covered by the tracked-push tests above; this pins the status invariant.
				{
					const testDb = freshDb()
					const sent: Array<VcsSyncJob> = []
					yield* Effect.gen(function* () {
						const svc = yield* VcsSyncService
						const repo = yield* VcsRepository
						const orgId = asOrgId("org_orch")
						yield* seedInstallation(repo, orgId)
						yield* seedRepo(repo) // a freshly-discovered repo (pending, no cursor)
						yield* svc.processMessage(
							Schema.encodeSync(VcsSyncJob)({
								kind: "push",
								provider: "github",
								externalInstallationId: "42",
								externalRepoId: "7",
								branch: "main",
								commits: [commit(SHA_A, 1)],
							}),
						)
						assert.ok(
							Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))),
						) // push landed…
						// …yet the sync status stays exactly as the backfill left it (untouched here).
						const stored = yield* reposOfInstallation(repo, "42", "all")
						assert.strictEqual(nth(stored, 0).syncStatus, "pending")
					}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
				}
			}),
	)

	it.effect("a push whose branch is switched away during its scan enqueue stores no commits", () => {
		const testDb = freshDb()
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* seedRepo(repo)
			yield* svc.processMessage(
				Schema.encodeSync(VcsSyncJob)({
					kind: "push",
					provider: "github",
					externalInstallationId: "42",
					externalRepoId: "7",
					branch: "main",
					commits: [commit(SHA_A, 1)],
				}),
			)
			assert.isAbove(sent.length, 0)
			assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					scanRequests: [],
					onSendBatch: () =>
						executeSql(
							testDb,
							`UPDATE vcs_repositories SET tracked_branch = 'release' WHERE external_repo_id = '7'`,
						),
				}),
			),
		)
	})

	describe("scheduled dependency scans", () => {
		const scheduledSync: VcsSyncJob = {
			kind: "installation-sync",
			provider: "github",
			externalInstallationId: "42",
			reason: "scheduled",
		}
		const scansIn = (sent: ReadonlyArray<VcsSyncJob>) =>
			Arr.filter(sent, (job) => job.kind === "dependency-scan")

		/** Runs the scheduled sync, then the sync-branches job it queued, as the queue would. */
		const syncThenListBranches = Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_orch"))
			return yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(scheduledSync))
		})

		it.effect("queues one scan per repository, after its branch sync, carrying the listed head", () =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					const sent: Array<VcsSyncJob> = []
					yield* Effect.gen(function* () {
						const svc = yield* VcsSyncService
						yield* syncThenListBranches
						// The installation sync no longer queues the scan beside the branch sync.
						assert.lengthOf(scansIn(sent), 0)
						assert.deepStrictEqual(
							Arr.map(sent, (job) => job.kind),
							["sync-branches", "repo-scan"],
						)
						const branchSync = sent[0]
						assert.ok(
							branchSync?.kind === "sync-branches" && branchSync.scanDependencies === true,
						)
						sent.length = 0
						yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(branchSync))
						assert.deepStrictEqual(scansIn(sent), [
							{
								kind: "dependency-scan",
								provider: "github",
								externalInstallationId: "42",
								externalRepoId: "7",
								trigger: "schedule",
								knownHead: { ref: "main", sha: decodeGitCommitSha(SHA_A) },
							},
						])
					}).pipe(
						Effect.provide(
							orchestratorLayer(testDb, {
								sent,
								repos: oneRepo,
								scanRequests: [],
								repoScanRequests: [],
								branches: [
									{ name: "main", headSha: SHA_A },
									{ name: "feature/x", headSha: SHA_B },
								],
							}),
						),
					)
				}

				// still queues a scan, without a head, when the branch listing fails
				yield* Effect.forEach(
					[
						new VcsRepoUnavailableError({ message: "repo gone" }),
						new VcsProviderError({ message: "GitHub is down" }),
					],
					(fetchBranchesError) => {
						const testDb = freshDb()
						const sent: Array<VcsSyncJob> = []
						return Effect.gen(function* () {
							const svc = yield* VcsSyncService
							yield* syncThenListBranches
							const branchSync = sent[0]
							assert.ok(branchSync?.kind === "sync-branches")
							sent.length = 0
							yield* Effect.exit(svc.processMessage(Schema.encodeSync(VcsSyncJob)(branchSync)))
							assert.deepStrictEqual(
								scansIn(sent),
								[
									{
										kind: "dependency-scan",
										provider: "github",
										externalInstallationId: "42",
										externalRepoId: "7",
										trigger: "schedule",
									},
								],
								fetchBranchesError._tag,
							)
						}).pipe(
							Effect.provide(
								orchestratorLayer(testDb, {
									sent,
									repos: oneRepo,
									scanRequests: [],
									fetchBranchesError,
								}),
							),
						)
					},
					{ discard: true },
				)
			}),
		)
	})

	it.effect(
		"repository discovery stays pending through a 20-second GitHub retry and completes after child jobs are queued",
		() => {
			const testDb = freshDb()
			const sent: Array<VcsSyncJob> = []
			const receivedRateLimit = Deferred.makeUnsafe<void>()
			return Effect.gen(function* () {
				const provider = yield* GithubProvider
				yield* Effect.gen(function* () {
					const service = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("discovery-org")
					const installation = yield* seedInstallation(repo, orgId)
					yield* repo.upsertInstallation({
						...installation,
						repositoryDiscovery: { _tag: "Pending", requestId: "request-1" },
					})
					const running = yield* Effect.forkChild(
						service.processMessage({
							kind: "installation-sync",
							provider: "github",
							externalInstallationId: "42",
							reason: "created",
							requestId: "request-1",
						}),
					)
					yield* Deferred.await(receivedRateLimit)
					yield* TestClock.adjust("11 seconds")
					assert.deepStrictEqual(yield* discoveryOf(repo), {
						_tag: "Pending",
						requestId: "request-1",
					})
					assert.lengthOf(yield* reposOfInstallation(repo, "42", "all"), 0)
					yield* TestClock.adjust("10 seconds")
					yield* Fiber.join(running)
					assert.deepStrictEqual(yield* discoveryOf(repo), {
						_tag: "Complete",
						requestId: "request-1",
					})
					assert.strictEqual(sent[0]?.kind, "sync-branches")
					assert.strictEqual(
						(yield* reposOfInstallation(repo, "42", "all"))[0]?.externalRepoId,
						"7",
					)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, { sent, fetchRepositories: provider.fetchRepositories }),
					),
				)
			}).pipe(
				Effect.provide(
					stubbedProviderLayer(
						[
							tokenResponse,
							() => rateLimited(20),
							() =>
								jsonResponse({
									total_count: 1,
									repositories: [
										{
											id: 7,
											name: "repo",
											full_name: "octo/repo",
											owner: { login: "octo" },
											default_branch: "main",
											html_url: "https://github.com/octo/repo",
											private: true,
											archived: false,
										},
									],
								}),
						],
						receivedRateLimit,
					),
				),
			)
		},
	)

	it.effect("repository discovery becomes failed only when its own sync exhausts retries", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const service = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("discovery-failure")
			const installation = yield* seedInstallation(repo, orgId)
			yield* repo.upsertInstallation({
				...installation,
				repositoryDiscovery: { _tag: "Pending", requestId: "retry-request" },
			})
			const job = {
				kind: "installation-sync",
				provider: "github",
				externalInstallationId: "42",
				reason: "created",
				requestId: "retry-request",
			}
			assert.ok(Exit.isFailure(yield* service.processMessage(job).pipe(Effect.exit)))
			assert.strictEqual((yield* discoveryOf(repo))?._tag, "Pending")
			yield* service.recordExhaustedFailure(job)
			const failed = yield* discoveryOf(repo)
			assert.strictEqual(failed?._tag, "Failed")
			assert.strictEqual(failed?.requestId, "retry-request")
			if (failed?._tag === "Failed") assert.include(failed.message, "Reconnect to retry")
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent: [],
					fetchReposError: new VcsProviderError({ message: "GitHub is unavailable" }),
				}),
			),
		)
	})

	// A new installation supersedes any prior one for the same org: the stale row and
	// its repos/commits are purged (guards against a missed `installation.deleted` webhook).
	it.effect("a 'created' installation-sync purges any prior installation for the org", () => {
		const testDb = freshDb()
		const sent: Array<VcsSyncJob> = []
		const repos = [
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
		]
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")

			yield* repo.upsertInstallation({
				orgId,
				provider: "github",
				externalInstallationId: "11",
				accountLogin: "old",
				accountType: "organization",
				externalAccountId: "1",
				accountAvatarUrl: null,
				repositorySelection: "all",
				installedByUserId: asUserId("user_1"),
			})
			yield* upsertReposFor(repo, "11", [
				{
					externalRepoId: "70",
					owner: "old",
					name: "repo",
					fullName: "old/repo",
					defaultBranch: "main",
					htmlUrl: "https://github.com/old/repo",
					isPrivate: true,
					isArchived: false,
				},
			])
			const STALE_SHA = Str.repeat(40)("c")
			yield* upsertCommitsFor(repo, orgId, "70", [commit(STALE_SHA, 1)])

			// The stale row predates the new install in reality; backdate it so the
			// strict-order purge (strictly-older siblings only) applies even when both
			// test seeds land in the same clock millisecond.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE vcs_installations SET created_at = created_at - interval '1 hour' WHERE external_installation_id = '11'`,
				),
			)
			yield* seedInstallation(repo, orgId)
			const job: VcsSyncJob = {
				kind: "installation-sync",
				provider: "github",
				externalInstallationId: "42",
				reason: "created",
			}
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))

			// The prior installation, its repos, and its commits are all hard-deleted…
			assert.ok(Option.isNone(yield* repo.resolveInstallation("github", "11")))
			assert.strictEqual((yield* reposOfInstallation(repo, "11", "all")).length, 0)
			assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(STALE_SHA))))

			// …leaving exactly the new installation, which synced its own repo.
			const remaining = Arr.filter(
				yield* repo.listInstallationsByOrg(orgId),
				(i) => i.provider === "github",
			)
			assert.strictEqual(remaining.length, 1)
			assert.strictEqual(nth(remaining, 0).externalInstallationId, "42")
			const newRepos = yield* reposOfInstallation(repo, "42", "all")
			assert.strictEqual(newRepos.length, 1)
			assert.strictEqual(nth(newRepos, 0).externalRepoId, "7")
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos })))
	})

	const seedRepo = (repo: VcsRepo) =>
		upsertReposFor(repo, "42", [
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

	const backfillJob: VcsSyncJob = {
		kind: "sync-commits",
		provider: "github",
		externalInstallationId: "42",
		externalRepoId: "7",
		owner: "octo",
		name: "repo",
		branch: "main",
		sinceMs: 0,
	}

	it.effect("VcsRepoUnavailableError marks the repo errored and leaves the installation active", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					// A repo-scoped error must NOT fail the job (it drains).
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob))
					const inst = yield* repo.resolveInstallation("github", "42")
					assert.ok(Option.isSome(inst))
					assert.strictEqual(inst.value.status, "active") // never disconnected
					const stored = yield* reposOfInstallation(repo, "42", "all")
					assert.strictEqual(nth(stored, 0).syncStatus, "error")
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							fetchCommitsError: new VcsRepoUnavailableError({ message: "repo gone" }),
						}),
					),
				)
			}
			{
				// transient VcsProviderError fails the job so the queue retries, installation untouched
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo) // backfill is gated on the repo row existing
					const exit = yield* svc
						.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob))
						.pipe(Effect.exit)
					assert.ok(Exit.isFailure(exit)) // transient → propagated so the queue retries
					const inst = yield* repo.resolveInstallation("github", "42")
					assert.ok(Option.isSome(inst))
					assert.strictEqual(inst.value.status, "active")
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							fetchCommitsError: new VcsProviderError({
								message: "upstream unavailable",
								status: 503,
							}),
						}),
					),
				)
			}

			// A rate-limited backfill checkpoints + requeues a delayed continuation rather
			// than failing — no retry budget spent, finished pages not refetched.
			{
				// a rate-limited backfill requeues a continuation with a cursor + delay
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				const sentDelays: Array<number | undefined> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob)) // must not fail
					// The fetched commit was persisted…
					assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
					// …the repo is marked backfilling (in progress, not ready)…
					const stored = yield* reposOfInstallation(repo, "42", "all")
					assert.strictEqual(nth(stored, 0).syncStatus, "backfilling")
					// …and a continuation was requeued from the watermark, delayed until reset.
					assert.strictEqual(sent.length, 1)
					const continuation = nth(sent, 0)
					assert.strictEqual(continuation.kind, "sync-commits")
					if (continuation.kind !== "sync-commits") return
					assert.strictEqual(continuation.untilMs, 5000)
					assert.strictEqual(sentDelays[0], 600)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							sentDelays,
							commits: [commit(SHA_A, 1)],
							commitFetchNext: {
								untilMs: 5000,
								retryAfterSeconds: 600,
								reason: "rate-limited",
							},
						}),
					),
				)
			}
		}),
	)

	// A page-budget continuation (the walk yielded to stay under the queue's 15-min
	// limit, NOT throttled) checkpoints and requeues to continue *immediately*.
	it.effect("a page-budget backfill requeues a continuation with no delay", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				const sentDelays: Array<number | undefined> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob)) // must not fail
					// The fetched page was persisted and the repo marked backfilling…
					assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
					const stored = yield* reposOfInstallation(repo, "42", "all")
					assert.strictEqual(nth(stored, 0).syncStatus, "backfilling")
					// …and a continuation was requeued from the watermark with NO delay…
					assert.strictEqual(sent.length, 1)
					const continuation = nth(sent, 0)
					assert.strictEqual(continuation.kind, "sync-commits")
					if (continuation.kind !== "sync-commits") return
					assert.strictEqual(continuation.untilMs, 5000)
					assert.strictEqual(sentDelays[0], 0)
					// …and it never counts against the stall cap (it made progress).
					assert.strictEqual(continuation.staleAttempts, 0)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							sentDelays,
							commits: [commit(SHA_A, 1)],
							commitFetchNext: { untilMs: 5000, retryAfterSeconds: 0, reason: "page-budget" },
						}),
					),
				)
			}

			// A backfill that keeps getting rate-limited *before any commit* must not
			// requeue forever — after the stall cap it errors the repo instead.
			{
				// a backfill with no progress stops after the stall cap
				const STALL_CAP = MAX_BACKFILL_STALL_RETRIES
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					// Drive the continuation back through the consumer; every run fetches zero
					// commits (still throttled), so the watermark never moves.
					let job: VcsSyncJob = backfillJob
					for (let i = 0; i <= STALL_CAP; i++) {
						yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))
						if (sent.length > 0) job = sent[sent.length - 1]!
					}
					// It requeued exactly the cap's worth of continuations, then gave up.
					assert.strictEqual(sent.length, STALL_CAP)
					const stored = yield* reposOfInstallation(repo, "42", "all")
					assert.strictEqual(nth(stored, 0).syncStatus, "error")
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							commits: [], // zero progress on every run
							commitFetchNext: {
								untilMs: 5000,
								retryAfterSeconds: 600,
								reason: "rate-limited",
							},
						}),
					),
				)
			}

			// A rate-limited installation-sync isn't resumable — it propagates so the
			// consumer redelivers the whole (small) job after the delay.
			{
				// a rate-limited installation-sync propagates VcsRateLimitedError
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					const job: VcsSyncJob = {
						kind: "installation-sync",
						provider: "github",
						externalInstallationId: "42",
						reason: "created",
					}
					const exit = yield* svc
						.processMessage(Schema.encodeSync(VcsSyncJob)(job))
						.pipe(Effect.exit)
					assert.ok(Exit.isFailure(exit))
					const error = findError(exit)
					assert.ok(Schema.is(VcsRateLimitedError)(error))
					assert.strictEqual(error.retryAfterSeconds, 600)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							fetchReposError: new VcsRateLimitedError({
								message: "rate limited",
								retryAfterSeconds: 600,
							}),
						}),
					),
				)
			}
		}),
	)

	// A repositories_removed sync soft-deletes repos no longer visible upstream:
	// the row + its commits are kept (status → "removed", excluded from "active"),
	// so history survives and a later re-grant can reactivate it.
	it.effect("repositories_removed soft-deletes a vanished repo and keeps its commits", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo) // repo "7", active
					yield* upsertCommitsFor(repo, orgId, "7", [commit(SHA_A, 1)])

					// Upstream no longer lists repo "7" (fetchRepositories stubbed to []).
					const job: VcsSyncJob = {
						kind: "installation-sync",
						provider: "github",
						externalInstallationId: "42",
						reason: "repositories_removed",
					}
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))

					// Row kept but marked removed: excluded from "active", present in "all".
					const active = yield* reposOfInstallation(repo, "42", "active")
					assert.strictEqual(active.length, 0)
					const all = yield* reposOfInstallation(repo, "42", "all")
					assert.strictEqual(all.length, 1)
					assert.strictEqual(nth(all, 0).status, "removed")
					// Its commits are retained (soft delete, not a purge).
					assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: [] })))
			}

			// A push to a soft-removed repo is paused — the commit is not written, even
			// though the repo row still exists.
			{
				// a push to a removed repo is skipped
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					yield* markRemovedFor(repo, orgId, "7")

					const job: VcsSyncJob = {
						kind: "push",
						provider: "github",
						externalInstallationId: "42",
						externalRepoId: "7",
						branch: "main",
						commits: [commit(SHA_A, 1)],
					}
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job)) // must not fail
					assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
			}

			// A resume that fetched commits but didn't move the watermark below its boundary
			// (e.g. >100 commits sharing one committer-second) would requeue forever. The guard
			// stops + errors instead — distinct from the rate-limit stall cap.
			{
				// a backfill whose watermark fails to advance errors the repo (no requeue)
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					// Resume from untilMs=5000; the page comes back with commits but next.untilMs
					// is NOT below 5000 → no progress past the boundary.
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({ ...backfillJob, untilMs: 5000 }),
					)
					assert.strictEqual(sent.length, 0) // never requeues
					const stored = yield* reposOfInstallation(repo, "42", "all")
					assert.strictEqual(nth(stored, 0).syncStatus, "error")
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							commits: [commit(SHA_A, 1)], // fetched, but…
							commitFetchNext: { untilMs: 5000, retryAfterSeconds: 0, reason: "page-budget" }, // …watermark stuck at 5000
						}),
					),
				)
			}

			// fetchBranches errors are NOT all drained: only repo-unavailable is swallowed
			// (covered above). A transient provider error must propagate so the queue retries.
			{
				// sync-branches propagates a transient VcsProviderError (queue retries)
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					const exit = yield* svc
						.processMessage(
							Schema.encodeSync(VcsSyncJob)({
								kind: "sync-branches",
								provider: "github",
								externalInstallationId: "42",
								externalRepoId: "7",
								owner: "octo",
								name: "repo",
							}),
						)
						.pipe(Effect.exit)
					assert.ok(Exit.isFailure(exit))
					assert.strictEqual(sent.length, 0)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							fetchBranchesError: new VcsProviderError({ message: "upstream", status: 503 }),
						}),
					),
				)
			}
		}),
	)

	// A 451 (DMCA/legal block) never clears on retry. Before this it arrived as a
	// generic VcsProviderError and was retried ~12x per scheduled run, every 12h,
	// for a year. It must drain and be recorded on the repo row instead.
	it.effect("sync-branches drains a VcsRepositoryBlockedError and records it on the repo", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					// Succeeds (no failure → the queue never redelivers) and enqueues nothing.
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "sync-branches",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							owner: "octo",
							name: "repo",
						}),
					)
					assert.strictEqual(sent.length, 0)
					const stored = yield* reposOfInstallation(repo, "42", "all")
					assert.strictEqual(nth(stored, 0).syncStatus, "error")
					assert.ok(Str.includes("Repository access blocked")(nth(stored, 0).lastSyncError ?? ""))
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							fetchBranchesError: new VcsRepositoryBlockedError({
								message: 'List branches failed: 451 {"message":"Repository access blocked"}',
								status: 451,
							}),
						}),
					),
				)
			}

			// A rate-limited branch sync has no resume cursor, so it propagates (the consumer
			// redelivers the whole small job) rather than being silently swallowed.
			{
				// sync-branches propagates a VcsRateLimitedError (not swallowed)
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* upsertReposFor(repo, "42", oneRepo)
					const exit = yield* svc
						.processMessage(
							Schema.encodeSync(VcsSyncJob)({
								kind: "sync-branches",
								provider: "github",
								externalInstallationId: "42",
								externalRepoId: "7",
								owner: "octo",
								name: "repo",
							}),
						)
						.pipe(Effect.exit)
					assert.ok(Exit.isFailure(exit))
					assert.ok(Schema.is(VcsRateLimitedError)(findError(exit)))
					assert.strictEqual(sent.length, 0)
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							fetchBranchesError: new VcsRateLimitedError({
								message: "rate limited",
								retryAfterSeconds: 600,
							}),
						}),
					),
				)
			}

			// A push to the tracked branch when no branch row exists yet must BOTH create the
			// picker row (getOrCreateBranch precedes the tracked check) and store the commits.
			{
				// push to the tracked branch with no branch row creates the row and stores commits
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo) // repo only — no branch rows yet
					const r = yield* repoFor(repo, orgId, "7")
					assert.strictEqual((yield* repo.listBranchesByRepository(r.id)).length, 0)
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "push",
							provider: "github",
							externalInstallationId: "42",
							externalRepoId: "7",
							branch: "main", // the default → tracked
							commits: [commit(SHA_A, 1)],
						}),
					)
					assert.ok(Arr.some(yield* repo.listBranchesByRepository(r.id), (b) => b.name === "main"))
					assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
			}
		}),
	)

	// Reconnecting (the dashboard's "Reconnect" flow re-enqueues "updated" for an
	// existing org's external id, or "created" for a brand-new install) must revive a
	// disconnected row, not leave it gated out. upsertInstallation leaves status
	// untouched on conflict, so the sync engine is what flips it back to active —
	// proving the reconnect actually resumes syncing. Both reactivating reasons share
	// one code path, so they're exercised in a table to keep them honest.
	for (const reason of ["updated", "created"] as const) {
		it.effect(
			`installation-sync '${reason}' reactivates a disconnected installation and re-syncs`,
			() => {
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				return Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* markInstStatusFor(repo, "42", "disconnected")
					yield* svc.processMessage(
						Schema.encodeSync(VcsSyncJob)({
							kind: "installation-sync",
							provider: "github",
							externalInstallationId: "42",
							reason,
						}),
					)
					const inst = yield* repo.resolveInstallation("github", "42")
					assert.ok(Option.isSome(inst))
					assert.strictEqual(inst.value.status, "active") // revived — was disconnected
					// Reactivation runs the full sync: the repo is stored and branch-sync enqueued.
					assert.strictEqual((yield* reposOfInstallation(repo, "42", "all")).length, 1)
					assert.strictEqual(sent.length, 1)
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
			},
		)
	}

	// Queue jobs can be retried or reordered: a status event older than the last applied
	// one is ignored, while a newer one (a real reconnect) still applies.
	const statusJob = (
		reason: "created" | "updated" | "unsuspend" | "suspend" | "deleted",
		eventAt: number,
	) =>
		Schema.encodeSync(VcsSyncJob)({
			kind: "installation-sync",
			provider: "github",
			externalInstallationId: "42",
			reason,
			eventAt,
		})

	for (const [first, second, expected] of [
		[{ reason: "unsuspend", at: 2_000 }, { reason: "suspend", at: 1_000 }, "active"],
		[{ reason: "suspend", at: 2_000 }, { reason: "unsuspend", at: 1_000 }, "suspended"],
	] as const) {
		it.effect(`swapped ${second.reason}/${first.reason} ends in the newer state (${expected})`, () => {
			const testDb = freshDb()
			const sent: Array<VcsSyncJob> = []
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				const repo = yield* VcsRepository
				yield* seedInstallation(repo, asOrgId("org_orch"))
				yield* svc.processMessage(statusJob(first.reason, first.at))
				yield* svc.processMessage(statusJob(second.reason, second.at))
				const inst = yield* repo.resolveInstallation("github", "42")
				assert.ok(Option.isSome(inst))
				assert.strictEqual(inst.value.status, expected)
			}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
		})
	}

	// The gone verdict is dated when its job started, so a reactivation sent while the
	// provider call was in flight is newer and still applies.
	it.effect("a delayed 'gone' verdict does not make a newer reactivation stale", () => {
		const testDb = freshDb()
		const sent: Array<VcsSyncJob> = []
		const reached = makeGate()
		const release = makeGate()
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_orch"))
			yield* seedRepo(repo)
			const running = yield* Effect.forkChild(
				svc.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob)),
			)
			yield* Effect.promise(() => reached.promise)
			yield* TestClock.adjust(Duration.millis(2_000))
			release.resolve()
			yield* Fiber.join(running)
			const gone = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(gone))
			assert.strictEqual(gone.value.status, "disconnected")
			yield* svc.processMessage(statusJob("unsuspend", 1_000))
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "active")
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					onFetchCommits: () => {
						reached.resolve()
						return release.promise
					},
					fetchCommitsError: new VcsInstallationGoneError({ message: "installation gone" }),
				}),
			),
		)
	})

	// Regression: a sync-commits job enqueued for the previously tracked branch
	// (queued, delayed, or a continuation) must never repopulate the wiped commit
	// set or flip the new backfill's status.
	it.effect("drops a sync-commits job whose branch is no longer tracked", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					const r = yield* repoFor(repo, orgId, "7")
					yield* repo.changeTrackedBranch(orgId, r.id, "release")
					// The queued job still names the old tracked branch ("main").
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob))
					assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
					const stored = yield* reposOfInstallation(repo, "42", "all")
					const head = Option.getOrThrow(Arr.head(stored))
					assert.strictEqual(head.syncStatus, "pending") // untouched — not "ready"
				}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, commits: [commit(SHA_A, 1)] })))
			}
			{
				// a retarget landing during the provider fetch invalidates the walk before it writes
				const testDb = freshDb()
				const sent: Array<VcsSyncJob> = []
				yield* Effect.gen(function* () {
					const svc = yield* VcsSyncService
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_orch")
					yield* seedInstallation(repo, orgId)
					yield* seedRepo(repo)
					// The retarget (simulated inside the provider fetch below) wins the race:
					// the stale walk must not write its old-branch commits or mark it ready.
					yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob))
					assert.ok(Option.isNone(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
					const stored = yield* reposOfInstallation(repo, "42", "all")
					const head = Option.getOrThrow(Arr.head(stored))
					assert.notStrictEqual(head.syncStatus, "ready")
				}).pipe(
					Effect.provide(
						orchestratorLayer(testDb, {
							sent,
							commits: [commit(SHA_A, 1)],
							onFetchCommits: () =>
								executeSql(
									testDb,
									`UPDATE vcs_repositories SET tracked_branch = 'release' WHERE external_repo_id = '7'`,
								),
						}),
					),
				)
			}
		}),
	)
})

// The SHA-shape regex lives only in the GitCommitSha brand; these assert that
// validation fires at both the webhook decode boundary and on persistence.
describe("git SHA validation (branded type)", () => {
	it("GitCommitSha accepts mixed-case input and normalizes it to lowercase", () => {
		const decode = decodeGitCommitSha
		// All-uppercase 40-hex is accepted and lowercased.
		assert.strictEqual(decode(Str.repeat(40)("A")), Str.repeat(40)("a"))
		// Mixed case round-trips to its lowercase form (so case never splits a row).
		const mixed = "AbCdEf0123456789aBcDeF0123456789AbCdEf01"
		assert.strictEqual<string>(decode(mixed), Str.toLowerCase(mixed))
		// Non-hex / wrong length are still rejected (after lowercasing).
		assert.throws(() => decode(Str.repeat(40)("Z")))
		assert.throws(() => decode("abc"))
	})

	it.effect("webhook decode rejects a malformed commit SHA with VcsWebhookParseError", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const body = JSON.stringify({
					ref: "refs/heads/main",
					repository: { id: 7, owner: { login: "octo" } },
					installation: { id: 42 },
					after: SHA, // valid head, so the parse failure is specifically the commit id
					commits: [{ id: "not-a-real-sha", message: "x", url: "https://example.com" }],
				})
				const exit = yield* provider
					.webhookToJobs({
						headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
						rawBody: body,
					})
					.pipe(Effect.exit)
				assert.ok(Exit.isFailure(exit))
				assert.ok(Schema.is(VcsWebhookParseError)(findError(exit)))
			}).pipe(Effect.provide(providerLayer()))

			{
				// upsertCommits rejects a malformed SHA with VcsRepoDecodeError
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const repo = yield* VcsRepository
					const orgId = asOrgId("org_sha")
					// Seed an installation + repo so the commit attaches to a real repo entity
					// (the repo service decodes the SHA while building the row).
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
					const exit = yield* upsertCommitsFor(repo, orgId, "7", [
						{
							sha: "ABC", // not 40-char hex (case-insensitive, but still invalid)
							message: "bad",
							authorName: null,
							authorEmail: null,
							authorLogin: null,
							authorAvatarUrl: null,
							authoredAt: null,
							committedAt: 1,
							htmlUrl: "https://example.com",
						},
					]).pipe(Effect.exit)
					assert.ok(Exit.isFailure(exit))
					const error = findError(exit)
					assert.ok(Schema.is(VcsRepoDecodeError)(error))
					// The write-side decode pins the offending column so a row-build failure is
					// distinguishable from a read-side row decode (which carries no column).
					assert.strictEqual(error.column, "sha")
				}).pipe(Effect.provide(repoLayer(testDb)))
			}
		}),
	)
})

// The centralized GitHub fetch detects 429s and decides: ride out short waits
// inline; surface long ones (backfill → partial `next`; repos → VcsRateLimitedError).
describe("GithubProvider rate-limit handling", () => {
	const REPO = { externalRepoId: "7", owner: "octo", name: "repo" }
	const installation = Schema.decodeSync(VcsInstallation)({
		id: randomUUID(),
		orgId: "org_test",
		provider: "github",
		externalInstallationId: "123456",
		accountLogin: "octo",
		accountType: "organization",
		externalAccountId: "1",
		accountAvatarUrl: null,
		repositorySelection: "all",
		status: "active",
		suspendedAt: null,
		ciTracesEnabled: true,
		auditLogEnabled: true,
		auditCategories: {},
		repositoryDiscovery: null,
		installedByUserId: "user_1",
		createdAt: 0,
		updatedAt: 0,
	})

	it.effect("a long rate limit on fetchRepositories raises VcsRateLimitedError", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const exit = yield* provider.fetchRepositories(installation).pipe(Effect.exit)
				assert.ok(Exit.isFailure(exit))
				const error = findError(exit)
				assert.ok(Schema.is(VcsRateLimitedError)(error))
				assert.strictEqual(error.retryAfterSeconds, 600)
			}).pipe(
				// token → repos page 1 (429, retry-after 600 → surfaced, not resumable)
				Effect.provide(stubbedProviderLayer([tokenResponse, () => rateLimited(600)])),
			)

			// Not throttled — the walk voluntarily yields after the per-invocation page
			// budget so one consumer invocation can't approach the Queues 15-min limit.
			// yields a page-budget continuation when the per-invocation page cap is hit
			yield* Effect.gen(function* () {
				// Every page comes back full (100), so the pager never sees a short page and
				// stops only at COMMIT_PAGES_PER_INVOCATION, handing back a continuation
				// instead of walking everything.
				const provider = yield* GithubProvider
				const result = yield* provider.fetchCommits(installation, REPO, {
					sinceMs: 0,
					branch: "main",
				})
				assert.strictEqual(result.commits.length, COMMIT_PAGES_PER_INVOCATION * 100)
				assert.ok(result.next !== undefined)
				assert.strictEqual(result.next?.reason, "page-budget")
				assert.strictEqual(result.next?.retryAfterSeconds, 0) // continue immediately, no wait
			}).pipe(
				// token → full page on every fetch (the last responder repeats for all
				// subsequent pages), so the only stop condition is the page budget.
				Effect.provide(stubbedProviderLayer([tokenResponse, () => commitsResponse(hexShas(100))])),
			)

			// With no `retry-after`, the wait falls back to `x-ratelimit-reset` (epoch seconds).
			// falls back to x-ratelimit-reset (epoch seconds) when retry-after is absent
			yield* Effect.gen(function* () {
				const provider = yield* GithubProvider
				const result = yield* provider.fetchCommits(installation, REPO, {
					sinceMs: 0,
					branch: "main",
				})
				assert.strictEqual(result.commits.length, 0)
				assert.ok(result.next !== undefined)
				assert.strictEqual(result.next?.retryAfterSeconds, 600) // reset is 600s past the epoch clock
			}).pipe(
				Effect.provide(
					stubbedProviderLayer([
						tokenResponse,
						() =>
							new Response("rate limited", {
								status: 429,
								headers: { "x-ratelimit-reset": "600" },
							}),
					]),
				),
			)
		}),
	)
})
