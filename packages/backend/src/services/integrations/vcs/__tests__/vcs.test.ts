import { afterEach, assert, describe, it } from "@effect/vitest"
import { unusedVcsProvider } from "@maple/backend/testing/vcs-provider-test-support"
import { makeGate } from "@maple/backend/testing/gate"
import { nth } from "@maple/backend/testing/nth"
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
	DateTime,
	Array as Arr,
	Clock,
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
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import {
	COMMIT_PAGES_PER_INVOCATION,
	GithubAppClient,
} from "@maple/backend/services/integrations/vcs/vendor/github/GithubAppClient"
import { FetchHttpClient, HttpClient } from "effect/http"
import { GithubProvider } from "@maple/backend/services/integrations/vcs/vendor/github/GithubProvider"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import {
	VcsProviderRegistry,
	type VcsProviderRegistryApi,
} from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import {
	DependencyScanSink,
	PullRequestCommentSink,
	PullRequestChecklistSink,
	PullRequestCiApprovalSink,
	RepoScanSink,
	PullRequestEventSink,
} from "@maple/backend/services/integrations/vcs/PullRequestEventSink"
import { WorkflowEventSink } from "@maple/backend/services/integrations/vcs/WorkflowEventSink"
import { AuditEventSink } from "@maple/backend/services/integrations/vcs/AuditEventSink"
import { Database, type DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { ANY_REPO_SYNC_STATUS, VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { clampQueueDelaySeconds } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { VcsWebhookDedupeService } from "@maple/backend/services/integrations/vcs/VcsWebhookDedupeService"
import {
	BACKFILL_WINDOW_MS,
	MAX_BACKFILL_STALL_RETRIES,
	VcsSyncService,
} from "@maple/backend/services/integrations/vcs/VcsSyncService"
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
	recordingQueueLayer,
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

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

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

	interface CommentOverrides {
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("drops comments that do not mention the reviewer, come from a bot, or are on an issue", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const map = (event: "issue_comment" | "pull_request_review_comment", body: string) =>
				provider.webhookToJobs({
					headers: { "x-github-event": event, "x-hub-signature-256": sign(body) },
					rawBody: body,
				})
			assert.lengthOf(yield* map("issue_comment", commentBody("issue_comment")), 1)
			assert.lengthOf(yield* map("issue_comment", commentBody("issue_comment", { body: "lgtm" })), 0)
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("maps a person ticking a box on the App's review comment to a checklist job", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(providerLayer({ GITHUB_APP_SLUG: "maplelabsapp" }))),
	)

	it.effect("distinguishes a pull request closed without merging", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = pullRequestBody({
				pull_request: { merged: false, merged_at: null, merge_commit_sha: null },
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			const job = nth(jobs, 0)
			assert.strictEqual(job.kind, "pull-request-event")
			if (job.kind !== "pull-request-event") return
			// `closed` covers both outcomes on GitHub; only `merged` separates them,
			// and everything downstream keys off it.
			assert.strictEqual(job.action, "closed")
			assert.strictEqual(job.merged, false)
			assert.strictEqual(job.mergedAtMs, null)
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("skips pull-request actions that change nothing this feature reads", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = pullRequestBody({ action: "labeled" })
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			// Otherwise every label click enqueues a job.
			assert.strictEqual(jobs.length, 0)
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("carries the pull request's text so the issue side can scan it", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = pullRequestBody({
				action: "opened",
				pull_request: { merged: false, merged_at: null, body: "Fixes maple-issue:abc" },
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			const job = nth(jobs, 0)
			if (job.kind !== "pull-request-event") return assert.fail("expected a pull-request job")
			assert.strictEqual(job.body, "Fixes maple-issue:abc")
			assert.strictEqual(job.title, "Fix the checkout crash")
		}).pipe(Effect.provide(providerLayer())),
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

	it.effect("says whether an edit moved the pull request to another base branch", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const baseChangedOn = (overrides: Record<string, unknown>) =>
				Effect.gen(function* () {
					const body = pullRequestBody({
						pull_request: { merged: false, merged_at: null },
						...overrides,
					})
					const jobs = yield* provider.webhookToJobs({
						headers: { "x-github-event": "pull_request", "x-hub-signature-256": sign(body) },
						rawBody: body,
					})
					const job = jobs[0]
					if (job?.kind !== "pull-request-event") return assert.fail("expected a pull-request job")
					return job.baseChanged
				})
			assert.strictEqual(
				yield* baseChangedOn({ action: "edited", changes: { base: { ref: { from: "main" } } } }),
				true,
			)
			assert.strictEqual(
				yield* baseChangedOn({ action: "edited", changes: { title: { from: "Old title" } } }),
				false,
			)
			// Only an edit says anything about the base.
			assert.strictEqual(yield* baseChangedOn({ action: "synchronize" }), undefined)
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("derives a push commit's avatar against its own host (GitHub Enterprise)", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = JSON.stringify({
				ref: "refs/heads/main",
				repository: { id: 7, owner: { login: "octo" } },
				installation: { id: 42 },
				commits: [
					{
						id: SHA,
						message: "enterprise commit",
						timestamp: "2026-01-01T00:00:00Z",
						url: `https://github.acme.com/octo/repo/commit/${SHA}`,
						author: { name: "Octo Cat", email: "octo@x.io", username: "octocat" },
					},
				],
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			const job = nth(jobs, 0)
			if (job.kind !== "push") return assert.fail("expected a push job")
			assert.strictEqual(
				nth(job.commits, 0).authorAvatarUrl,
				"https://github.acme.com/octocat.png?size=64",
			)
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("leaves a push commit's avatar null when the committer has no login", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("rejects an invalid signature with VcsWebhookSignatureError", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const exit = yield* provider
				.webhookToJobs({
					headers: { "x-github-event": "push", "x-hub-signature-256": "sha256=deadbeef" },
					rawBody: pushBody,
				})
				.pipe(Effect.exit)
			assert.ok(Exit.isFailure(exit))
			assert.ok(Schema.is(VcsWebhookSignatureError)(findError(exit)))
		}).pipe(Effect.provide(providerLayer())),
	)

	// Cloudflare Queue caps at 128 KB; a large push splits by byte size, not commit count.
	it.effect("splits a large push into multiple jobs that each stay under the 128 KB queue cap", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(providerLayer())),
	)

	// Force-push rewrote history: payload unreliable, so the provider discards it and
	// emits a single marker job. The orchestrator re-walks instead of trusting the payload.
	it.effect("a forced push emits a single empty marker job (no commits, no split)", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const shas = hexShas(400)
			const message = Str.repeat(1024)("x") // ~1 KB messages ⇒ several jobs
			const body = JSON.stringify({
				ref: "refs/heads/main",
				repository: { id: 7, owner: { login: "octo" } },
				installation: { id: 42 },
				forced: true,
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
			assert.strictEqual(jobs.length, 1)
			const job = nth(jobs, 0)
			assert.strictEqual(job.kind, "push")
			if (job.kind !== "push") return
			assert.strictEqual(job.forced, true)
			assert.deepStrictEqual(job.commits, []) // payload discarded; the orchestrator re-walks
			assert.strictEqual(job.branch, "main")
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("maps an installation 'created' event to an installation-sync job", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = JSON.stringify({ action: "created", installation: { id: 99 } })
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "installation", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			assert.strictEqual(jobs.length, 1)
			const job = nth(jobs, 0)
			assert.strictEqual(job.kind, "installation-sync")
			if (job.kind !== "installation-sync") return
			assert.strictEqual(job.reason, "created")
			assert.strictEqual(job.externalInstallationId, "99")
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("adds an audit-event job for a delivery the audit log keeps, beside its own jobs", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("maps a branch 'create' event to a branch-event created job", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = JSON.stringify({
				ref: "feature/x",
				ref_type: "branch",
				repository: { id: 7 },
				installation: { id: 42 },
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "create", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			assert.strictEqual(jobs.length, 1)
			const job = nth(jobs, 0)
			assert.strictEqual(job.kind, "branch-event")
			if (job.kind !== "branch-event") return
			assert.strictEqual(job.action, "created")
			assert.strictEqual(job.branch, "feature/x")
			assert.strictEqual(job.externalRepoId, "7")
			assert.strictEqual(job.externalInstallationId, "42")
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("maps a branch 'delete' event to a branch-event deleted job", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("ignores a tag create/delete (ref_type=tag)", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(providerLayer())),
	)

	// installation events: every recognized action maps to its sync reason; an
	// unrecognized action is ignored (no job). The "created" case is covered above.
	it.effect("maps installation lifecycle actions to their sync reasons (ignoring unknown ones)", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("maps installation_repositories added/removed to repositories_added/removed jobs", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect(
		"re-lists repositories when one is made public or private, and ignores other repository actions",
		() =>
			Effect.gen(function* () {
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
			}).pipe(Effect.provide(providerLayer())),
	)

	// Signature is the security boundary; each rejection reason is a distinct branch.
	// A missing header must be rejected BEFORE any HMAC compute (the existing
	// invalid-signature test only covers the `mismatch` branch).
	it.effect("rejects a missing x-hub-signature-256 header with VcsWebhookSignatureError", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const exit = yield* provider
				.webhookToJobs({ headers: { "x-github-event": "push" }, rawBody: pushBody })
				.pipe(Effect.exit)
			assert.ok(Exit.isFailure(exit))
			assert.ok(Schema.is(VcsWebhookSignatureError)(findError(exit)))
		}).pipe(Effect.provide(providerLayer())),
	)

	// A header without the `sha256=` prefix is malformed — a separate branch from a
	// well-formed-but-wrong signature.
	it.effect("rejects a malformed (prefix-less) signature header with VcsWebhookSignatureError", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const exit = yield* provider
				.webhookToJobs({
					headers: { "x-github-event": "push", "x-hub-signature-256": "deadbeef" },
					rawBody: pushBody,
				})
				.pipe(Effect.exit)
			assert.ok(Exit.isFailure(exit))
			assert.ok(Schema.is(VcsWebhookSignatureError)(findError(exit)))
		}).pipe(Effect.provide(providerLayer())),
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

	// A push to a non-branch ref (e.g. a tag push) carries no branch — it must be
	// dropped, not sliced into a garbage branch name.
	it.effect("ignores a push to a non-branch ref (refs/tags/…)", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = JSON.stringify({
				ref: "refs/tags/v1.0.0",
				repository: { id: 7, owner: { login: "octo" } },
				installation: { id: 42 },
				after: SHA,
				commits: [
					{
						id: SHA,
						message: "tagged",
						timestamp: "2026-01-01T00:00:00Z",
						url: `https://github.com/octo/repo/commit/${SHA}`,
						author: { name: "Octo", email: "o@x.io", username: "octo" },
					},
				],
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			assert.strictEqual(jobs.length, 0)
		}).pipe(Effect.provide(providerLayer())),
	)

	// A branch-pointer move with no new commits (non-forced) emits no job — the split
	// loop must never enqueue an empty-commit push.
	it.effect("emits no job for a non-forced push with an empty commit list", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = JSON.stringify({
				ref: "refs/heads/main",
				repository: { id: 7, owner: { login: "octo" } },
				installation: { id: 42 },
				after: SHA,
				commits: [],
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			assert.strictEqual(jobs.length, 0)
		}).pipe(Effect.provide(providerLayer())),
	)

	// Only the `refs/heads/` prefix is stripped — a branch name with slashes survives
	// intact (guards against a "strip all heads/" regression).
	it.effect("preserves slashes in a branch name when stripping refs/heads/", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = JSON.stringify({
				ref: "refs/heads/feature/a/b",
				repository: { id: 7, owner: { login: "octo" } },
				installation: { id: 42 },
				after: SHA,
				commits: [
					{
						id: SHA,
						message: "m",
						timestamp: "2026-01-01T00:00:00Z",
						url: `https://github.com/octo/repo/commit/${SHA}`,
						author: { name: "Octo", email: "o@x.io", username: "octo" },
					},
				],
			})
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "push", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			assert.strictEqual(jobs.length, 1)
			const job = nth(jobs, 0)
			if (job.kind !== "push") return
			assert.strictEqual(job.branch, "feature/a/b")
		}).pipe(Effect.provide(providerLayer())),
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

	it.effect("maps a completed workflow run to a workflow-run job", () =>
		Effect.gen(function* () {
			const jobs = yield* mapWorkflow("workflow_run", workflowRunBody())
			assert.strictEqual(jobs.length, 1)
			const job = nth(jobs, 0)
			assert.strictEqual(job.kind, "workflow-run")
			if (job.kind !== "workflow-run") return
			assert.strictEqual(job.runId, "9001")
			assert.strictEqual(job.runAttempt, 2)
			assert.strictEqual(job.workflowName, "CI")
			assert.strictEqual(job.conclusion, "failure")
			assert.deepStrictEqual(job.pullRequestNumbers, [612])
			assert.strictEqual(job.startedAtMs, Date.parse("2026-01-01T00:00:05Z"))
			assert.strictEqual(job.completedAtMs, Date.parse("2026-01-01T00:05:00Z"))
		}).pipe(Effect.provide(providerLayer())),
	)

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

	it.effect("gives a job skipped before reaching a runner a zero-length span at completion", () =>
		Effect.gen(function* () {
			const jobs = yield* mapWorkflow(
				"workflow_job",
				workflowJobBody("completed", { conclusion: "skipped", started_at: null, steps: [] }),
			)
			const job = nth(jobs, 0)
			if (job.kind !== "workflow-job") return assert.fail(`unexpected ${job.kind}`)
			assert.strictEqual(job.startedAtMs, job.completedAtMs)
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("skips workflow events that have not finished", () =>
		Effect.gen(function* () {
			assert.lengthOf(yield* mapWorkflow("workflow_job", workflowJobBody("in_progress")), 0)
			assert.lengthOf(yield* mapWorkflow("workflow_job", workflowJobBody("queued")), 0)
			const requested = { ...JSON.parse(workflowRunBody()), action: "requested" }
			assert.lengthOf(yield* mapWorkflow("workflow_run", JSON.stringify(requested)), 0)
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("finds no approval in a run the author started, a held run, or a bot's re-run", () =>
		Effect.gen(function* () {
			const kinds = (body: string) =>
				mapWorkflow("workflow_run", body).pipe(Effect.map((jobs) => Arr.map(jobs, (job) => job.kind)))
			assert.deepStrictEqual(
				yield* kinds(
					approvedForkRun("in_progress", { triggering_actor: { login: "OctoCat", type: "User" } }),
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("keeps a workflow job under the queue's message cap with many steps", () =>
		Effect.gen(function* () {
			const steps = Array.from({ length: 1000 }, (_, n) => ({
				number: n + 1,
				name: `Step ${n + 1} ${Str.repeat(2000)("x")}`,
				conclusion: "success",
				started_at: "2026-01-01T00:00:40Z",
				completed_at: "2026-01-01T00:00:41Z",
			}))
			const jobs = yield* mapWorkflow("workflow_job", workflowJobBody("completed", { steps }))
			const wireBytes = Buffer.byteLength(JSON.stringify(Schema.encodeSync(VcsSyncJob)(nth(jobs, 0))))
			assert.isBelow(wireBytes, 128 * 1024)
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("accepts an unhandled event (ping) as a no-op", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const body = JSON.stringify({ zen: "Keep it simple", hook_id: 1 })
			const jobs = yield* provider.webhookToJobs({
				headers: { "x-github-event": "ping", "x-hub-signature-256": sign(body) },
				rawBody: body,
			})
			assert.strictEqual(jobs.length, 0)
		}).pipe(Effect.provide(providerLayer())),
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

describe("GithubProvider.fetchBranches", () => {
	it.effect("lists branch names + heads and reports not-truncated", () =>
		Effect.gen(function* () {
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
		),
	)

	// A DMCA takedown answers 451 with a `block` body. It never clears on retry, so
	// the provider must classify it as terminal rather than as a generic (retryable)
	// VcsProviderError — the classification the year-long retry loop hinged on.
	it.effect("classifies a 451 legal block as a terminal VcsRepositoryBlockedError", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const installation = BRANCH_INSTALLATION
			const error = yield* Effect.flip(
				provider.fetchBranches(installation, {
					externalRepoId: "7",
					owner: "octo",
					name: "repo",
				}),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/VcsRepositoryBlockedError")
		}).pipe(
			Effect.provide(
				stubbedProviderLayer([
					tokenResponse,
					() =>
						jsonResponse(
							{ message: "Repository access blocked", block: { reason: "dmca" } },
							{ status: 451 },
						),
				]),
			),
		),
	)

	// The same block body also arrives as a 403. A plain 403 (permissions) stays
	// retryable — the body, not the status, is what makes it terminal.
	it.effect("classifies a 403 carrying a block body as terminal, a plain 403 as transient", () =>
		Effect.gen(function* () {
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
		),
	)
})

describe("VcsRepository", () => {
	it.effect("branches: upsert list, tracked-branch change wipes commits, reconcile, delete", () => {
		const testDb = createTestDb(trackedDbs)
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

	it.effect("upserts + reads an installation and commits (validated)", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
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
			const dupCount = yield* upsertCommitsFor(repo, orgId, "7", [pushed("first"), pushed("second")])
			assert.strictEqual(dupCount, 1)
			const updated = yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA))
			assert.strictEqual(Option.getOrThrow(updated).message, "second")
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	it.effect("raises VcsRepoDecodeError when a row has an invalid enum", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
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
					[randomUUID(), "org_x", "github", "55", "octo", "team", "1", "all", "active", "user_1"],
				),
			)
			const exit = yield* repo.resolveInstallation("github", "55").pipe(Effect.exit)
			assert.ok(Exit.isFailure(exit))
			assert.ok(Schema.is(VcsRepoDecodeError)(findError(exit)))
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	it.effect(
		"a status transition that loses the race to a concurrent writer decides again on the new row",
		() => {
			const testDb = createTestDb(trackedDbs)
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
			const testDb = createTestDb(trackedDbs)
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

	// Regression: a queue worker resolved its installation/repo, waited on GitHub,
	// and raced a purge — its late writes used to recreate rows under a deleted
	// parent, and a purged private commit stayed queryable by (org, sha). With no
	// FK (house style), the repo layer must make the stale write a silent no-op
	// and shield the (org, sha) reads from any orphan.
	it.effect("stale snapshots cannot resurrect purged data, and orphans are unreadable", () => {
		const testDb = createTestDb(trackedDbs)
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
			assert.strictEqual(yield* repo.upsertCommits(r, [commitFixture]), 1)

			// Purge the repo, then replay the writes of a worker still holding `r`:
			// every one must be a no-op, not a resurrection.
			assert.ok(yield* repo.purgeRepository(orgId, r.id))
			assert.strictEqual(yield* repo.upsertCommits(r, [commitFixture]), 0)
			yield* repo.upsertBranches(r, [{ name: "main", headSha: null }])
			assert.strictEqual(yield* countRows("vcs_commits"), 0)
			assert.strictEqual(yield* countRows("vcs_repository_branches"), 0)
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
	it.effect("re-upserting a repo refreshes metadata + reactivates it but preserves trackedBranch", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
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
				repoFixture({ name: "repo-renamed", fullName: "octo/repo-renamed", isPrivate: false }),
			])

			const all = yield* reposOfInstallation(repo, "42", "all")
			assert.strictEqual(all.length, 1) // updated in place, never duplicated
			const updated = yield* repoFor(repo, orgId, "7")
			assert.strictEqual(updated.status, "active") // soft-removal cleared
			assert.strictEqual(updated.name, "repo-renamed") // metadata refreshed
			assert.strictEqual(updated.isPrivate, false)
			assert.strictEqual(updated.trackedBranch, "feature") // the user's choice survives
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	// findCommitBySha is org-scoped: the same SHA legitimately exists in two orgs
	// (the unique key is (repositoryId, sha), not org-global). Each org must resolve
	// only its own row — a missing org filter would leak another tenant's commit.
	it.effect("findCommitBySha is org-scoped — the same SHA in two orgs never crosses over", () => {
		const testDb = createTestDb(trackedDbs)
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
		return Effect.gen(function* () {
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
	})

	// changeTrackedBranch org-scopes BOTH the update and the commit-wipe. Calling it
	// with a foreign orgId for a real repo id must be a complete no-op — neither
	// retargeting the branch nor deleting that repo's commits (the over-delete guard
	// the inline comment warns about).
	it.effect("changeTrackedBranch with a foreign orgId neither retargets nor wipes commits", () => {
		const testDb = createTestDb(trackedDbs)
		const SHA_X = Str.repeat(40)("a")
		return Effect.gen(function* () {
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
	})

	// "active" filters out provider-removed repos; "all" includes them.
	it.effect("listRepositoriesByInstallation 'active' excludes removed repos that 'all' includes", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_scope")
			yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
			yield* upsertReposFor(repo, "42", [
				repoFixture({ externalRepoId: "7", fullName: "octo/a", name: "a" }),
				repoFixture({ externalRepoId: "8", fullName: "octo/b", name: "b" }),
			])
			yield* markRemovedFor(repo, orgId, "8")

			const inst = yield* installationFor(repo, "42")
			const active = yield* repo.listRepositoriesByInstallation(inst.id, "active")
			const all = yield* repo.listRepositoriesByInstallation(inst.id, "all")
			assert.deepStrictEqual(
				Arr.map(active, (r) => r.externalRepoId),
				["7"],
			)
			assert.deepStrictEqual(Arr.map(all, (r) => r.externalRepoId).sort(), ["7", "8"])
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	it.effect(
		"listActiveRepositoriesByOrg reads every installation's active repos, only the org's own",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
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
		},
	)

	it.effect("reports repository syncs and installation status on the installation's source", () => {
		const testDb = createTestDb(trackedDbs)
		const sourceState = Effect.promise(() =>
			queryFirstRow<{
				last_poll_ok_at: Date | null
				last_poll_error: string | null
				disconnected_at: Date | null
				poll_resources: { total: number; unhealthy: number } | null
			}>(
				testDb,
				`SELECT s.last_poll_ok_at, s.last_poll_error, s.disconnected_at, s.poll_resources
				 FROM vcs_installations i JOIN sources s ON s.id = i.source_id
				 WHERE i.external_installation_id = '42'`,
			),
		).pipe(Effect.map((row) => row!))
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_health")
			yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
			yield* upsertReposFor(repo, "42", [
				repoFixture({ externalRepoId: "7", fullName: "octo/a", name: "a" }),
				repoFixture({ externalRepoId: "8", fullName: "octo/b", name: "b" }),
			])
			const a = yield* repoFor(repo, orgId, "7")
			const b = yield* repoFor(repo, orgId, "8")

			yield* repo.updateRepoSyncStatus(a.id, {
				status: "ready",
				from: ANY_REPO_SYNC_STATUS,
				syncedAt: 1,
			})
			const ok = yield* sourceState
			assert.isNotNull(ok.last_poll_ok_at)
			assert.isNull(ok.last_poll_error)
			assert.deepStrictEqual(ok.poll_resources, { total: 2, unhealthy: 0 })

			yield* repo.markRepoSyncError(b.id, "upstream unavailable", ANY_REPO_SYNC_STATUS)
			const failed = yield* sourceState
			assert.strictEqual(failed.last_poll_error, "octo/b: upstream unavailable")
			assert.deepStrictEqual(failed.poll_resources, { total: 2, unhealthy: 1 })

			// A suspension disconnects the source; reactivating reconnects it at once with its
			// repositories' health, so the still-failing repo keeps it failing.
			yield* markInstStatusFor(repo, "42", "suspended")
			assert.isNotNull((yield* sourceState).disconnected_at)
			yield* markInstStatusFor(repo, "42", "active")
			const recovered = yield* sourceState
			assert.isNull(recovered.disconnected_at)
			assert.strictEqual(recovered.last_poll_error, "octo/b: upstream unavailable")
			assert.deepStrictEqual(recovered.poll_resources, { total: 2, unhealthy: 1 })
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	it.effect("an overlapping sync cannot regress a settled repo or write a removed one", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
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
			yield* repo.updateRepoSyncStatus(a.id, { status: "backfilling", from: ANY_REPO_SYNC_STATUS })
			yield* repo.updateRepoSyncStatus(a.id, { status: "ready", from: ["backfilling"], syncedAt: 5 })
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
	})

	// A SHA persisted in any case is normalized to lowercase (the GitCommitSha decode
	// lowercases on the write path), so an uppercase push and a lowercase lookup never
	// split into two rows.
	it.effect("upsertCommits lowercases the SHA so a lowercase lookup finds an uppercased commit", () => {
		const testDb = createTestDb(trackedDbs)
		const UPPER = Str.repeat(40)("A")
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_lower")
			yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
			yield* upsertReposFor(repo, "42", [repoFixture()])
			yield* upsertCommitsFor(repo, orgId, "7", [
				{
					sha: UPPER,
					message: "m",
					authorName: null,
					authorEmail: null,
					authorLogin: null,
					authorAvatarUrl: null,
					authoredAt: null,
					committedAt: 1,
					htmlUrl: `https://github.com/o/r/commit/${UPPER}`,
				},
			])
			// Stored lowercased → found by the lowercase form.
			assert.ok(
				Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(Str.repeat(40)("a")))),
			)
		}).pipe(Effect.provide(repoLayer(testDb)))
	})

	// Empty-input upserts are explicit early-out no-ops (not a malformed empty INSERT).
	it.effect(
		"empty upserts are no-ops: upsertCommits([]) returns 0, upsertBranches([]) does nothing",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const repo = yield* VcsRepository
				const orgId = asOrgId("org_empty")
				yield* repo.upsertInstallation({ orgId, ...installationSeed("42", "100") })
				yield* upsertReposFor(repo, "42", [repoFixture()])
				const r = yield* repoFor(repo, orgId, "7")
				const count = yield* repo.upsertCommits(r, [])
				assert.strictEqual(count, 0)
				yield* repo.upsertBranches(r, [])
				assert.strictEqual((yield* repo.listBranchesByRepository(r.id)).length, 0)
			}).pipe(Effect.provide(repoLayer(testDb)))
		},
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
				opts.fetchBranchesError
					? Effect.fail(opts.fetchBranchesError)
					: Effect.succeed({
							branches: opts.branches ?? [],
							truncated: opts.branchesTruncated ?? false,
						}),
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
		const queue = recordingQueueLayer(
			opts.sent,
			opts.sentDelays === undefined ? {} : { sentDelays: opts.sentDelays },
		)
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

	it.effect("sync-branches reconciles branches and backfills only the single tracked branch", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* upsertReposFor(repo, "42", oneRepo)
			const r = yield* repoFor(repo, orgId, "7")
			assert.strictEqual(r.trackedBranch, "main")
			// Pre-seed a local "stale" branch (absent upstream) plus "release" (present upstream).
			yield* repo.upsertBranches(r, [
				{ name: "release", headSha: null },
				{ name: "stale", headSha: null },
			])

			const job: VcsSyncJob = {
				kind: "sync-branches",
				provider: "github",
				externalInstallationId: "42",
				externalRepoId: "7",
				owner: "octo",
				name: "repo",
			}
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))

			// Remote = {main, release}: "stale" reconciled away, "main" added.
			const names = Arr.map(yield* repo.listBranchesByRepository(r.id), (b) => b.name).sort()
			assert.deepStrictEqual(names, ["main", "release"])
			// Exactly one commit-sync, for the single tracked branch (the default "main").
			const synced = Arr.map(
				Arr.filter(sent, (j) => j.kind === "sync-commits"),
				(j) => (j.kind === "sync-commits" ? j.branch : ""),
			)
			assert.deepStrictEqual(synced, ["main"])
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					branches: [
						{ name: "main", headSha: null },
						{ name: "release", headSha: null },
					],
				}),
			),
		)
	})

	it.effect("routes review jobs to the installed sinks for the owning org without a synced repo", () => {
		const testDb = createTestDb(trackedDbs)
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
		const testDb = createTestDb(trackedDbs)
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
		const testDb = createTestDb(trackedDbs)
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

	it.effect("releases an exhausted audit event's replay keys so GitHub can redeliver it", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const dedupe = yield* VcsWebhookDedupeService
			const delivery = { deliveryId: "delivery-exhausted", rawBody: '{"action":"member_added"}' }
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
	})

	it.effect("writes audit events under the installation's org, also once it is disconnected", () => {
		const testDb = createTestDb(trackedDbs)
		const forwardedAudit: Array<{ orgId: string; action: string }> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_audit")
			yield* seedInstallation(repo, orgId)
			yield* svc.processMessage(
				Schema.encodeSync(VcsSyncJob)(auditJob("42", "organization.member_added")),
			)
			// The removal is itself the event: a disconnected installation still records it.
			yield* markInstStatusFor(repo, "42", "disconnected")
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(auditJob("42", "installation.deleted")))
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
	})

	it.effect("forwards an audit event only when the org collects its category", () => {
		const testDb = createTestDb(trackedDbs)
		const forwardedAudit: Array<{ orgId: string; action: string }> = []
		return Effect.gen(function* () {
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
			const saved = yield* repo.setAuditCategories(orgId, installation.value.id, { refCreations: true })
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
	})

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
				const testDb = createTestDb(trackedDbs)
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

		it.effect("writes each repository's refused pushes and reads on from where it stopped", () => {
			const testDb = createTestDb(trackedDbs)
			const forwardedAudit: Array<{ orgId: string; action: string }> = []
			const refusedPushReads: Array<{ repo: string; sinceMs: number }> = []
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				const repo = yield* VcsRepository
				const orgId = asOrgId("org_rule_suites")
				const installation = yield* seedInstallation(repo, orgId)
				yield* repo.upsertRepositories(installation, [
					repoNamed("api", "7"),
					repoNamed("locked", "8"),
					{ ...repoNamed("old", "9"), isArchived: true },
				])
				const scan = svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
				yield* scan
				yield* scan
				assert.deepStrictEqual(forwardedAudit, [
					{ orgId, action: "rule_suite.failed" },
					{ orgId, action: "rule_suite.failed" },
				])
				const firstRead = -60 * 60 * 1000
				// The archived repository is never read; the one GitHub refused keeps its first window.
				assert.deepStrictEqual(
					Arr.sort(
						Arr.map(refusedPushReads, (read) => `${read.repo}@${read.sinceMs}`),
						Str.Order,
					),
					Arr.sort(
						[
							`api@${firstRead}`,
							`api@${REFUSED_AT}`,
							`locked@${firstRead}`,
							`locked@${firstRead}`,
						],
						Str.Order,
					),
				)

				// An org that stops collecting refused pushes is not read at all.
				yield* repo.setAuditCategories(orgId, installation.id, { refusedPushes: false })
				yield* scan
				assert.strictEqual(refusedPushReads.length, 4)
			}).pipe(
				Effect.provide(
					orchestratorLayer(testDb, { sent: [], forwardedAudit, refusedPushes, refusedPushReads }),
				),
			)
		})

		it.effect("turned off and on again, reads only from when it was turned back on", () => {
			const testDb = createTestDb(trackedDbs)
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

		it.effect("skips an installation that never granted rule insights", () => {
			const testDb = createTestDb(trackedDbs)
			const refusedPushReads: Array<{ repo: string; sinceMs: number }> = []
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				const repo = yield* VcsRepository
				const installation = yield* seedInstallation(repo, asOrgId("org_rule_suites_denied"))
				yield* repo.upsertRepositories(installation, [repoNamed("api", "7")])
				yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
				assert.deepStrictEqual(refusedPushReads, [])
			}).pipe(
				Effect.provide(
					orchestratorLayer(testDb, {
						sent: [],
						forwardedAudit: [],
						refusedPushReads,
						ruleSuitesReadable: false,
					}),
				),
			)
		})

		it.effect("retries the batch once GitHub allows it, keeping what the other repositories read", () => {
			const testDb = createTestDb(trackedDbs)
			const sent: Array<VcsSyncJob> = []
			const sentDelays: Array<number | undefined> = []
			const refusedPushReads: Array<{ repo: string; sinceMs: number }> = []
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				const repo = yield* VcsRepository
				const installation = yield* seedInstallation(repo, asOrgId("org_rule_suites_limited"))
				yield* repo.upsertRepositories(installation, [repoNamed("api", "7"), repoNamed("busy", "8")])
				yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
				assert.deepStrictEqual(sent, [scanJob])
				assert.deepStrictEqual(sentDelays, [120])
				// The retry reads `api` on from its cursor.
				yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(scanJob))
				assert.isTrue(
					Arr.some(refusedPushReads, (read) => read.repo === "api" && read.sinceMs === REFUSED_AT),
				)
			}).pipe(
				Effect.provide(
					orchestratorLayer(testDb, {
						sent,
						sentDelays,
						forwardedAudit: [],
						refusedPushReads,
						refusedPushes: (name) =>
							name === "busy"
								? Effect.fail(
										new VcsRateLimitedError({
											message: "secondary limit",
											retryAfterSeconds: 120,
										}),
									)
								: refusedPushes(name),
					}),
				),
			)
		})

		it.effect(
			"after a failed write, reads on from just before the first refusal it did not write",
			() => {
				const testDb = createTestDb(trackedDbs)
				const forwardedAudit: Array<{ orgId: string; action: string }> = []
				const refusedPushReads: Array<{ repo: string; sinceMs: number }> = []
				const second = {
					...refusal,
					providerEventId: "rule-suite-12",
					occurredAtMs: REFUSED_AT + 60_000,
				}
				return Effect.gen(function* () {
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
			},
		)

		it.effect(
			"hands the repositories past one batch to a follow-up scan, after the last one read",
			() => {
				const testDb = createTestDb(trackedDbs)
				const sent: Array<VcsSyncJob> = []
				return Effect.gen(function* () {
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
			},
		)
	})

	it.effect("holds an audit event for an installation a connect has not stored yet, then gives up", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		const sentDelays: Array<number | undefined> = []
		const forwardedAudit: Array<{ orgId: string; action: string }> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(auditJob("42", "installation.created")))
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
	})

	it.effect("fails an audit event whose write failed, so the queue retries it", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_audit_fail"))
			const exit = yield* Effect.exit(
				svc.processMessage(Schema.encodeSync(VcsSyncJob)(auditJob("42", "repository.deleted"))),
			)
			assert.ok(Schema.is(AuditTrailPersistenceError)(findError(exit)))
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, { sent: [], forwardedAudit: [], auditWriteFails: true }),
			),
		)
	})

	it.effect("forwards a failed CI job with the annotations that say why, a passed one without", () => {
		const testDb = createTestDb(trackedDbs)
		const forwardedWorkflows: Array<{ orgId: string; kind: string; runId: string }> = []
		const forwardedAnnotations: Array<ReadonlyArray<WorkflowJobAnnotation>> = []
		const annotation: WorkflowJobAnnotation = {
			level: "failure",
			message: "expected 2 to be 3",
			title: "src/math.test.ts > adds",
			path: "src/math.test.ts",
			startLine: 12,
		}
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_ci"))
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42", "failure")))
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42")))
			assert.deepStrictEqual(forwardedAnnotations, [[annotation], []])
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent: [],
					forwardedWorkflows,
					forwardedAnnotations,
					workflowAnnotations: [annotation],
				}),
			),
		)
	})

	it.effect("forwards a job's log alongside its traces, and neither once CI traces is off", () => {
		const testDb = createTestDb(trackedDbs)
		const forwardedLogs: Array<{ orgId: string; jobId: string; lines: ReadonlyArray<string> }> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_ci")
			yield* seedInstallation(repo, orgId)
			const installation = yield* repo.resolveInstallation("github", "42")
			if (Option.isNone(installation)) return assert.fail("installation not seeded")
			const job = Schema.encodeSync(VcsSyncJob)(workflowJob("42"))

			yield* svc.processMessage(job)
			assert.deepStrictEqual(forwardedLogs, [{ orgId, jobId: "555", lines: ["first", "second"] }])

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
	})

	it.effect(
		"skips the log of an installation that has not granted access to it, keeping the traces",
		() => {
			const testDb = createTestDb(trackedDbs)
			const forwardedWorkflows: Array<{ orgId: string; kind: string; runId: string }> = []
			const forwardedLogs: Array<{ orgId: string; jobId: string; lines: ReadonlyArray<string> }> = []
			const workflowLogRequests: Array<string> = []
			return Effect.gen(function* () {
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
		},
	)

	it.effect("lets go of a job's log that outlasts its budget, so the rest of the batch moves on", () => {
		const testDb = createTestDb(trackedDbs)
		const forwardedLogs: Array<{ orgId: string; jobId: string; lines: ReadonlyArray<string> }> = []
		const asked = Deferred.makeUnsafe<void>()
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_ci")
			yield* seedInstallation(repo, orgId)
			const processing = yield* Effect.forkChild(
				svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42"))),
			)
			yield* Deferred.await(asked)
			yield* TestClock.adjust(Duration.seconds(31))
			const exit = yield* Fiber.await(processing)
			assert.isTrue(Exit.isSuccess(exit))
			assert.lengthOf(forwardedLogs, 0)
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent: [],
					forwardedWorkflows: [],
					forwardedLogs,
					workflowLogHang: asked,
				}),
			),
		)
	})

	it.effect(
		"bounds a stalled permission check by the log budget, so the next job in the batch runs",
		() => {
			const testDb = createTestDb(trackedDbs)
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

	it.effect("still forwards a failed CI job when its annotations cannot be read", () => {
		const testDb = createTestDb(trackedDbs)
		const forwardedWorkflows: Array<{ orgId: string; kind: string; runId: string }> = []
		const forwardedAnnotations: Array<ReadonlyArray<WorkflowJobAnnotation>> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_ci"))
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(workflowJob("42", "failure")))
			assert.strictEqual(forwardedWorkflows.length, 1)
			assert.deepStrictEqual(forwardedAnnotations, [[]])
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent: [],
					forwardedWorkflows,
					forwardedAnnotations,
					workflowAnnotationsError: new VcsProviderError({ message: "GitHub is down" }),
				}),
			),
		)
	})

	it.effect("forwards a failed CI job without annotations once their read runs out of time", () => {
		const testDb = createTestDb(trackedDbs)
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

	it.effect("drops a pull-request event for an installation it does not know", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		const forwardedPullRequests: Array<{ orgId: string; job: PullRequestEventJob }> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const job: VcsSyncJob = {
				kind: "pull-request-event",
				provider: "github",
				externalInstallationId: "does-not-exist",
				externalRepoId: "7",
				repoFullName: "octo/repo",
				number: 613,
				action: "closed",
				url: "https://github.com/octo/repo/pull/613",
				title: null,
				body: null,
				authorLogin: null,
				merged: true,
				mergeCommitSha: null,
				mergedAtMs: null,
			}
			// No org to attribute it to, so forwarding it would mean guessing a
			// tenant. Succeeds rather than failing so the queue does not retry.
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))
			assert.strictEqual(forwardedPullRequests.length, 0)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, forwardedPullRequests })))
	})

	it.effect("sync-branches keeps local branches when the provider listing was truncated", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	it.effect("sync-branches drains a repo-unavailable fetch without failing or enqueuing", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* upsertReposFor(repo, "42", oneRepo)
			const r = yield* repoFor(repo, orgId, "7")
			// A branch that WOULD be re-listed if the sync ran to completion.
			yield* repo.upsertBranches(r, [{ name: "release", headSha: null }])

			const job: VcsSyncJob = {
				kind: "sync-branches",
				provider: "github",
				externalInstallationId: "42",
				externalRepoId: "7",
				owner: "octo",
				name: "repo",
			}
			// fetchBranches fails repo-unavailable: the handler logs + drains, so
			// processMessage succeeds (no queue-retry storm). Reaching the assertions
			// below at all proves the error did not propagate.
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))

			// Nothing reconciled and no backfill enqueued — the tracked branch is intact.
			assert.strictEqual(sent.length, 0)
			const names = Arr.map(yield* repo.listBranchesByRepository(r.id), (b) => b.name).sort()
			assert.deepStrictEqual(names, ["release"])
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					fetchBranchesError: new VcsRepoUnavailableError({ message: "repo gone" }),
				}),
			),
		)
	})

	it.effect("branch-event creates then deletes a branch (no queue work), keeping commits", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
			assert.ok(Arr.some(yield* repo.listBranchesByRepository(r.id), (b) => b.name === "feature/x"))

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
			assert.ok(!Arr.some(yield* repo.listBranchesByRepository(r.id), (b) => b.name === "feature/x"))
			assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
			assert.strictEqual(sent.length, 0) // branch events make no GitHub/queue calls
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
	})

	it.effect("deleting the tracked branch falls back to the default: wipes commits + resyncs", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	it.effect("sync-branches retargets to the default when the tracked branch vanished upstream", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	it.effect("a forced push to the default branch enqueues a reconciling backfill", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	it.effect("with the scanner bound, a push to the tracked branch enqueues a scan of its head", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_orch"))
			yield* upsertReposFor(repo, "42", oneRepo)
			const push = (branch: string) =>
				svc.processMessage(
					Schema.encodeSync(VcsSyncJob)({
						kind: "push",
						provider: "github",
						externalInstallationId: "42",
						externalRepoId: "7",
						branch,
						commits: [commit(SHA_A, 1)],
					}),
				)
			yield* push("feature/x")
			yield* push("main")
			assert.deepStrictEqual(
				Arr.filter(sent, (job) => job.kind === "dependency-scan"),
				[
					{
						kind: "dependency-scan",
						provider: "github",
						externalInstallationId: "42",
						externalRepoId: "7",
						trigger: "push",
					},
				],
			)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo, scanRequests: [] })))
	})

	it.effect("a push to the tracked branch queues a repository scan beside the dependency scan", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_orch"))
			yield* upsertReposFor(repo, "42", oneRepo)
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
			assert.deepStrictEqual(
				Arr.map(
					Arr.filter(sent, (job) => job.kind === "dependency-scan" || job.kind === "repo-scan"),
					(job) => job.kind,
				),
				["dependency-scan", "repo-scan"],
			)
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, { sent, repos: oneRepo, scanRequests: [], repoScanRequests: [] }),
			),
		)
	})

	it.effect("hands a repo-scan job to the repository scanner, and queues none without one", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		const repoScanRequests: Array<{ repository: string; trigger: string }> = []
		return Effect.gen(function* () {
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
	})

	it.effect("without the scanner bound, a push enqueues no scan", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_orch"))
			yield* upsertReposFor(repo, "42", oneRepo)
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
			assert.isFalse(
				Arr.some(sent, (job) => job.kind === "dependency-scan" || job.kind === "repo-scan"),
			)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
	})

	it.effect(
		"hands a scan job to the scanner with its repository resolved, and drops one for an unknown repository",
		() => {
			const testDb = createTestDb(trackedDbs)
			const sent: Array<VcsSyncJob> = []
			const scanRequests: Array<{
				repository: string
				trigger: string
				commitSha: string | undefined
			}> = []
			return Effect.gen(function* () {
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
		},
	)

	it.effect("drops a job for an unknown installation without persisting or failing", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			const job: VcsSyncJob = {
				kind: "push",
				provider: "github",
				externalInstallationId: "999", // never seeded
				externalRepoId: "7",
				branch: "main",
				commits: [commit(SHA_A, 1)],
			}
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job)) // must not fail
			const found = yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))
			assert.ok(Option.isNone(found))
			assert.strictEqual(sent.length, 0)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
	})

	it.effect("push to an untracked non-default branch keeps the branch row but stores no commits", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	it.effect("push to a tracked non-default branch stores its commits", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
			assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))))
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
	})

	// A push is pure enrichment: it upserts commits but must NEVER move the repo's
	// sync_status (only the backfill owns that). Commit storage on the tracked branch
	// is covered by the tracked-push tests above; this pins the status invariant.
	it.effect("a push never changes repo sync state", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
			assert.ok(Option.isSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A)))) // push landed…
			// …yet the sync status stays exactly as the backfill left it (untouched here).
			const stored = yield* reposOfInstallation(repo, "42", "all")
			assert.strictEqual(nth(stored, 0).syncStatus, "pending")
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
	})

	it.effect("installation-sync upserts the provider's repos and enqueues a branch-sync per repo", () => {
		const testDb = createTestDb(trackedDbs)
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
			yield* seedInstallation(repo, orgId)
			const job: VcsSyncJob = {
				kind: "installation-sync",
				provider: "github",
				externalInstallationId: "42",
				reason: "created",
			}
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))
			const stored = yield* reposOfInstallation(repo, "42", "all")
			assert.strictEqual(stored.length, 1)
			assert.strictEqual(nth(stored, 0).externalRepoId, "7")
			// Per repo: only a branch-list sync. The commit backfills (default + tracked)
			// are enqueued later, when that sync-branches job is itself processed.
			assert.strictEqual(sent.length, 1)
			assert.strictEqual(Arr.filter(sent, (j) => j.kind === "sync-branches").length, 1)
			assert.strictEqual(Arr.filter(sent, (j) => j.kind === "sync-commits").length, 0)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos })))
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

		it.effect("queues one scan per repository, after its branch sync, carrying the listed head", () => {
			const testDb = createTestDb(trackedDbs)
			const sent: Array<VcsSyncJob> = []
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				yield* syncThenListBranches
				// The installation sync no longer queues the scan beside the branch sync.
				assert.lengthOf(scansIn(sent), 0)
				assert.deepStrictEqual(
					Arr.map(sent, (job) => job.kind),
					["sync-branches", "repo-scan"],
				)
				const branchSync = sent[0]
				assert.ok(branchSync?.kind === "sync-branches" && branchSync.scanDependencies === true)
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
		})

		it.effect("still queues a scan, without a head, when the branch listing fails", () =>
			Effect.forEach(
				[
					new VcsRepoUnavailableError({ message: "repo gone" }),
					new VcsProviderError({ message: "GitHub is down" }),
				],
				(fetchBranchesError) => {
					const testDb = createTestDb(trackedDbs)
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
			),
		)

		it.effect("queues a scan without a head when the listing does not show the tracked branch", () => {
			const testDb = createTestDb(trackedDbs)
			const sent: Array<VcsSyncJob> = []
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				yield* syncThenListBranches
				const branchSync = sent[0]
				assert.ok(branchSync?.kind === "sync-branches")
				sent.length = 0
				yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(branchSync))
				assert.deepStrictEqual(
					Arr.map(scansIn(sent), (job) => "knownHead" in job),
					[false],
				)
			}).pipe(
				Effect.provide(
					orchestratorLayer(testDb, {
						sent,
						repos: oneRepo,
						scanRequests: [],
						branches: [{ name: "feature/x", headSha: SHA_B }],
						branchesTruncated: true,
					}),
				),
			)
		})

		it.effect("a branch sync no scheduled sync asked for queues no scan", () => {
			const testDb = createTestDb(trackedDbs)
			const sent: Array<VcsSyncJob> = []
			return Effect.gen(function* () {
				const svc = yield* VcsSyncService
				const repo = yield* VcsRepository
				yield* seedInstallation(repo, asOrgId("org_orch"))
				yield* upsertReposFor(repo, "42", oneRepo)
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
				assert.lengthOf(scansIn(sent), 0)
			}).pipe(
				Effect.provide(
					orchestratorLayer(testDb, {
						sent,
						repos: oneRepo,
						scanRequests: [],
						branches: [{ name: "main", headSha: SHA_A }],
					}),
				),
			)
		})
	})

	it.effect(
		"repository discovery stays pending through a 20-second GitHub retry and completes after child jobs are queued",
		() => {
			const testDb = createTestDb(trackedDbs)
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

	it.effect(
		"repository discovery distinguishes a completed empty list from pending and ignores stale or unrelated acknowledgements",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* VcsSyncService
				const repo = yield* VcsRepository
				const orgId = asOrgId("discovery-empty")
				const installation = yield* seedInstallation(repo, orgId)
				yield* repo.upsertInstallation({
					...installation,
					repositoryDiscovery: { _tag: "Pending", requestId: "new-request" },
				})
				const job = {
					kind: "installation-sync",
					provider: "github",
					externalInstallationId: "42",
					reason: "created",
				}
				yield* service.processMessage({ ...job, requestId: "old-request" })
				yield* service.recordExhaustedFailure({ ...job, requestId: "old-request" })
				yield* service.processMessage(job)
				assert.deepStrictEqual(yield* discoveryOf(repo), {
					_tag: "Pending",
					requestId: "new-request",
				})
				yield* service.processMessage({ ...job, requestId: "new-request" })
				assert.deepStrictEqual(yield* discoveryOf(repo), {
					_tag: "Complete",
					requestId: "new-request",
				})
				assert.lengthOf(yield* reposOfInstallation(repo, "42", "all"), 0)
				yield* service.recordExhaustedFailure({ ...job, requestId: "new-request" })
				assert.strictEqual((yield* discoveryOf(repo))?._tag, "Complete")
			}).pipe(Effect.provide(orchestratorLayer(testDb, { sent: [] })))
		},
	)

	it.effect("repository discovery becomes failed only when its own sync exhausts retries", () => {
		const testDb = createTestDb(trackedDbs)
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
		const testDb = createTestDb(trackedDbs)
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

	it.effect("backfill persists fetched commits and marks the repo ready", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		const commits = [commit(SHA_A, 1), commit(SHA_B, 2)]
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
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
			const job: VcsSyncJob = {
				kind: "sync-commits",
				provider: "github",
				externalInstallationId: "42",
				externalRepoId: "7",
				owner: "octo",
				name: "repo",
				branch: "main",
				sinceMs: 0,
			}
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))
			const a = yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))
			const b = yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_B))
			assert.ok(Option.isSome(a) && Option.isSome(b))
			const stored = yield* reposOfInstallation(repo, "42", "all")
			assert.strictEqual(nth(stored, 0).syncStatus, "ready")
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, commits })))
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

	it.effect("VcsRepoUnavailableError marks the repo errored and leaves the installation active", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	it.effect("VcsInstallationGoneError disconnects the installation and drains the job", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* seedRepo(repo) // backfill is gated on the repo row existing
			// The provider's authoritative gone signal → disconnect, no failure.
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob))
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "disconnected")
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					fetchCommitsError: new VcsInstallationGoneError({ message: "installation gone" }),
				}),
			),
		)
	})

	it.effect("transient VcsProviderError fails the job so the queue retries, installation untouched", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
					fetchCommitsError: new VcsProviderError({ message: "upstream unavailable", status: 503 }),
				}),
			),
		)
	})

	// Processability gate: a non-active installation must process nothing.
	it.effect("a suspended installation is skipped — no data processed, no failure", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* markInstStatusFor(repo, "42", "suspended")
			const job: VcsSyncJob = {
				kind: "push",
				provider: "github",
				externalInstallationId: "42",
				externalRepoId: "7",
				branch: "main",
				commits: [commit(SHA_A, 1)],
			}
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job)) // gated → must not fail
			const a = yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA_A))
			assert.ok(Option.isNone(a)) // gate short-circuits before the upsert
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "suspended") // status untouched
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, commits: [commit(SHA_A, 1)] })))
	})

	it.effect("unsuspend reactivates a suspended installation and re-syncs its repos", () => {
		const testDb = createTestDb(trackedDbs)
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
			yield* seedInstallation(repo, orgId)
			yield* markInstStatusFor(repo, "42", "suspended")
			const job: VcsSyncJob = {
				kind: "installation-sync",
				provider: "github",
				externalInstallationId: "42",
				reason: "unsuspend",
			}
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "active") // reactivated — the unique behavior here
			// And the reactivation triggers a fresh re-sync (repos stored + work enqueued).
			// The exact enqueue shape is the installation-sync test's job, not re-asserted here.
			assert.strictEqual((yield* reposOfInstallation(repo, "42", "all")).length, 1)
			assert.strictEqual(sent.length, 1)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos })))
	})

	// A rate-limited backfill checkpoints + requeues a delayed continuation rather
	// than failing — no retry budget spent, finished pages not refetched.
	it.effect("a rate-limited backfill requeues a continuation with a cursor + delay", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		const sentDelays: Array<number | undefined> = []
		return Effect.gen(function* () {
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
					commitFetchNext: { untilMs: 5000, retryAfterSeconds: 600, reason: "rate-limited" },
				}),
			),
		)
	})

	// A page-budget continuation (the walk yielded to stay under the queue's 15-min
	// limit, NOT throttled) checkpoints and requeues to continue *immediately*.
	it.effect("a page-budget backfill requeues a continuation with no delay", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		const sentDelays: Array<number | undefined> = []
		return Effect.gen(function* () {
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
	})

	// A backfill that keeps getting rate-limited *before any commit* must not
	// requeue forever — after the stall cap it errors the repo instead.
	it.effect("a backfill with no progress stops after the stall cap", () => {
		const STALL_CAP = MAX_BACKFILL_STALL_RETRIES
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
					commitFetchNext: { untilMs: 5000, retryAfterSeconds: 600, reason: "rate-limited" },
				}),
			),
		)
	})

	// A rate-limited installation-sync isn't resumable — it propagates so the
	// consumer redelivers the whole (small) job after the delay.
	it.effect("a rate-limited installation-sync propagates VcsRateLimitedError", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
			const exit = yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job)).pipe(Effect.exit)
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
	})

	// A repositories_removed sync soft-deletes repos no longer visible upstream:
	// the row + its commits are kept (status → "removed", excluded from "active"),
	// so history survives and a later re-grant can reactivate it.
	it.effect("repositories_removed soft-deletes a vanished repo and keeps its commits", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	// Re-granting access (the repo reappears in a later sync) reactivates the
	// soft-deleted row via upsertRepositories.
	it.effect("a re-added repo is reactivated (status back to active)", () => {
		const testDb = createTestDb(trackedDbs)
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
			yield* seedInstallation(repo, orgId)
			yield* seedRepo(repo)
			yield* markRemovedFor(repo, orgId, "7") // provider had removed it

			const job: VcsSyncJob = {
				kind: "installation-sync",
				provider: "github",
				externalInstallationId: "42",
				reason: "repositories_added",
			}
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(job))

			const all = yield* reposOfInstallation(repo, "42", "all")
			assert.strictEqual(all.length, 1)
			assert.strictEqual(nth(all, 0).status, "active") // reactivated
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos })))
	})

	// A push to a soft-removed repo is paused — the commit is not written, even
	// though the repo row still exists.
	it.effect("a push to a removed repo is skipped", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	// The enqueued backfill must walk from `now - BACKFILL_WINDOW_MS`, not from `now`
	// (which would fetch zero history) — a sign/offset regression here is silent: the
	// job still enqueues with the right branch, it just never imports any commits.
	it.effect("an enqueued backfill walks from now − BACKFILL_WINDOW_MS (fresh, no cursor)", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* upsertReposFor(repo, "42", oneRepo)
			const before = yield* Clock.currentTimeMillis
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
			const after = yield* Clock.currentTimeMillis
			const backfill = Option.getOrThrow(Arr.findFirst(sent, (j) => j.kind === "sync-commits"))
			assert.ok(backfill.kind === "sync-commits")
			if (backfill.kind !== "sync-commits") return
			// A fresh walk starts from the tip (no resume cursor)…
			assert.strictEqual(backfill.untilMs, undefined)
			// …and reaches back exactly one window from the enqueue moment.
			assert.ok(backfill.sinceMs >= before - BACKFILL_WINDOW_MS)
			assert.ok(backfill.sinceMs <= after - BACKFILL_WINDOW_MS)
		}).pipe(
			Effect.provide(orchestratorLayer(testDb, { sent, branches: [{ name: "main", headSha: null }] })),
		)
	})

	// A continuation must carry the original walk's `sinceMs` (and branch) unchanged —
	// only `untilMs`/`staleAttempts` advance. Resetting `sinceMs` per page re-expands
	// the window every continuation, so the walk never terminates.
	it.effect("a backfill continuation preserves sinceMs + branch, advancing only untilMs", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* seedRepo(repo)
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(backfillJob))
			assert.strictEqual(sent.length, 1)
			const continuation = nth(sent, 0)
			assert.strictEqual(continuation.kind, "sync-commits")
			if (continuation.kind !== "sync-commits") return
			assert.strictEqual(continuation.sinceMs, backfillJob.sinceMs) // carried through (0)
			assert.strictEqual(continuation.branch, "main")
			assert.strictEqual(continuation.externalRepoId, "7")
			assert.strictEqual(continuation.untilMs, 5000) // only the watermark moves
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					commits: [commit(SHA_A, 1)],
					commitFetchNext: { untilMs: 5000, retryAfterSeconds: 0, reason: "page-budget" },
				}),
			),
		)
	})

	// A no-progress continuation must INCREMENT staleAttempts (the stall cap is
	// otherwise unreachable and the requeue loop never terminates).
	it.effect("a no-progress backfill increments staleAttempts on the continuation", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* seedRepo(repo)
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)({ ...backfillJob, staleAttempts: 3 }))
			assert.strictEqual(sent.length, 1)
			const continuation = nth(sent, 0)
			assert.strictEqual(continuation.kind, "sync-commits")
			if (continuation.kind !== "sync-commits") return
			assert.strictEqual(continuation.staleAttempts, 4) // 3 + 1, zero commits fetched
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					commits: [], // no progress
					commitFetchNext: { untilMs: 5000, retryAfterSeconds: 600, reason: "rate-limited" },
				}),
			),
		)
	})

	// Any productive run resets the stall counter — so an installation that recovers
	// after several throttled runs gets the full stall budget again.
	it.effect("a productive backfill resets staleAttempts to 0 on the continuation", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* seedRepo(repo)
			// Carry a high stale count in, and make progress (commits fetched + watermark
			// moved below the prior boundary) so neither stall guard fires.
			yield* svc.processMessage(
				Schema.encodeSync(VcsSyncJob)({ ...backfillJob, untilMs: 10000, staleAttempts: 5 }),
			)
			assert.strictEqual(sent.length, 1)
			const continuation = nth(sent, 0)
			assert.strictEqual(continuation.kind, "sync-commits")
			if (continuation.kind !== "sync-commits") return
			assert.strictEqual(continuation.staleAttempts, 0)
			assert.strictEqual(continuation.untilMs, 5000)
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					commits: [commit(SHA_A, 1)],
					commitFetchNext: { untilMs: 5000, retryAfterSeconds: 0, reason: "page-budget" },
				}),
			),
		)
	})

	// A resume that fetched commits but didn't move the watermark below its boundary
	// (e.g. >100 commits sharing one committer-second) would requeue forever. The guard
	// stops + errors instead — distinct from the rate-limit stall cap.
	it.effect("a backfill whose watermark fails to advance errors the repo (no requeue)", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* seedRepo(repo)
			// Resume from untilMs=5000; the page comes back with commits but next.untilMs
			// is NOT below 5000 → no progress past the boundary.
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)({ ...backfillJob, untilMs: 5000 }))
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
	})

	// fetchBranches errors are NOT all drained: only repo-unavailable is swallowed
	// (covered above). A transient provider error must propagate so the queue retries.
	it.effect("sync-branches propagates a transient VcsProviderError (queue retries)", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	// A 451 (DMCA/legal block) never clears on retry. Before this it arrived as a
	// generic VcsProviderError and was retried ~12x per scheduled run, every 12h,
	// for a year. It must drain and be recorded on the repo row instead.
	it.effect("sync-branches drains a VcsRepositoryBlockedError and records it on the repo", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	// A rate-limited branch sync has no resume cursor, so it propagates (the consumer
	// redelivers the whole small job) rather than being silently swallowed.
	it.effect("sync-branches propagates a VcsRateLimitedError (not swallowed)", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	// An installation-gone signal from the branch path routes through the same
	// disconnect handler as the commit path.
	it.effect("sync-branches reporting installation-gone disconnects the installation", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* upsertReposFor(repo, "42", oneRepo)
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
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "disconnected")
		}).pipe(
			Effect.provide(
				orchestratorLayer(testDb, {
					sent,
					fetchBranchesError: new VcsInstallationGoneError({ message: "gone" }),
				}),
			),
		)
	})

	// A push to the tracked branch when no branch row exists yet must BOTH create the
	// picker row (getOrCreateBranch precedes the tracked check) and store the commits.
	it.effect("push to the tracked branch with no branch row creates the row and stores commits", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	// A branch-pointer move / no-new-commits merge: a tracked push with an empty commit
	// list is a no-op upsert, must not fail, and must not touch sync state.
	it.effect("an empty-commits push to the tracked branch is a no-op (status untouched)", () => {
		const testDb = createTestDb(trackedDbs)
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
					commits: [],
				}),
			) // must not fail
			const stored = yield* reposOfInstallation(repo, "42", "all")
			assert.strictEqual(nth(stored, 0).syncStatus, "pending") // a push never moves sync state
			assert.strictEqual(sent.length, 0)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
	})

	// A "suspend" installation-sync only flips the gate's answer — it must NOT call the
	// provider or enqueue any work (a regression that fell through would re-sync a
	// suspended installation).
	it.effect("installation-sync 'suspend' marks suspended without syncing", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* svc.processMessage(
				Schema.encodeSync(VcsSyncJob)({
					kind: "installation-sync",
					provider: "github",
					externalInstallationId: "42",
					reason: "suspend",
				}),
			)
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "suspended")
			assert.strictEqual(sent.length, 0) // no fetchRepositories, no branch-sync enqueued
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
	})

	// A "deleted" installation-sync disconnects without syncing.
	it.effect("installation-sync 'deleted' marks disconnected without syncing", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* svc.processMessage(
				Schema.encodeSync(VcsSyncJob)({
					kind: "installation-sync",
					provider: "github",
					externalInstallationId: "42",
					reason: "deleted",
				}),
			)
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "disconnected")
			assert.strictEqual(sent.length, 0)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
	})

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
				const testDb = createTestDb(trackedDbs)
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

	it.effect("a late 'created' processed after 'deleted' does not revive the installation", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_orch"))
			yield* svc.processMessage(statusJob("deleted", 2_000))
			yield* svc.processMessage(statusJob("created", 1_000))
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "disconnected")
			assert.strictEqual(sent.length, 0)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
	})

	it.effect("a reconnect newer than 'deleted' revives the installation and re-syncs", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			yield* seedInstallation(repo, asOrgId("org_orch"))
			yield* svc.processMessage(statusJob("deleted", 1_000))
			yield* svc.processMessage(statusJob("updated", 2_000))
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "active")
			assert.strictEqual(sent.length, 1)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
	})

	for (const [first, second, expected] of [
		[{ reason: "unsuspend", at: 2_000 }, { reason: "suspend", at: 1_000 }, "active"],
		[{ reason: "suspend", at: 2_000 }, { reason: "unsuspend", at: 1_000 }, "suspended"],
	] as const) {
		it.effect(`swapped ${second.reason}/${first.reason} ends in the newer state (${expected})`, () => {
			const testDb = createTestDb(trackedDbs)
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

	it.effect("a connect superseded by a newer 'deleted' settles its repository discovery as failed", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const installation = yield* seedInstallation(repo, asOrgId("org_orch"))
			yield* repo.upsertInstallation({
				...installation,
				repositoryDiscovery: { _tag: "Pending", requestId: "connect-1" },
			})
			yield* svc.processMessage(statusJob("deleted", 2_000))
			yield* svc.processMessage({
				kind: "installation-sync",
				provider: "github",
				externalInstallationId: "42",
				reason: "created",
				requestId: "connect-1",
				eventAt: 1_000,
			})
			const inst = yield* repo.resolveInstallation("github", "42")
			assert.ok(Option.isSome(inst))
			assert.strictEqual(inst.value.status, "disconnected")
			const discovery = yield* discoveryOf(repo)
			assert.strictEqual(discovery?._tag, "Failed")
			assert.strictEqual(discovery?.requestId, "connect-1")
			assert.strictEqual(sent.length, 0)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent, repos: oneRepo })))
	})

	// The gone verdict is dated when its job started, so a reactivation sent while the
	// provider call was in flight is newer and still applies.
	it.effect("a delayed 'gone' verdict does not make a newer reactivation stale", () => {
		const testDb = createTestDb(trackedDbs)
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

	// Deleting a branch that has no local row is a reported no-op: no failure, no queue
	// work, and crucially no retarget even if the (absent) name equals the tracked one.
	it.effect("branch-event delete of an absent branch is a no-op (no retarget)", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* upsertReposFor(repo, "42", oneRepo)
			const r = yield* repoFor(repo, orgId, "7")
			yield* repo.upsertBranches(r, [{ name: "main", headSha: null }])
			yield* repo.changeTrackedBranch(orgId, r.id, "release") // tracked branch never had a row
			yield* svc.processMessage(
				Schema.encodeSync(VcsSyncJob)({
					kind: "branch-event",
					provider: "github",
					externalInstallationId: "42",
					externalRepoId: "7",
					action: "deleted",
					branch: "release", // == tracked, but no row exists → deleteBranch returns false
				}),
			)
			// deleteBranch returned false → the retarget branch is skipped: tracked unchanged.
			const updated = yield* repoFor(repo, orgId, "7")
			assert.strictEqual(updated.trackedBranch, "release")
			assert.strictEqual(sent.length, 0)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
	})

	// Regression: a sync-commits job enqueued for the previously tracked branch
	// (queued, delayed, or a continuation) must never repopulate the wiped commit
	// set or flip the new backfill's status.
	it.effect("drops a sync-commits job whose branch is no longer tracked", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	it.effect("a retarget landing during the provider fetch invalidates the walk before it writes", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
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
	})

	it.effect("an exhausted stale-branch job does not mark the new branch's backfill errored", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId)
			yield* seedRepo(repo)
			const r = yield* repoFor(repo, orgId, "7")
			yield* repo.changeTrackedBranch(orgId, r.id, "release")
			// The exhausted job walked the OLD branch; the new backfill is untouched.
			yield* svc.recordExhaustedFailure(Schema.encodeSync(VcsSyncJob)(backfillJob))
			const stored = yield* reposOfInstallation(repo, "42", "all")
			const head = Option.getOrThrow(Arr.head(stored))
			assert.strictEqual(head.syncStatus, "pending")
			assert.strictEqual(head.lastSyncError, null)
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
	})

	// Regression: two near-simultaneous created/updated jobs for different
	// installations used to each see the other as a sibling and mutually purge
	// both. "Supersedes" is now a strict order — only strictly-older siblings are
	// purged — so the newest installation deterministically survives.
	it.effect("a created job never purges a newer sibling installation", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const svc = yield* VcsSyncService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_orch")
			yield* seedInstallation(repo, orgId) // external id "42"
			yield* repo.upsertInstallation({
				orgId,
				provider: "github",
				externalInstallationId: "43",
				accountLogin: "octo2",
				accountType: "organization",
				externalAccountId: "101",
				accountAvatarUrl: null,
				repositorySelection: "all",
				installedByUserId: asUserId("user_1"),
			})
			// Make "42" strictly older so the winner is deterministic.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE vcs_installations SET created_at = created_at - interval '1 hour' WHERE external_installation_id = '42'`,
				),
			)
			const createdJob = (id: string): VcsSyncJob => ({
				kind: "installation-sync",
				provider: "github",
				externalInstallationId: id,
				reason: "created",
			})
			// The OLDER installation's job must NOT purge the newer sibling.
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(createdJob("42")))
			assert.ok(Option.isSome(yield* repo.resolveInstallation("github", "43")))
			// The NEWER installation's job supersedes and purges the older.
			yield* svc.processMessage(Schema.encodeSync(VcsSyncJob)(createdJob("43")))
			assert.ok(Option.isNone(yield* repo.resolveInstallation("github", "42")))
			assert.ok(Option.isSome(yield* repo.resolveInstallation("github", "43")))
		}).pipe(Effect.provide(orchestratorLayer(testDb, { sent })))
	})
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
		}).pipe(Effect.provide(providerLayer())),
	)

	it.effect("upsertCommits rejects a malformed SHA with VcsRepoDecodeError", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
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
	})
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

	it.effect("rides out a short rate limit inline, then completes", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const result = yield* provider.fetchCommits(installation, REPO, { sinceMs: 0, branch: "main" })
			assert.strictEqual(result.commits.length, 1)
			assert.strictEqual(result.next, undefined) // retried past the 429 → window complete
		}).pipe(
			// token mint → page 1 (429, retry-after 0 → inline retry) → page 1 (commits)
			Effect.provide(
				stubbedProviderLayer([
					tokenResponse,
					() => rateLimited(0),
					() => commitsResponse([Str.repeat(40)("a")]),
				]),
			),
		),
	)

	it.effect("surfaces a long rate limit mid-walk as a partial result with `next`", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const result = yield* provider.fetchCommits(installation, REPO, { sinceMs: 0, branch: "main" })
			assert.strictEqual(result.commits.length, 100) // page 1 kept, not thrown away
			assert.ok(result.next !== undefined)
			assert.strictEqual(result.next?.retryAfterSeconds, 600)
		}).pipe(
			// token → page 1 (full) → page 2 (429, retry-after 600 → defer)
			Effect.provide(
				stubbedProviderLayer([
					tokenResponse,
					() => commitsResponse(hexShas(100)),
					() => rateLimited(600),
				]),
			),
		),
	)

	it.effect("a long rate limit on fetchRepositories raises VcsRateLimitedError", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const exit = yield* provider.fetchRepositories(installation).pipe(Effect.exit)
			assert.ok(Exit.isFailure(exit))
			const error = findError(exit)
			assert.ok(Schema.is(VcsRateLimitedError)(error))
			assert.strictEqual(error.retryAfterSeconds, 600)
		}).pipe(
			// token → repos page 1 (429, retry-after 600 → surfaced, not resumable)
			Effect.provide(stubbedProviderLayer([tokenResponse, () => rateLimited(600)])),
		),
	)

	it.effect("stops riding out a rate limit after the inline-retry cap and defers", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			// Every page replies with a 0s-wait 429; without a retry cap this would spin
			// forever. The cap surfaces it as a deferral instead, floored off 0.
			const result = yield* provider.fetchCommits(installation, REPO, { sinceMs: 0, branch: "main" })
			assert.strictEqual(result.commits.length, 0)
			assert.ok(result.next !== undefined)
			assert.strictEqual(result.next?.retryAfterSeconds, 60)
		}).pipe(
			// token → page 1 (429 retry-after 0, repeated past the inline cap)
			Effect.provide(stubbedProviderLayer([tokenResponse, () => rateLimited(0)])),
		),
	)

	// Not throttled — the walk voluntarily yields after the per-invocation page
	// budget so one consumer invocation can't approach the Queues 15-min limit.
	it.effect("yields a page-budget continuation when the per-invocation page cap is hit", () =>
		Effect.gen(function* () {
			// Every page comes back full (100), so the pager never sees a short page and
			// stops only at COMMIT_PAGES_PER_INVOCATION, handing back a continuation
			// instead of walking everything.
			const provider = yield* GithubProvider
			const result = yield* provider.fetchCommits(installation, REPO, { sinceMs: 0, branch: "main" })
			assert.strictEqual(result.commits.length, COMMIT_PAGES_PER_INVOCATION * 100)
			assert.ok(result.next !== undefined)
			assert.strictEqual(result.next?.reason, "page-budget")
			assert.strictEqual(result.next?.retryAfterSeconds, 0) // continue immediately, no wait
		}).pipe(
			// token → full page on every fetch (the last responder repeats for all
			// subsequent pages), so the only stop condition is the page budget.
			Effect.provide(stubbedProviderLayer([tokenResponse, () => commitsResponse(hexShas(100))])),
		),
	)

	// GitHub may send `retry-after` as an HTTP-date instead of delta-seconds; the wait
	// is the seconds until that instant. A long date-based wait defers (no inline sleep).
	// (Computed against the Effect clock, which the test runtime pins at epoch 0, so the
	// date is expressed as an offset from the epoch — keeping the delta exact.)
	it.effect("computes the deferral from an HTTP-date retry-after header", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const result = yield* provider.fetchCommits(installation, REPO, { sinceMs: 0, branch: "main" })
			assert.strictEqual(result.commits.length, 0)
			assert.ok(result.next !== undefined)
			assert.strictEqual(result.next?.retryAfterSeconds, 600) // 600s past the epoch clock
		}).pipe(
			Effect.provide(
				stubbedProviderLayer([
					tokenResponse,
					() =>
						new Response("rate limited", {
							status: 429,
							headers: {
								"retry-after": DateTime.toDateUtc(DateTime.makeUnsafe(600_000)).toUTCString(),
							},
						}),
				]),
			),
		),
	)

	// With no `retry-after`, the wait falls back to `x-ratelimit-reset` (epoch seconds).
	it.effect("falls back to x-ratelimit-reset (epoch seconds) when retry-after is absent", () =>
		Effect.gen(function* () {
			const provider = yield* GithubProvider
			const result = yield* provider.fetchCommits(installation, REPO, { sinceMs: 0, branch: "main" })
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
		),
	)
})

// The queue producer floors + clamps every requested delay into the range the
// Cloudflare binding accepts ([0, 86_400] whole seconds); an out-of-range or
// fractional value would otherwise make the live `send` reject outright. The
// rate-limit continuation feeds `retryAfterSeconds` straight through this.
describe("clampQueueDelaySeconds", () => {
	it("floors fractional seconds", () => {
		assert.strictEqual(clampQueueDelaySeconds(600.7), 600)
		assert.strictEqual(clampQueueDelaySeconds(0.9), 0)
	})
	it("clamps below 0 up to 0", () => {
		assert.strictEqual(clampQueueDelaySeconds(-5), 0)
	})
	it("caps at the 24h maximum", () => {
		assert.strictEqual(clampQueueDelaySeconds(90_000), 86_400)
		assert.strictEqual(clampQueueDelaySeconds(86_400), 86_400)
	})
	it("passes an in-range whole number through unchanged", () => {
		assert.strictEqual(clampQueueDelaySeconds(600), 600)
		assert.strictEqual(clampQueueDelaySeconds(0), 0)
	})
})
