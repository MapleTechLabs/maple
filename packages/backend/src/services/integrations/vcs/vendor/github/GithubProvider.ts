import {
	type BranchUpsertInput,
	type CommitUpsertInput,
	GitCommitSha,
	type PullRequestContext,
	type PullRequestFile,
	type PullRequestHead,
	type PullRequestReviewPublication,
	type PullRequestReviewThread,
	mentionsReviewer,
	mergeStepTickChanges,
	PR_REVIEW_COMMENT_MARKER_PREFIX,
	reviewerMention as reviewerMentionFor,
	type PullRequestSummary,
	type RepoUpsertInput,
	type VcsInstallation,
	VcsInstallationGoneError,
	type VcsInstallationSyncReason,
	VcsProviderError,
	type VcsProviderId,
	VcsRateLimitedError,
	type VcsRepositoryRef,
	VcsRepositoryBlockedError,
	VcsRepoUnavailableError,
	type VcsSyncJob,
	VcsWebhookParseError,
	VcsWebhookSignatureError,
} from "@maple/domain/http"
import {
	Number as Num,
	DateTime,
	Clock,
	Context,
	Effect,
	Layer,
	Match,
	Option,
	Redacted,
	Schema,
	Stream,
	String as Str,
	Array as Arr,
} from "effect"
import { Env } from "@maple/backend/platform/Env"
import { GithubAppWebhookSecret } from "@maple/infra/secrets"
import type {
	PullRequestDelta,
	VcsProviderClient,
	VcsWebhookRequest,
} from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { QUEUE_MESSAGE_LIMIT_BYTES } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { anchorComments } from "@maple/backend/services/integrations/vcs/diff-anchors"
import {
	deliveryTimeMs,
	githubAuditEvent,
	githubForcedBranch,
	githubRuleSuiteAuditEvent,
} from "./github-audit-events"
import { type FileChange, rangeDiffPaths } from "@maple/backend/services/integrations/vcs/range-diff"
import {
	type GithubApiCommit,
	type GithubApiComparison as GithubComparison,
	type GithubApiPullRequest,
	type GithubApiRuleSuite,
	GithubAppClient,
	GithubAppError,
	isBlockedRepository,
	isGoneStatus,
	type RepositoryListingError,
} from "./GithubAppClient"
import { githubWebBaseUrl } from "./github-hosts"
import { timestampMs } from "@maple/backend/platform/time"
import { secretsEqual } from "@maple/backend/services/auth/secret-equal"

const PROVIDER: VcsProviderId = "github"

// GitHub allows up to 2048 commits per push delivery and commit messages are
// unbounded, so neither a single inline job nor a fixed commit *count* can
// guarantee staying under the queue's message cap (a squash/merge commit alone
// can carry a multi-KB message). So commits are packed into jobs by encoded byte
// size, reserving headroom below the cap (QUEUE_MESSAGE_LIMIT_BYTES, owned by the
// queue layer) for the job envelope and the queue's own serialization. Pushes are
// independent and idempotent (commits upsert by unique index), so splitting across
// jobs is safe and order-independent.
/** Pages of failed rule suites one read walks, and how many of them it asks which rules failed. */
const RULE_SUITE_PAGES = 3
const RULE_SUITE_PAGE_SIZE = 100
const RULE_SUITE_DETAILS = 20

const PUSH_JOB_MAX_BYTES = Num.subtract(QUEUE_MESSAGE_LIMIT_BYTES, Num.multiply(16, 1024)) // 16 KB reserve ⇒ 112 KB target

const PushAuthor = Schema.Struct({
	name: Schema.optionalKey(Schema.NullOr(Schema.String)),
	email: Schema.optionalKey(Schema.NullOr(Schema.String)),
	username: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const PushCommit = Schema.Struct({
	id: GitCommitSha,
	message: Schema.String,
	timestamp: Schema.optionalKey(Schema.String),
	url: Schema.String,
	author: Schema.optionalKey(PushAuthor),
})

const PushPayload = Schema.Struct({
	ref: Schema.String,
	repository: Schema.Struct({
		id: Schema.Number,
		owner: Schema.Struct({
			login: Schema.optionalKey(Schema.String),
			name: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	}),
	installation: Schema.Struct({ id: Schema.Number }),
	// GitHub sets `forced: true` for a force-push (rebase / history rewrite).
	forced: Schema.optionalKey(Schema.Boolean),
	commits: Schema.optionalKey(Schema.Array(PushCommit)),
})

const InstallationPayload = Schema.Struct({
	action: Schema.String,
	installation: Schema.Struct({ id: Schema.Number }),
})

// `create` / `delete` events: a branch (or tag) was created/deleted. `ref` is the
// bare name (NOT refs/heads/…); `ref_type` distinguishes a branch from a tag.
const RefEventPayload = Schema.Struct({
	ref: Schema.String,
	ref_type: Schema.String,
	repository: Schema.Struct({ id: Schema.Number }),
	installation: Schema.Struct({ id: Schema.Number }),
})

// `pull_request` events. Only the fields the issue link and the verification
// window need: the PR's identity, its text (scanned for a Maple issue
// reference), and — the load-bearing part — whether this `closed` action was a
// merge or an abandonment.
const PullRequestPayload = Schema.Struct({
	action: Schema.String,
	number: Schema.Number,
	// On `edited`: what the edit changed. Only whether the base branch is among it is read.
	changes: Schema.optionalKey(Schema.Struct({ base: Schema.optionalKey(Schema.Unknown) })),
	pull_request: Schema.Struct({
		html_url: Schema.String,
		title: Schema.optionalKey(Schema.NullOr(Schema.String)),
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		user: Schema.optionalKey(Schema.NullOr(Schema.Struct({ login: Schema.optionalKey(Schema.String) }))),
		author_association: Schema.optionalKey(Schema.String),
		merged: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
		merge_commit_sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
		merged_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		updated_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		state: Schema.optionalKey(Schema.NullOr(Schema.String)),
		draft: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
		// The review's inputs. Optional so a payload that omits them (or a fixture
		// written before they were read) still maps to the issue-link job.
		head: Schema.optionalKey(
			Schema.Struct({
				sha: Schema.optionalKey(Schema.String),
				ref: Schema.optionalKey(Schema.String),
				repo: Schema.optionalKey(
					Schema.NullOr(Schema.Struct({ full_name: Schema.optionalKey(Schema.String) })),
				),
			}),
		),
		base: Schema.optionalKey(
			Schema.Struct({
				sha: Schema.optionalKey(Schema.String),
				ref: Schema.optionalKey(Schema.String),
			}),
		),
	}),
	repository: Schema.Struct({
		id: Schema.Number,
		full_name: Schema.String,
	}),
	installation: Schema.Struct({ id: Schema.Number }),
})

const CommentUser = Schema.Struct({ login: Schema.String, type: Schema.optionalKey(Schema.String) })

// `issue_comment`: a comment in a pull request's (or an issue's) conversation. Only the fields a
// reply needs; `issue.pull_request` is what says the issue is a pull request.
const IssueCommentPayload = Schema.Struct({
	action: Schema.String,
	issue: Schema.Struct({
		number: Schema.Number,
		html_url: Schema.String,
		pull_request: Schema.optionalKey(
			Schema.NullOr(Schema.Struct({ url: Schema.optionalKey(Schema.String) })),
		),
	}),
	comment: Schema.Struct({
		id: Schema.Number,
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		html_url: Schema.String,
		user: Schema.NullOr(CommentUser),
		author_association: Schema.optionalKey(Schema.String),
	}),
	repository: Schema.Struct({ id: Schema.Number, full_name: Schema.String }),
	installation: Schema.Struct({ id: Schema.Number }),
	/** On `edited`: the body before the edit, which is how a ticked box is told from a re-render. */
	changes: Schema.optionalKey(
		Schema.Struct({ body: Schema.optionalKey(Schema.Struct({ from: Schema.String })) }),
	),
	/** Who did it; on `edited`, the editor rather than the comment's author. */
	sender: Schema.optionalKey(CommentUser),
})

// `pull_request_review_comment`: a comment on a line of the diff, possibly a reply in a thread.
const ReviewCommentPayload = Schema.Struct({
	action: Schema.String,
	pull_request: Schema.Struct({ number: Schema.Number }),
	comment: Schema.Struct({
		id: Schema.Number,
		in_reply_to_id: Schema.optionalKey(Schema.NullOr(Schema.Number)),
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		html_url: Schema.String,
		path: Schema.optionalKey(Schema.String),
		line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
		user: Schema.NullOr(CommentUser),
		author_association: Schema.optionalKey(Schema.String),
	}),
	repository: Schema.Struct({ id: Schema.Number, full_name: Schema.String }),
	installation: Schema.Struct({ id: Schema.Number }),
})

// `workflow_run` / `workflow_job`: CI runs and jobs, mapped only once `completed`. Timestamps
// stay strings here and are parsed by the mapper, which skips an event it cannot place in time.
const WorkflowRunPayload = Schema.Struct({
	action: Schema.String,
	workflow_run: Schema.Struct({
		id: Schema.Number,
		name: Schema.optionalKey(Schema.NullOr(Schema.String)),
		path: Schema.optionalKey(Schema.NullOr(Schema.String)),
		run_number: Schema.Number,
		run_attempt: Schema.optionalKey(Schema.Number),
		event: Schema.String,
		conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
		head_branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
		head_sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
		html_url: Schema.String,
		created_at: Schema.String,
		run_started_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		updated_at: Schema.String,
		actor: Schema.optionalKey(Schema.NullOr(Schema.Struct({ login: Schema.optionalKey(Schema.String) }))),
		triggering_actor: Schema.optionalKey(
			Schema.NullOr(
				Schema.Struct({
					login: Schema.optionalKey(Schema.String),
					type: Schema.optionalKey(Schema.String),
				}),
			),
		),
		head_repository: Schema.optionalKey(
			Schema.NullOr(Schema.Struct({ full_name: Schema.optionalKey(Schema.String) })),
		),
		pull_requests: Schema.optionalKey(Schema.Array(Schema.Struct({ number: Schema.Number }))),
	}),
	repository: Schema.Struct({ id: Schema.Number, full_name: Schema.String }),
	installation: Schema.Struct({ id: Schema.Number }),
})

const WorkflowJobStepPayload = Schema.Struct({
	number: Schema.Number,
	name: Schema.String,
	conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
	started_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
	completed_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const WorkflowJobPayload = Schema.Struct({
	action: Schema.String,
	workflow_job: Schema.Struct({
		id: Schema.Number,
		run_id: Schema.Number,
		run_attempt: Schema.optionalKey(Schema.Number),
		name: Schema.String,
		workflow_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
		conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
		head_branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
		head_sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
		html_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
		created_at: Schema.String,
		started_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		completed_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		runner_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
		labels: Schema.optionalKey(Schema.Array(Schema.String)),
		steps: Schema.optionalKey(Schema.Array(WorkflowJobStepPayload)),
	}),
	repository: Schema.Struct({ id: Schema.Number, full_name: Schema.String }),
	installation: Schema.Struct({ id: Schema.Number }),
})

// A job's steps ride in one queue message, so their count and names are bounded to stay under
// QUEUE_MESSAGE_LIMIT_BYTES whatever the workflow looks like.
const MAX_WORKFLOW_STEPS = 300
/**
 * Reviews a pull request may already have for Maple to approve it. The review list reads 1,000,
 * so an approval is given only well short of that: it and the reviews after it stay findable.
 */
const MAX_REVIEWS_BEFORE_APPROVAL = 900
const MAX_WORKFLOW_NAME_LENGTH = 200
const boundName = (name: string) =>
	name.length > MAX_WORKFLOW_NAME_LENGTH ? `${Str.slice(0, MAX_WORKFLOW_NAME_LENGTH)(name)}...` : name

const decodeWorkflowRun = Schema.decodeUnknownEffect(WorkflowRunPayload)
// Run triggers that belong to a pull request, so an approval of one vouches for its author.
const CI_APPROVAL_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_target"])
const decodeWorkflowJob = Schema.decodeUnknownEffect(WorkflowJobPayload)

/** A GitHub timestamp as epoch ms, or null when absent or unparseable. */
const optionalTimestampMs = (value: string | null | undefined): number | null => {
	if (value === null || value === undefined) return null
	const ms = timestampMs(value)
	return Number.isFinite(ms) ? ms : null
}

const decodeGitShaOption = Schema.decodeUnknownOption(GitCommitSha)
const decodeIssueComment = Schema.decodeUnknownEffect(IssueCommentPayload)
const decodeReviewComment = Schema.decodeUnknownEffect(ReviewCommentPayload)

const decodePush = Schema.decodeUnknownEffect(PushPayload)
const decodePullRequest = Schema.decodeUnknownEffect(PullRequestPayload)
const decodeInstallationEvent = Schema.decodeUnknownEffect(InstallationPayload)
const decodeRefEvent = Schema.decodeUnknownEffect(RefEventPayload)
const decodeAuditInstallation = Schema.decodeUnknownOption(
	Schema.Struct({ installation: Schema.Struct({ id: Schema.Number }) }),
)

const parseError = (message: string) => new VcsWebhookParseError({ message })

// Decode an event payload, logging the structured cause server-side (so schema
// drift is diagnosable) while returning a generic 400-mapped error to the caller.
// The child span carries the event and (on failure) the stable `invalid_payload`
// parse-error reason so a schema-drift rejection is filterable from a trace.
const parsePayload = <A, E>(event: string, decoded: Effect.Effect<A, E>) =>
	decoded.pipe(
		Effect.tapError((cause) =>
			Effect.gen(function* () {
				yield* Effect.annotateCurrentSpan({
					"vcs.webhook.outcome": "rejected",
					"vcs.webhook.parse_error": "invalid_payload",
				})
				yield* Effect.logWarning("[GitHub] Invalid GitHub webhook payload").pipe(
					Effect.annotateLogs({ provider: PROVIDER, event, cause: String(cause) }),
				)
			}),
		),
		Effect.mapError(() => parseError(`Invalid ${event} payload`)),
		Effect.withSpan("GithubProvider.parsePayload", {
			attributes: { "vcs.provider": PROVIDER, "vcs.webhook.event": event },
		}),
	)

// Classify a GitHub HTTP failure into a semantic VCS error. HTTP-status
// knowledge lives here and in the client, never in the orchestrator, which only
// sees the semantic outcome. A rate limit (carrying `retryAfterSeconds`) becomes a
// VcsRateLimitedError; a gone/410 on the installation-auth call is the
// authoritative disconnect signal; on a repo call it means the repo is gone;
// everything else (incl. 401/403/5xx) is transient and retryable. The repository
// listings classify gone and blocked repos themselves and pass them through.
const toVcsError = (
	error: RepositoryListingError,
):
	| VcsProviderError
	| VcsInstallationGoneError
	| VcsRepoUnavailableError
	| VcsRepositoryBlockedError
	| VcsRateLimitedError => {
	if (!Schema.is(GithubAppError)(error)) return error
	if (error.retryAfterSeconds !== undefined) {
		return new VcsRateLimitedError({
			message: error.message,
			retryAfterSeconds: error.retryAfterSeconds,
		})
	}
	if (isBlockedRepository(error)) {
		return new VcsRepositoryBlockedError({
			message: error.message,
			...(!(error.status === undefined) ? { status: error.status } : undefined),
		})
	}
	if (isGoneStatus(error.status)) {
		if (error.scope === "installation") return new VcsInstallationGoneError({ message: error.message })
		if (error.scope === "repository") return new VcsRepoUnavailableError({ message: error.message })
	}
	return new VcsProviderError({
		message: error.message,
		...(!(error.status === undefined) ? { status: error.status } : undefined),
		...(!(error.cause === undefined) ? { cause: error.cause } : undefined),
	})
}

// Commit fetches fold rate limits into a partial result (see `VcsCommitFetch.next`),
// so a rate-limit error never reaches this path. Narrow the mapper accordingly so
// `fetchCommits` keeps the port's 3-way error channel (no VcsRateLimitedError).
const toVcsCommitError = (
	error: RepositoryListingError,
): VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError => {
	const mapped = toVcsError(error)
	return mapped._tag === "@maple/http/errors/VcsRateLimitedError"
		? new VcsProviderError({ message: mapped.message })
		: mapped
}

// The billing report has no repository scope: what is left is the rate limit, the installation
// being gone, and everything else.
const toBillingError = (
	error: GithubAppError,
): VcsProviderError | VcsInstallationGoneError | VcsRateLimitedError => {
	const mapped = toVcsError(error)
	return mapped._tag === "@maple/http/errors/VcsRepoUnavailableError" ||
		mapped._tag === "@maple/http/errors/VcsRepositoryBlockedError"
		? new VcsProviderError({ message: mapped.message })
		: mapped
}

const finiteOrNull = (value: number) => (Number.isFinite(value) ? value : null)

const decodeJsonBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const JsonText = Schema.fromJsonString(Schema.Unknown)
const encodeJsonSync = Schema.encodeSync(JsonText)
const encodeJson = Schema.encodeEffect(JsonText)

// GitHub serves a stable avatar for any login at `<host>/<login>.png`, redirecting
// to that user's current avatar. Derive one from a login so commits whose ingestion
// path carries no avatar URL still resolve to a picture. The host is taken from the
// commit's own html URL (rather than hardcoding github.com) so github.com and GitHub
// Enterprise both stay correct. Returns null when there's no login (no commit author
// linked to a GitHub account) or the base URL can't be parsed — the only cases the
// dashboard renders with an initials fallback.
const githubAvatarUrl = (htmlUrl: string, login: string | null): string | null => {
	if (!login) return null
	return Option.liftThrowable(
		() => new URL(`/${encodeURIComponent(login)}.png?size=64`, htmlUrl).href,
	)().pipe(Option.getOrNull)
}

const installationReason = (action: string): VcsInstallationSyncReason | null => {
	switch (action) {
		case "created":
			return "created"
		case "unsuspend":
			return "unsuspend"
		case "suspend":
			return "suspend"
		case "deleted":
			return "deleted"
		default:
			return null
	}
}

const WEBHOOK_SIGNATURE_HEADER = "x-hub-signature-256"

const normalizeFetchedCommit = (commit: GithubApiCommit, now: number): CommitUpsertInput => {
	const authoredAt = commit.commit.author?.date
		? finiteOrNull(timestampMs(commit.commit.author.date))
		: null
	const committedAt = commit.commit.committer?.date
		? finiteOrNull(timestampMs(commit.commit.committer.date))
		: null
	return {
		sha: commit.sha,
		message: commit.commit.message,
		authorName: commit.commit.author?.name ?? null,
		authorEmail: commit.commit.author?.email ?? null,
		authorLogin: commit.author?.login ?? null,
		// REST commits normally carry the user's `avatar_url`; fall back to the
		// login-derived avatar for the (rare) case the field is absent.
		authorAvatarUrl:
			commit.author?.avatar_url ?? githubAvatarUrl(commit.html_url, commit.author?.login ?? null),
		authoredAt,
		committedAt: committedAt ?? authoredAt ?? now,
		htmlUrl: commit.html_url,
	}
}

/**
 * Greedily pack commits into slices whose job stays under PUSH_JOB_MAX_BYTES. Every commit
 * lands in a slice (guaranteed progress), and the result always holds at least one slice.
 */
const packCommits = (
	commits: ReadonlyArray<CommitUpsertInput>,
	envelopeBytes: number,
): Array<Array<CommitUpsertInput>> => {
	const slices: Array<Array<CommitUpsertInput>> = []
	let slice: CommitUpsertInput[] = []
	let sliceBytes = envelopeBytes
	for (const c of commits) {
		const commitBytes = Num.increment(Buffer.byteLength(encodeJsonSync(c))) // +1: array comma
		if (slice.length > 0 && Num.sum(sliceBytes, commitBytes) > PUSH_JOB_MAX_BYTES) {
			slices.push(slice)
			slice = []
			sliceBytes = envelopeBytes
		}
		slice.push(c)
		sliceBytes = Num.sum(sliceBytes, commitBytes)
	}
	slices.push(slice)
	return slices
}
export class GithubProvider extends Context.Service<GithubProvider, VcsProviderClient>()(
	"@maple/backend/services/vcs/vendor/github/GithubProvider",
	{
		make: Effect.gen(function* () {
			const env = yield* Env
			const webhookSecret = yield* GithubAppWebhookSecret
			const client = yield* GithubAppClient
			const reviewerMention = reviewerMentionFor(Option.getOrUndefined(env.GITHUB_APP_SLUG))
			/** The login the App comments as; unknown without a slug, when any bot's comment is read. */
			const appBotLogin = Option.match(env.GITHUB_APP_SLUG, {
				onNone: () => undefined,
				onSome: (slug) => `${slug}[bot]`,
			})

			// Stamp the (low-cardinality) signature *result* on the active span. NEVER
			// records the signature value or the secret — only the outcome enum. The
			// operator-misconfig case (secret_not_configured) is kept distinct from a
			// genuine attacker `mismatch` so dashboards don't conflate the two.
			const annotateSignatureResult = (result: string) =>
				Effect.annotateCurrentSpan({
					"vcs.webhook.outcome": "rejected",
					"vcs.webhook.signature_result": result,
				})

			const signatureRejected = (result: string, message: string) =>
				Effect.gen(function* () {
					yield* annotateSignatureResult(result)
					return yield* new VcsWebhookSignatureError({ message })
				})

			const verifySignature = Effect.fn("GithubProvider.verifySignature")(
				function* (rawBody: string, signatureHeader: string | undefined) {
					const secret = webhookSecret
					if (Option.isNone(secret)) {
						yield* Effect.logWarning(
							"[GitHub] Webhook secret is not configured (GITHUB_APP_WEBHOOK_SECRET)",
						).pipe(Effect.annotateLogs({ provider: PROVIDER }))
						return yield* signatureRejected(
							"secret_not_configured",
							"GitHub webhook secret is not configured (GITHUB_APP_WEBHOOK_SECRET)",
						)
					}
					if (!signatureHeader) {
						return yield* signatureRejected(
							"missing_header",
							"Missing X-Hub-Signature-256 header",
						)
					}
					if (!Str.startsWith("sha256=")(signatureHeader)) {
						return yield* signatureRejected(
							"malformed_header",
							"Malformed X-Hub-Signature-256 header",
						)
					}
					const enc = new TextEncoder()
					const key = yield* Effect.tryPromise({
						try: () =>
							crypto.subtle.importKey(
								"raw",
								enc.encode(Redacted.value(secret.value)),
								{ name: "HMAC", hash: "SHA-256" },
								false,
								["sign"],
							),
						catch: () => "import_failed" as const,
					}).pipe(
						Effect.tapError(annotateSignatureResult),
						Effect.mapError(
							() =>
								new VcsWebhookSignatureError({ message: "Failed to import webhook secret" }),
						),
					)
					const mac = yield* Effect.tryPromise({
						try: () => crypto.subtle.sign("HMAC", key, enc.encode(rawBody)),
						catch: () => "compute_failed" as const,
					}).pipe(
						Effect.tapError(annotateSignatureResult),
						Effect.mapError(
							() =>
								new VcsWebhookSignatureError({
									message: "Failed to compute webhook signature",
								}),
						),
					)
					const expected = `sha256=${Buffer.from(mac).toString("hex")}`
					if (!secretsEqual(signatureHeader, expected)) {
						return yield* signatureRejected("mismatch", "Webhook signature mismatch")
					}
					yield* Effect.annotateCurrentSpan({ "vcs.webhook.signature_result": "ok" })
				},
				Effect.annotateSpans({ "vcs.provider": PROVIDER }),
			)

			const mapPush = (raw: unknown, now: number) =>
				Effect.gen(function* () {
					const payload = yield* parsePayload("push", decodePush(raw))
					const externalInstallationId = String(payload.installation.id)
					const externalRepoId = String(payload.repository.id)
					yield* Effect.annotateCurrentSpan({
						"vcs.provider.installation_id": externalInstallationId,
						"vcs.repository.external_id": externalRepoId,
						"vcs.push.forced": payload.forced ?? false,
					})
					if (!Str.startsWith("refs/heads/")(payload.ref)) {
						// Tag pushes and other non-branch refs aren't synced.
						yield* Effect.annotateCurrentSpan({
							"vcs.webhook.outcome": "skipped",
							"vcs.webhook.skip_reason": "non_branch_ref",
						})
						return []
					}
					const branch = Str.slice("refs/heads/".length)(payload.ref)
					yield* Effect.annotateCurrentSpan({ "vcs.push.branch": branch })
					// A force-push rewrote history; the commit payload is unreliable, so don't
					// ship it. Emit a single marker job and let the orchestrator re-walk the
					// branch (if it's one we sync) instead of ingesting the payload. Keeps the
					// rewrite handling in one place and avoids splitting commits we'd discard.
					if (payload.forced) {
						yield* Effect.annotateCurrentSpan({
							"vcs.webhook.outcome": "handled",
							"vcs.webhook.skip_reason": "force_push_marker",
						})
						const job: VcsSyncJob = {
							kind: "push",
							provider: PROVIDER,
							externalInstallationId,
							externalRepoId,
							branch,
							forced: true,
							commits: [],
						}
						return [job]
					}
					const commits: ReadonlyArray<CommitUpsertInput> = Arr.map(payload.commits ?? [], (c) => {
						const ts = c.timestamp ? finiteOrNull(timestampMs(c.timestamp)) : null
						return {
							sha: c.id,
							message: c.message,
							authorName: c.author?.name ?? null,
							authorEmail: c.author?.email ?? null,
							authorLogin: c.author?.username ?? null,
							// Push payloads carry only a committer username — no avatar URL —
							// so derive one from the login (see githubAvatarUrl) instead of
							// leaving it null and patching it up in the dashboard.
							authorAvatarUrl: githubAvatarUrl(c.url, c.author?.username ?? null),
							authoredAt: ts,
							committedAt: ts ?? now,
							htmlUrl: c.url,
						}
					})
					yield* Effect.annotateCurrentSpan({ "vcs.push.commit_count": commits.length })
					if (commits.length === 0) {
						yield* Effect.annotateCurrentSpan({
							"vcs.webhook.outcome": "skipped",
							"vcs.webhook.skip_reason": "no_commits",
						})
						return []
					}
					// A push is best-effort enrichment only — the per-branch commit backfill
					// remains the authoritative source for a repo's commit history.
					const makeJob = (slice: ReadonlyArray<CommitUpsertInput>): VcsSyncJob => ({
						kind: "push",
						provider: PROVIDER,
						externalInstallationId,
						externalRepoId,
						branch,
						commits: slice,
					})
					// Greedily pack commits into jobs that each stay under the queue cap.
					// The JSON byte length is a conservative proxy for the wire size
					// (CommitUpsertInput encodes 1:1, and the queue's v8 serialization is no
					// larger for this string-heavy shape). Each commit is always placed in a
					// job (guaranteed progress), so a lone commit bigger than the budget — a
					// pathologically huge message, which the branch's commit backfill re-fetches
					// in full anyway — gets its own job rather than stalling the loop.
					// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
					const envelopeJson = yield* encodeJson(makeJob([])).pipe(Effect.orDie)
					const jobs = Arr.map(packCommits(commits, Buffer.byteLength(envelopeJson)), makeJob)
					yield* Effect.annotateCurrentSpan({
						"vcs.webhook.outcome": "handled",
						"vcs.webhook.jobs": jobs.length,
					})
					return jobs
				})

			const mapInstallationEvent =
				(event: string, reasonFor: (action: string) => VcsInstallationSyncReason | null) =>
				(raw: unknown, audited: boolean) =>
					Effect.gen(function* () {
						const payload = yield* parsePayload(event, decodeInstallationEvent(raw))
						const externalInstallationId = String(payload.installation.id)
						yield* Effect.annotateCurrentSpan({
							"vcs.webhook.action": payload.action,
							"vcs.provider.installation_id": externalInstallationId,
						})
						const reason = reasonFor(payload.action)
						if (!reason) {
							// No sync for this action, but the audit log may still keep it.
							yield* Effect.annotateCurrentSpan(
								audited
									? { "vcs.webhook.outcome": "handled", "vcs.webhook.audit_only": true }
									: {
											"vcs.webhook.outcome": "skipped",
											"vcs.webhook.skip_reason": "unhandled_action",
										},
							)
							return []
						}
						yield* Effect.annotateCurrentSpan({ "vcs.webhook.outcome": "handled" })
						const job: VcsSyncJob = {
							kind: "installation-sync",
							provider: PROVIDER,
							externalInstallationId,
							reason,
						}
						return [job]
					})

			const mapInstallation = mapInstallationEvent("installation", installationReason)
			const mapInstallationRepositories = mapInstallationEvent("installation_repositories", (action) =>
				action === "added"
					? "repositories_added"
					: action === "removed"
						? "repositories_removed"
						: null,
			)
			// A repository made public or private re-lists the installation's repositories, so the stored
			// visibility (which decides what a pull request review may read) follows it at once.
			const mapRepositoryVisibility = mapInstallationEvent("repository", (action) =>
				action === "publicized" || action === "privatized" ? "repositories_added" : null,
			)

			// `create`/`delete` (ref_type=branch) → one branch-event job; tags are ignored.
			// The branch table mutates directly in the orchestrator (no GitHub call).
			const mapRefEvent = (action: "created" | "deleted") => (raw: unknown) =>
				Effect.gen(function* () {
					const payload = yield* parsePayload(
						action === "created" ? "create" : "delete",
						decodeRefEvent(raw),
					)
					const externalInstallationId = String(payload.installation.id)
					const externalRepoId = String(payload.repository.id)
					yield* Effect.annotateCurrentSpan({
						"vcs.provider.installation_id": externalInstallationId,
						"vcs.repository.external_id": externalRepoId,
					})
					if (payload.ref_type !== "branch") {
						yield* Effect.annotateCurrentSpan({
							"vcs.webhook.outcome": "skipped",
							"vcs.webhook.skip_reason": "non_branch_ref_event",
						})
						return []
					}
					yield* Effect.annotateCurrentSpan({
						"vcs.webhook.outcome": "handled",
						"vcs.push.branch": payload.ref,
					})
					const job: VcsSyncJob = {
						kind: "branch-event",
						provider: PROVIDER,
						externalInstallationId,
						externalRepoId,
						action,
						branch: payload.ref,
					}
					return [job]
				})

			// Actions that can change what a PR link means. `assigned`, `labeled`,
			// `review_requested` and the rest of GitHub's long tail carry nothing this
			// feature reads, and mapping them would enqueue a job per label click.
			//
			// The guard narrows rather than asserts, so the job's `action` union is
			// proved here instead of cast at the call site — GitHub sends `action` as
			// an open string and a new value must skip, not slip through mistyped.
			const PULL_REQUEST_ACTIONS = [
				"opened",
				"edited",
				"reopened",
				"closed",
				"synchronize",
				"ready_for_review",
			] as const
			type PullRequestAction = (typeof PULL_REQUEST_ACTIONS)[number]
			const isPullRequestAction = (action: string): action is PullRequestAction =>
				Arr.some(PULL_REQUEST_ACTIONS, (candidate) => candidate === action)

			const mapPullRequest = (raw: unknown) =>
				Effect.gen(function* () {
					const payload = yield* parsePayload("pull_request", decodePullRequest(raw))
					const externalInstallationId = String(payload.installation.id)
					const externalRepoId = String(payload.repository.id)
					yield* Effect.annotateCurrentSpan({
						"vcs.provider.installation_id": externalInstallationId,
						"vcs.repository.external_id": externalRepoId,
						"vcs.pull_request.number": payload.number,
						"vcs.pull_request.action": payload.action,
					})
					if (!isPullRequestAction(payload.action)) {
						yield* Effect.annotateCurrentSpan({
							"vcs.webhook.outcome": "skipped",
							"vcs.webhook.skip_reason": "unhandled_pull_request_action",
						})
						return []
					}
					const pr = payload.pull_request
					const merged = pr.merged ?? false
					// A malformed SHA is dropped, not rejected: the issue-link job does not
					// need it, and the review trigger treats its absence as "nothing to review".
					const headSha = Option.getOrUndefined(decodeGitShaOption(pr.head?.sha))
					const baseSha = Option.getOrUndefined(decodeGitShaOption(pr.base?.sha))
					const mergedAtMs = pr.merged_at ? finiteOrNull(timestampMs(pr.merged_at)) : null
					const updatedAtMs = pr.updated_at ? finiteOrNull(timestampMs(pr.updated_at)) : null
					yield* Effect.annotateCurrentSpan({
						"vcs.webhook.outcome": "handled",
						"vcs.pull_request.merged": merged,
					})
					const job: VcsSyncJob = {
						kind: "pull-request-event",
						provider: PROVIDER,
						externalInstallationId,
						externalRepoId,
						repoFullName: payload.repository.full_name,
						number: payload.number,
						action: payload.action,
						url: pr.html_url,
						title: pr.title ?? null,
						body: pr.body ?? null,
						authorLogin: pr.user?.login ?? null,
						...(pr.author_association === undefined
							? undefined
							: { authorAssociation: pr.author_association }),
						merged,
						mergeCommitSha: pr.merge_commit_sha ?? null,
						mergedAtMs,
						...(updatedAtMs === null ? undefined : { updatedAtMs }),
						...(pr.state === "open" || pr.state === "closed" ? { prState: pr.state } : undefined),
						...(headSha === undefined ? undefined : { headSha }),
						...(baseSha === undefined ? undefined : { baseSha }),
						...(pr.head?.ref === undefined ? undefined : { headRef: pr.head.ref }),
						...(pr.base?.ref === undefined ? undefined : { baseRef: pr.base.ref }),
						...(pr.draft === undefined || pr.draft === null ? undefined : { draft: pr.draft }),
						...(payload.action === "edited"
							? { baseChanged: payload.changes?.base !== undefined }
							: undefined),
						...(pr.head === undefined
							? undefined
							: { headRepoFullName: pr.head.repo?.full_name ?? null }),
					}
					return [job]
				})

			// A comment becomes a job only when it is new, on a pull request, written by a person, and
			// addressed to the reviewer; everything else is filtered here so the queue never carries it.
			const commentSkip = (reason: string) =>
				Effect.annotateCurrentSpan({
					"vcs.webhook.outcome": "skipped",
					"vcs.webhook.skip_reason": reason,
				}).pipe(Effect.as<ReadonlyArray<VcsSyncJob>>([]))

			/**
			 * A person ticked a box on one of our review comments. Only the App's own comments count,
			 * only a person's edit, and only an edit that changed a tagged "Before merge" box: GitHub
			 * also sends `edited` for every re-render the App does itself.
			 */
			const mapChecklistEdit = (payload: typeof IssueCommentPayload.Type) =>
				Effect.gen(function* () {
					const author = payload.comment.user
					const ours =
						author !== null &&
						author.type === "Bot" &&
						(appBotLogin === undefined || author.login === appBotLogin) &&
						Str.startsWith(PR_REVIEW_COMMENT_MARKER_PREFIX)(payload.comment.body ?? "")
					if (
						!ours ||
						payload.issue.pull_request === undefined ||
						payload.issue.pull_request === null
					)
						return yield* commentSkip("edit_not_review_comment")
					const editor = payload.sender
					if (editor === undefined || editor.type === "Bot")
						return yield* commentSkip("comment_by_bot")
					const before = payload.changes?.body?.from
					const ticks =
						before === undefined ? [] : mergeStepTickChanges(before, payload.comment.body ?? "")
					if (ticks.length === 0) return yield* commentSkip("checklist_unchanged")
					yield* Effect.annotateCurrentSpan({
						"vcs.webhook.outcome": "handled",
						"vcs.pull_request.number": payload.issue.number,
					})
					const job: VcsSyncJob = {
						kind: "pull-request-checklist",
						provider: PROVIDER,
						externalInstallationId: String(payload.installation.id),
						externalRepoId: String(payload.repository.id),
						repoFullName: payload.repository.full_name,
						number: payload.issue.number,
						commentId: String(payload.comment.id),
						editorLogin: editor.login,
						ticks,
					}
					return [job]
				})

			const mapIssueComment = (raw: unknown) =>
				Effect.gen(function* () {
					const payload = yield* parsePayload("issue_comment", decodeIssueComment(raw))
					const body = payload.comment.body ?? ""
					if (payload.action === "edited") return yield* mapChecklistEdit(payload)
					if (payload.action !== "created") return yield* commentSkip("comment_action")
					if (payload.issue.pull_request === undefined || payload.issue.pull_request === null)
						return yield* commentSkip("issue_comment_not_pull_request")
					if (payload.comment.user === null || payload.comment.user.type === "Bot")
						return yield* commentSkip("comment_by_bot")
					if (!mentionsReviewer(body, reviewerMention))
						return yield* commentSkip("comment_no_mention")
					yield* Effect.annotateCurrentSpan({
						"vcs.webhook.outcome": "handled",
						"vcs.pull_request.number": payload.issue.number,
					})
					const job: VcsSyncJob = {
						kind: "pull-request-comment",
						provider: PROVIDER,
						externalInstallationId: String(payload.installation.id),
						externalRepoId: String(payload.repository.id),
						repoFullName: payload.repository.full_name,
						number: payload.issue.number,
						commentId: String(payload.comment.id),
						surface: "conversation",
						authorLogin: payload.comment.user.login,
						authorAssociation: payload.comment.author_association ?? "NONE",
						body,
						url: payload.comment.html_url,
					}
					return [job]
				})

			const mapReviewComment = (raw: unknown) =>
				Effect.gen(function* () {
					const payload = yield* parsePayload(
						"pull_request_review_comment",
						decodeReviewComment(raw),
					)
					const body = payload.comment.body ?? ""
					if (payload.action !== "created") return yield* commentSkip("comment_action")
					if (payload.comment.user === null || payload.comment.user.type === "Bot")
						return yield* commentSkip("comment_by_bot")
					if (!mentionsReviewer(body, reviewerMention))
						return yield* commentSkip("comment_no_mention")
					yield* Effect.annotateCurrentSpan({
						"vcs.webhook.outcome": "handled",
						"vcs.pull_request.number": payload.pull_request.number,
					})
					const job: VcsSyncJob = {
						kind: "pull-request-comment",
						provider: PROVIDER,
						externalInstallationId: String(payload.installation.id),
						externalRepoId: String(payload.repository.id),
						repoFullName: payload.repository.full_name,
						number: payload.pull_request.number,
						commentId: String(payload.comment.id),
						surface: "review_thread",
						threadRootId: String(payload.comment.in_reply_to_id ?? payload.comment.id),
						authorLogin: payload.comment.user.login,
						authorAssociation: payload.comment.author_association ?? "NONE",
						body,
						url: payload.comment.html_url,
						...(payload.comment.path === undefined ? undefined : { path: payload.comment.path }),
						...(payload.comment.line === undefined || payload.comment.line === null
							? undefined
							: { line: payload.comment.line }),
					}
					return [job]
				})

			const workflowSkip = (reason: string) =>
				Effect.annotateCurrentSpan({
					"vcs.webhook.outcome": "skipped",
					"vcs.webhook.skip_reason": reason,
				}).pipe(Effect.as<ReadonlyArray<VcsSyncJob>>([]))

			/**
			 * A pull request's run that someone other than its author let go: approving a fork's
			 * workflows re-attempts the held run with the approver as `triggering_actor`, and a re-run
			 * does the same. A run held for approval completes as `action_required` and is no approval.
			 */
			const ciApproval = (payload: typeof WorkflowRunPayload.Type): ReadonlyArray<VcsSyncJob> => {
				const run = payload.workflow_run
				if (payload.action !== "in_progress" && payload.action !== "completed") return []
				if (!CI_APPROVAL_EVENTS.has(run.event) || run.conclusion === "action_required") return []
				const approver = run.triggering_actor
				const author = run.actor?.login
				const headSha = Option.getOrUndefined(decodeGitShaOption(run.head_sha))
				const headRepoFullName = run.head_repository?.full_name
				if (
					approver?.login === undefined ||
					approver.type === "Bot" ||
					author === undefined ||
					Str.toLowerCase(approver.login) === Str.toLowerCase(author) ||
					headSha === undefined ||
					!run.head_branch ||
					headRepoFullName === undefined
				)
					return []
				return [
					{
						kind: "pull-request-ci-approved",
						provider: PROVIDER,
						externalInstallationId: String(payload.installation.id),
						externalRepoId: String(payload.repository.id),
						repoFullName: payload.repository.full_name,
						runId: String(run.id),
						headSha,
						headBranch: run.head_branch,
						headRepoFullName,
						approverLogin: approver.login,
						authorLogin: author,
						pullRequestNumbers: Arr.map(run.pull_requests ?? [], (pr) => pr.number),
					},
				]
			}

			// A finished workflow run becomes the root span of its CI trace.
			const mapWorkflowRun = (raw: unknown) =>
				Effect.gen(function* () {
					const payload = yield* parsePayload("workflow_run", decodeWorkflowRun(raw))
					const run = payload.workflow_run
					yield* Effect.annotateCurrentSpan({
						"vcs.provider.installation_id": String(payload.installation.id),
						"vcs.repository.external_id": String(payload.repository.id),
						"vcs.webhook.action": payload.action,
					})
					const approval = ciApproval(payload)
					yield* Effect.annotateCurrentSpan({ "vcs.workflow.ci_approval": approval.length > 0 })
					if (payload.action !== "completed") {
						if (approval.length === 0) return yield* workflowSkip("workflow_not_completed")
						yield* Effect.annotateCurrentSpan({ "vcs.webhook.outcome": "handled" })
						return approval
					}
					const startedAtMs = optionalTimestampMs(run.run_started_at ?? run.created_at)
					const completedAtMs = optionalTimestampMs(run.updated_at)
					if (startedAtMs === null || completedAtMs === null)
						return yield* workflowSkip("workflow_unparseable_time")
					yield* Effect.annotateCurrentSpan({ "vcs.webhook.outcome": "handled" })
					const job: VcsSyncJob = {
						kind: "workflow-run",
						provider: PROVIDER,
						externalInstallationId: String(payload.installation.id),
						externalRepoId: String(payload.repository.id),
						repoFullName: payload.repository.full_name,
						runId: String(run.id),
						runAttempt: run.run_attempt ?? 1,
						runNumber: run.run_number,
						workflowName: run.name ?? run.path ?? "workflow",
						workflowPath: run.path ?? null,
						triggerEvent: run.event,
						conclusion: run.conclusion ?? null,
						headBranch: run.head_branch ?? null,
						headSha: run.head_sha ?? null,
						actorLogin: run.actor?.login ?? null,
						pullRequestNumbers: Arr.map(run.pull_requests ?? [], (pr) => pr.number),
						url: run.html_url,
						startedAtMs,
						completedAtMs: Num.ReducerMax.combine(startedAtMs, completedAtMs),
					}
					return [job, ...approval]
				})

			// A finished job becomes a child span of its run, with a span per step that ran.
			const mapWorkflowJob = (raw: unknown) =>
				Effect.gen(function* () {
					const payload = yield* parsePayload("workflow_job", decodeWorkflowJob(raw))
					const ciJob = payload.workflow_job
					yield* Effect.annotateCurrentSpan({
						"vcs.provider.installation_id": String(payload.installation.id),
						"vcs.repository.external_id": String(payload.repository.id),
						"vcs.webhook.action": payload.action,
					})
					if (payload.action !== "completed") return yield* workflowSkip("workflow_not_completed")
					const queuedAtMs = optionalTimestampMs(ciJob.created_at)
					const completedAtMs = optionalTimestampMs(ciJob.completed_at)
					if (queuedAtMs === null || completedAtMs === null)
						return yield* workflowSkip("workflow_unparseable_time")
					// A job skipped before it reached a runner has no start; it then spans nothing.
					const startedAtMs = optionalTimestampMs(ciJob.started_at) ?? completedAtMs
					// Steps that never ran carry no times and are left out.
					const steps = Arr.flatMap((ciJob.steps ?? []).slice(0, MAX_WORKFLOW_STEPS), (step) => {
						const stepStart = optionalTimestampMs(step.started_at)
						const stepEnd = optionalTimestampMs(step.completed_at)
						return stepStart === null || stepEnd === null
							? []
							: [
									{
										number: step.number,
										name: boundName(step.name),
										conclusion: step.conclusion ?? null,
										startedAtMs: stepStart,
										completedAtMs: Num.ReducerMax.combine(stepStart, stepEnd),
									},
								]
					})
					yield* Effect.annotateCurrentSpan({ "vcs.webhook.outcome": "handled" })
					const job: VcsSyncJob = {
						kind: "workflow-job",
						provider: PROVIDER,
						externalInstallationId: String(payload.installation.id),
						externalRepoId: String(payload.repository.id),
						repoFullName: payload.repository.full_name,
						runId: String(ciJob.run_id),
						runAttempt: ciJob.run_attempt ?? 1,
						jobId: String(ciJob.id),
						name: boundName(ciJob.name),
						workflowName: ciJob.workflow_name ?? null,
						conclusion: ciJob.conclusion ?? null,
						headBranch: ciJob.head_branch ?? null,
						headSha: ciJob.head_sha ?? null,
						runnerName: ciJob.runner_name ?? null,
						labels: ciJob.labels ?? [],
						url: ciJob.html_url ?? "",
						queuedAtMs,
						startedAtMs: Num.ReducerMax.combine(queuedAtMs, startedAtMs),
						completedAtMs: Num.ReducerMax.combineAll([queuedAtMs, startedAtMs, completedAtMs]),
						steps,
					}
					return [job]
				})

			// Dispatch a verified, parsed event to its mapper. Annotations (outcome /
			// skip_reason / identifiers) are made by each mapper onto the surrounding
			// `webhookToJobs` span.
			const mapEvent = (event: string | undefined, parsed: unknown, now: number, audited: boolean) =>
				Match.value(event).pipe(
					Match.when("push", () => mapPush(parsed, now)),
					Match.when("pull_request", () => mapPullRequest(parsed)),
					Match.when("issue_comment", () => mapIssueComment(parsed)),
					Match.when("pull_request_review_comment", () => mapReviewComment(parsed)),
					Match.when("installation", () => mapInstallation(parsed, audited)),
					Match.when("installation_repositories", () =>
						mapInstallationRepositories(parsed, audited),
					),
					Match.when("repository", () => mapRepositoryVisibility(parsed, audited)),
					Match.when("create", () => mapRefEvent("created")(parsed)),
					Match.when("delete", () => mapRefEvent("deleted")(parsed)),
					Match.when("workflow_run", () => mapWorkflowRun(parsed)),
					Match.when("workflow_job", () => mapWorkflowJob(parsed)),
					Match.orElse(() =>
						// ping and unhandled events are accepted no-ops, unless the audit log keeps them.
						Effect.annotateCurrentSpan(
							audited
								? { "vcs.webhook.outcome": "handled", "vcs.webhook.audit_only": true }
								: {
										"vcs.webhook.outcome": "skipped",
										"vcs.webhook.skip_reason": "unhandled_event",
									},
						).pipe(Effect.as([])),
					),
				)

			// The same delivery as an audit trail event, beside whatever jobs it made above. A payload
			// without its installation has no org to land in.
			const auditJob = (
				event: string | undefined,
				deliveryId: string | undefined,
				parsed: unknown,
				now: number,
			): ReadonlyArray<VcsSyncJob> =>
				Option.match(
					Option.all({
						installationId: decodeAuditInstallation(parsed).pipe(
							Option.map((payload) => String(payload.installation.id)),
						),
						auditEvent: githubAuditEvent({
							event,
							deliveryId,
							payload: parsed,
							receivedAtMs: now,
						}),
					}),
					{
						onNone: () => [],
						onSome: ({ installationId, auditEvent }) => {
							const forcedBranch = Option.getOrUndefined(githubForcedBranch(event, parsed))
							return [
								{
									kind: "audit-event",
									provider: PROVIDER,
									externalInstallationId: installationId,
									event: auditEvent,
									...(forcedBranch !== undefined ? { forcedBranch } : undefined),
								},
							]
						},
					},
				)

			const webhookToJobs = (input: VcsWebhookRequest) =>
				Effect.gen(function* () {
					yield* verifySignature(input.rawBody, input.headers[WEBHOOK_SIGNATURE_HEADER])
					const parsed = yield* decodeJsonBody(input.rawBody).pipe(
						Effect.mapError(() => parseError("Invalid JSON body")),
						Effect.tapError(() =>
							Effect.annotateCurrentSpan({
								"vcs.webhook.outcome": "rejected",
								"vcs.webhook.parse_error": "invalid_json",
							}),
						),
					)
					const now = yield* Clock.currentTimeMillis
					const event = input.headers["x-github-event"]
					const deliveryId = input.headers["x-github-delivery"]
					const audit = auditJob(event, deliveryId, parsed, now)
					const jobs = [...(yield* mapEvent(event, parsed, now, audit.length > 0)), ...audit]
					// Stamp the GitHub delivery id onto every job this webhook produced, so
					// the queue consumer's processMessage span can be correlated back to this
					// webhook's receive span (both carry `vcs.webhook.delivery_id`). Every
					// webhook-origin job kind (installation-sync / push / branch-event) carries
					// the optional field; Schema strips it from any kind that doesn't.
					const stamped = deliveryId ? Arr.map(jobs, (job) => ({ ...job, deliveryId })) : jobs
					// Status events carry GitHub's send time, which a redelivery keeps, to order them.
					const eventAt = deliveryId ? deliveryTimeMs(deliveryId, now) : now
					return Arr.map(stamped, (job) =>
						job.kind === "installation-sync" ? { ...job, eventAt } : job,
					)
				}).pipe(
					Effect.withSpan("GithubProvider.webhookToJobs", {
						attributes: {
							"vcs.provider": PROVIDER,
							"vcs.webhook.event": input.headers["x-github-event"] ?? "unknown",
						},
					}),
				)

			const fetchRepositories = (installation: VcsInstallation) =>
				client.listInstallationRepositories(installation.externalInstallationId).pipe(
					Effect.mapBoth({
						onSuccess: (repos): ReadonlyArray<RepoUpsertInput> =>
							Arr.map(repos, (r) => ({
								externalRepoId: String(r.id),
								owner: r.owner.login,
								name: r.name,
								fullName: r.full_name,
								defaultBranch: r.default_branch ?? "main",
								htmlUrl: r.html_url,
								isPrivate: r.private,
								isArchived: r.archived ?? false,
							})),
						onFailure: toVcsError,
					}),
				)

			const fetchCommits = (
				installation: VcsInstallation,
				repo: VcsRepositoryRef,
				opts: { readonly sinceMs: number; readonly untilMs?: number; readonly branch: string },
			) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					// GitHub's `since`/`until` filter by *committer* date (matching the
					// port's "committed since" contract) — a GitHub specific that stays here.
					const result = yield* client
						.listCommits(installation.externalInstallationId, repo.owner, repo.name, {
							sha: opts.branch,
							sinceIso: DateTime.formatIso(DateTime.makeUnsafe(opts.sinceMs)),
							...(!(opts.untilMs === undefined)
								? {
										untilIso: DateTime.formatIso(DateTime.makeUnsafe(opts.untilMs)),
									}
								: undefined),
						})
						.pipe(Effect.mapError(toVcsCommitError))
					const normalized = Arr.map(result.commits, (c) => normalizeFetchedCommit(c, now))
					if (result.complete) return { commits: normalized }
					// Cut short mid-walk (throttled, or at the per-invocation page budget):
					// resume from the oldest committer-date we got (a stable watermark —
					// re-fetching only the boundary, idempotently). A page-budget stop
					// continues immediately (no wait); a rate limit waits out its reset.
					// SAFE ONLY because GitHub's listing is newest-first, so a truncated
					// page is the descending-committer-date prefix of the window — `Math.min`
					// is order-agnostic, but the *coverage* of the truncated page is not.
					// See the ordering contract on `VcsProviderClient.fetchCommits`.
					const oldestMs =
						normalized.length > 0
							? Arr.reduce(normalized, Number.POSITIVE_INFINITY, (min, c) =>
									Num.ReducerMin.combine(min, c.committedAt),
								)
							: (opts.untilMs ?? now)
					return {
						commits: normalized,
						next: {
							untilMs: oldestMs,
							reason: result.reason,
							retryAfterSeconds:
								result.reason === "rate-limited" ? result.retryAfterSeconds : 0,
						},
					}
				})

			const fetchCommit = (installation: VcsInstallation, repo: VcsRepositoryRef, sha: GitCommitSha) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					return yield* client
						.getCommit(installation.externalInstallationId, repo.owner, repo.name, sha)
						.pipe(
							// The client answers none for a SHA this repo lacks (404) or that names
							// nothing (422): "look in the next repo", not a failure.
							Effect.mapBoth({
								onSuccess: Option.map((commit) => normalizeFetchedCommit(commit, now)),
								onFailure: toVcsCommitError,
							}),
						)
				})

			const fetchBranches = (installation: VcsInstallation, repo: VcsRepositoryRef) =>
				client.listBranches(installation.externalInstallationId, repo.owner, repo.name).pipe(
					Effect.mapBoth({
						onSuccess: (
							result,
						): { branches: ReadonlyArray<BranchUpsertInput>; truncated: boolean } => ({
							// Names + head only — which branch is "default" is the repo layer's
							// concern (a display hint it derives from the repo's defaultBranch).
							branches: Arr.map(result.branches, (b) => ({
								name: b.name,
								headSha: b.commit.sha,
							})),
							truncated: result.truncated,
						}),
						onFailure: toVcsError,
					}),
				)

			// GitHub reports open/closed in `state` and merged-ness separately in
			// `merged_at`, so a merged PR arrives as `state: "closed"`. Collapsing the
			// two here is the same rule `mapPullRequest` applies to a webhook payload —
			// the port only ever speaks the three-way `PullRequestLinkState`.
			const normalizePullRequest = (pr: GithubApiPullRequest): PullRequestSummary => {
				const mergedAtMs = pr.merged_at === null ? null : timestampMs(pr.merged_at)
				const merged = mergedAtMs !== null && Number.isFinite(mergedAtMs)
				const updatedAtMs = timestampMs(pr.updated_at)
				return {
					number: pr.number,
					title: pr.title,
					url: pr.html_url,
					authorLogin: pr.user?.login ?? null,
					state: merged ? "merged" : pr.state === "closed" ? "closed" : "open",
					headRef: pr.head.ref,
					baseRef: pr.base.ref,
					isDraft: pr.draft ?? false,
					updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
					mergedAtMs: merged ? mergedAtMs : null,
					mergeCommitSha: pr.merge_commit_sha,
				}
			}

			const fetchPullRequests: VcsProviderClient["fetchPullRequests"] = (installation, repo, opts) =>
				client
					.listPullRequests(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						opts.limit,
						opts.head,
						opts.state,
					)
					.pipe(
						Effect.mapBoth({
							onSuccess: (prs) => Arr.map(prs, normalizePullRequest),
							onFailure: toVcsError,
						}),
					)

			// Rule insights keep a window GitHub picks (hour, day, week): the smallest that covers the
			// cursor. Past `RULE_SUITE_PAGES` pages the oldest refusals stay unread, and the read says so.
			const fetchRefusedPushes: VcsProviderClient["fetchRefusedPushes"] = Effect.fn(
				"GithubProvider.fetchRefusedPushes",
			)(function* (installation, repo, opts) {
				const age = Num.subtract(opts.nowMs, opts.sinceMs)
				const timePeriod = age <= 3_600_000 ? "hour" : age <= 86_400_000 ? "day" : "week"
				const readPage = (page: number) =>
					client.listFailedRuleSuites(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						timePeriod,
						page,
					)
				// Newest first: a page that reaches the cursor, or a short one, is the last.
				const readFrom = (
					page: number,
					read: ReadonlyArray<GithubApiRuleSuite>,
				): Effect.Effect<ReadonlyArray<GithubApiRuleSuite>, RepositoryListingError> =>
					readPage(page).pipe(
						Effect.flatMap((found) => {
							const all = Arr.appendAll(read, found)
							const last =
								page >= RULE_SUITE_PAGES ||
								found.length < RULE_SUITE_PAGE_SIZE ||
								Arr.some(found, (suite) => timestampMs(suite.pushed_at) <= opts.sinceMs)
							return last ? Effect.succeed(all) : readFrom(Num.increment(page), all)
						}),
					)
				const suites = yield* readFrom(1, [])
				const fresh = Arr.filter(suites, (suite) => timestampMs(suite.pushed_at) > opts.sinceMs)
				// The rules that failed, for the newest suites only (the ones an alert fires on); a failed
				// read leaves the reason out.
				const events = yield* Effect.forEach(
					Arr.reverse(fresh),
					(suite, index) =>
						(index >= Num.subtract(fresh.length, RULE_SUITE_DETAILS)
							? client
									.getRuleSuite(
										installation.externalInstallationId,
										repo.owner,
										repo.name,
										suite.id,
									)
									.pipe(
										Effect.map((detail) =>
											Arr.map(
												Arr.filter(
													detail.rule_evaluations ?? [],
													// A rule in evaluate (dry-run) mode failed but did not block the push.
													(rule) =>
														rule.result === "fail" &&
														(rule.enforcement === undefined ||
															rule.enforcement === "active"),
												),
												(rule) => rule.rule_type,
											),
										),
										Effect.orElseSucceed(() => Arr.empty<string>()),
									)
							: Effect.succeed(Arr.empty<string>())
						).pipe(
							Effect.map((failedRules) =>
								githubRuleSuiteAuditEvent({
									account: installation.accountLogin,
									repositoryFullName: repo.fullName,
									suite: {
										id: suite.id,
										actorId: suite.actor_id,
										actorName: suite.actor_name,
										ref: suite.ref,
										pushedAt: suite.pushed_at,
										beforeSha: suite.before_sha,
										afterSha: suite.after_sha,
									},
									failedRules,
								}),
							),
						),
					{ concurrency: 4 },
				)
				const newest = Arr.reduce(fresh, Number.NEGATIVE_INFINITY, (max, suite) =>
					Num.ReducerMax.combine(max, timestampMs(suite.pushed_at)),
				)
				yield* Effect.annotateCurrentSpan({
					"vcs.rule_suites.time_period": timePeriod,
					"vcs.rule_suites.read": suites.length,
					"vcs.rule_suites.refused": fresh.length,
				})
				return {
					events: Arr.getSomes(events),
					newestMs: Number.isFinite(newest) ? newest : undefined,
					truncated: fresh.length === Num.multiply(RULE_SUITE_PAGES, RULE_SUITE_PAGE_SIZE),
				}
			}, Effect.mapError(toVcsError))

			const fetchPullRequest: VcsProviderClient["fetchPullRequest"] = (installation, repo, number) =>
				client
					.getPullRequest(installation.externalInstallationId, repo.owner, repo.name, number)
					.pipe(
						// The client already turns a 404 into `null` — no such PR in this
						// repo is an expected answer, not a failure.
						Effect.mapBoth({
							onSuccess: (pr) =>
								pr === null
									? Option.none<PullRequestSummary>()
									: Option.some(normalizePullRequest(pr)),
							onFailure: toVcsError,
						}),
					)

			const searchCode: VcsProviderClient["searchCode"] = (installation, repo, query, opts) =>
				client
					.searchCode(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						query,
						opts.path,
						opts.limit,
					)
					.pipe(
						Effect.mapBoth({
							onSuccess: (result) =>
								Arr.map(result.items, (item) => ({
									path: item.path,
									sha: item.sha,
									htmlUrl: item.html_url,
									snippets: Arr.map(item.text_matches ?? [], (match) => match.fragment),
								})),
							onFailure: toVcsError,
						}),
					)

			const fetchSourceFile: VcsProviderClient["fetchSourceFile"] = (installation, repo, path, ref) =>
				client
					.getSourceFile(installation.externalInstallationId, repo.owner, repo.name, path, ref)
					.pipe(
						Effect.mapBoth({
							onSuccess: Option.map((file) => ({
								path: file.path,
								sha: file.sha,
								htmlUrl: file.html_url ?? `${repo.owner}/${repo.name}/${file.path}`,
								size: file.size,
								content:
									file.encoding === "base64"
										? Buffer.from(
												Str.replace(/\s/g, "")(file.content),
												"base64",
											).toString("utf8")
										: file.content,
							})),
							onFailure: toVcsCommitError,
						}),
					)

			const fetchTreeFiles: VcsProviderClient["fetchTreeFiles"] = (installation, repo, commitSha) =>
				client
					.getRecursiveTree(installation.externalInstallationId, repo.owner, repo.name, commitSha)
					.pipe(
						Effect.mapBoth({
							onSuccess: (listing) => ({
								truncated: listing.truncated,
								files: Arr.flatMap(listing.tree, (entry) =>
									entry.type === "blob"
										? [{ path: entry.path, sha: entry.sha, size: entry.size ?? 0 }]
										: [],
								),
							}),
							onFailure: toVcsCommitError,
						}),
					)

			const fetchBlobText: VcsProviderClient["fetchBlobText"] = (
				installation,
				repo,
				blobSha,
				maxBytes,
			) =>
				client
					.getBlobText(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						blobSha,
						maxBytes,
					)
					.pipe(Effect.mapError(toVcsCommitError))

			const resolveRef: VcsProviderClient["resolveRef"] = (installation, repo, ref) =>
				client.getCommit(installation.externalInstallationId, repo.owner, repo.name, ref).pipe(
					// None when the ref is absent (404) or parses but names nothing (422).
					Effect.mapBoth({
						onSuccess: Option.map((commit) => commit.sha),
						onFailure: toVcsCommitError,
					}),
				)

			// GitHub's `size` is KiB of the packed repository.
			const repositorySizeBytes: VcsProviderClient["repositorySizeBytes"] = (installation, repo) =>
				client.getRepositorySizeKib(installation.externalInstallationId, repo.owner, repo.name).pipe(
					Effect.mapBoth({
						onSuccess: (kib) => Num.multiply(kib, 1024),
						onFailure: toVcsCommitError,
					}),
				)

			const normalizeFileStatus = (status: string): PullRequestFile["status"] => {
				switch (status) {
					case "added":
					case "modified":
					case "removed":
					case "renamed":
					case "copied":
					case "changed":
					case "unchanged":
						return status
					default:
						return "changed"
				}
			}

			const fetchPullRequestFiles: VcsProviderClient["fetchPullRequestFiles"] = (
				installation,
				repo,
				number,
			) =>
				client
					.listPullRequestFiles(installation.externalInstallationId, repo.owner, repo.name, number)
					.pipe(
						Effect.mapBoth({
							onSuccess: ({ files, truncated }) => ({
								files: Arr.map(files, (file): PullRequestFile => ({
									path: file.filename,
									previousPath: file.previous_filename ?? null,
									status: normalizeFileStatus(file.status),
									additions: file.additions,
									deletions: file.deletions,
									patch: file.patch ?? null,
								})),
								truncated,
							}),
							onFailure: toVcsError,
						}),
					)

			const fetchReviewThreads: VcsProviderClient["fetchReviewThreads"] = (
				installation,
				repo,
				number,
			) =>
				client
					.listReviewThreads(installation.externalInstallationId, repo.owner, repo.name, number)
					.pipe(
						Effect.mapBoth({
							onSuccess: (threads) =>
								Arr.map(threads, (thread): PullRequestReviewThread => ({
									id: thread.id,
									isResolved: thread.isResolved,
									...(thread.resolvedBy == null
										? undefined
										: { resolvedBy: thread.resolvedBy.login }),
									...((thread.comments.totalCount ?? 0) > thread.comments.nodes.length
										? { commentsTruncated: true }
										: undefined),
									comments: Arr.map(thread.comments.nodes, (comment) => {
										const count = (content: string) =>
											Arr.findFirst(
												comment.reactionGroups ?? [],
												(group) => group.content === content,
											).pipe(
												Option.map((group) => group.reactors.totalCount),
												Option.getOrElse(() => 0),
											)
										return {
											commentId:
												comment.databaseId === null
													? null
													: String(comment.databaseId),
											author: comment.author?.login ?? "(deleted user)",
											isBot: comment.author?.__typename === "Bot",
											body: comment.body,
											thumbsUp: count("THUMBS_UP"),
											thumbsDown: count("THUMBS_DOWN"),
										}
									}),
								})),
							onFailure: toVcsError,
						}),
					)

			// Needs `pull_requests: write`, like the comments it hides.
			const hideEarlierComments: VcsProviderClient["hideEarlierComments"] = (
				installation,
				repo,
				input,
			) =>
				client
					.minimizeEarlierComments(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						input.number,
						input.prefix,
						input.keep,
					)
					.pipe(Effect.mapError(toVcsError))

			const resolveReviewThread: VcsProviderClient["resolveReviewThread"] = (
				installation,
				repo,
				input,
			) =>
				client
					.replyToReviewComment(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						input.number,
						input.commentId,
						input.reply,
					)
					.pipe(
						Effect.andThen(
							client.resolveReviewThread(installation.externalInstallationId, input.threadId),
						),
						Effect.mapError(toVcsError),
					)

			const fetchChangesSince: VcsProviderClient["fetchChangesSince"] = (installation, repo, input) => {
				const compare = (base: string, head: string) =>
					client.compareCommits(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						base,
						head,
					)
				const changes = (comparison: GithubComparison): ReadonlyArray<FileChange> =>
					Arr.map(comparison.files ?? [], (file) => ({
						path: file.filename,
						status: file.status,
						previousPath: file.previous_filename,
						patch: file.patch,
					}))
				return compare(input.previousHead, input.head).pipe(
					Effect.flatMap((forward): Effect.Effect<PullRequestDelta, GithubAppError> => {
						// The earlier head is an ancestor: the three-dot diff is exactly what the push added.
						if (forward.status === "ahead" || forward.status === "identical")
							return Effect.succeed({
								rewritten: false,
								paths: forward.truncated
									? undefined
									: Arr.map(forward.files ?? [], (file) => file.filename),
							})
						// Rewritten history: the forward diff would carry everything the new base moved.
						// Diff each head against the base and keep the files whose change differs.
						const base = input.base
						if (base === undefined) return Effect.succeed({ rewritten: true, paths: undefined })
						return Effect.all([compare(base, input.previousHead), compare(base, input.head)], {
							concurrency: 2,
						}).pipe(
							Effect.map(([before, after]) => ({
								rewritten: true,
								paths:
									before.truncated || after.truncated
										? undefined
										: rangeDiffPaths(changes(before), changes(after)),
							})),
						)
					}),
					Effect.mapError(toVcsError),
				)
			}

			const fetchPullRequestHead: VcsProviderClient["fetchPullRequestHead"] = (
				installation,
				repo,
				number,
			) =>
				client
					.getPullRequestHead(installation.externalInstallationId, repo.owner, repo.name, number)
					.pipe(
						Effect.flatMap((pr) => {
							const headSha = decodeGitShaOption(pr.head.sha)
							const baseSha = decodeGitShaOption(pr.base.sha)
							return Option.isNone(headSha) || Option.isNone(baseSha)
								? Effect.fail(
										new GithubAppError({
											message: "Pull request carries a malformed commit sha",
										}),
									)
								: Effect.succeed<PullRequestHead>({
										number: pr.number,
										title: pr.title,
										url: pr.html_url,
										body: pr.body ?? null,
										authorLogin: pr.user?.login ?? null,
										state: pr.state,
										draft: pr.draft ?? false,
										headSha: headSha.value,
										headRef: pr.head.ref,
										baseSha: baseSha.value,
										baseRef: pr.base.ref,
										headRepoFullName: pr.head.repo?.full_name ?? null,
									})
						}),
						Effect.mapError(toVcsError),
					)

			const postPullRequestReply: VcsProviderClient["postPullRequestReply"] = (
				installation,
				repo,
				input,
			) =>
				(input.threadRootId === undefined
					? client.createIssueComment(
							installation.externalInstallationId,
							repo.owner,
							repo.name,
							input.number,
							input.body,
						)
					: client.replyToReviewComment(
							installation.externalInstallationId,
							repo.owner,
							repo.name,
							input.number,
							input.threadRootId,
							input.body,
						)
				).pipe(
					Effect.mapBoth({
						onSuccess: (comment) => ({ url: comment.html_url }),
						onFailure: toVcsError,
					}),
				)

			const reactToComment: VcsProviderClient["reactToComment"] = (installation, repo, input) =>
				client
					.addCommentReaction(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						input.surface,
						input.commentId,
						input.content,
					)
					.pipe(Effect.mapError(toVcsError))

			const fetchCommenterPermission: VcsProviderClient["fetchCommenterPermission"] = (
				installation,
				repo,
				login,
			) =>
				client
					.getCollaboratorPermission(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						login,
					)
					.pipe(Effect.mapError(toVcsError))

			const commitFiles: VcsProviderClient["commitFiles"] = (installation, repo, input) =>
				client
					.commitFiles(installation.externalInstallationId, repo.owner, repo.name, input)
					.pipe(Effect.mapError(toVcsError))

			const fetchPullRequestContext: VcsProviderClient["fetchPullRequestContext"] = (
				installation,
				repo,
				number,
			) =>
				client
					.getPullRequestContext(installation.externalInstallationId, repo.owner, repo.name, number)
					.pipe(
						Effect.mapBoth({
							onSuccess: (raw): PullRequestContext => ({
								commits: Arr.map(raw.commits, (commit) => ({
									sha: commit.sha,
									message: commit.commit.message,
								})),
								comments: Arr.map(raw.comments, (comment) => ({
									author: comment.user?.login ?? "(deleted user)",
									path: comment.path ?? null,
									line: comment.line ?? null,
									body: comment.body ?? "",
								})),
								checks: Arr.map(raw.checks, (check) => ({
									name: check.name,
									status: check.status,
									conclusion: check.conclusion,
									title: check.output?.title ?? null,
								})),
							}),
							onFailure: toVcsError,
						}),
					)

			/** Repository permissions that let a person push, as GitHub's collaborator permission names them. */
			const pushPermissions: ReadonlySet<string> = new Set(["admin", "maintain", "write"])

			/** Dismiss every approval this App gave the pull request that still stands. */
			const withdrawApprovals = Effect.fn("GithubProvider.withdrawApprovals")(function* (
				externalInstallationId: string,
				repo: VcsRepositoryRef,
				number: number,
				reason: string,
				keepHead?: string,
			) {
				// Without the App's login its own reviews cannot be told apart, so none is dismissed.
				if (appBotLogin === undefined) return "unsupported" as const
				const { items: reviews, truncated } = yield* client.listPullRequestReviews(
					externalInstallationId,
					repo.owner,
					repo.name,
					number,
				)
				// The newest reviews are the ones missing: saying "withdrawn" could leave an approval up.
				if (truncated) {
					return yield* new GithubAppError({
						message: "Too many reviews on the pull request to find every approval",
					})
				}
				const standing = Arr.filter(
					reviews,
					(review) =>
						review.state === "APPROVED" &&
						review.user?.login === appBotLogin &&
						(keepHead === undefined || review.commit_id !== keepHead),
				)
				yield* Effect.forEach(
					standing,
					(review) =>
						client.dismissPullRequestReview(
							externalInstallationId,
							repo.owner,
							repo.name,
							number,
							review.id,
							`Maple no longer approves this pull request: ${reason}.`,
						),
					{ discard: true },
				)
				yield* Effect.annotateCurrentSpan("vcs.pull_request.approvals_dismissed", standing.length)
				return "withdrawn" as const
			})

			/**
			 * Approve the reviewed head, or withdraw an earlier approval. The report said the change is
			 * safe; the pull request itself is read again here, because only it knows whether the head is
			 * still the one reviewed and whether its author could push the change themselves. An
			 * approval for an outside author would let a stranger's diff talk its way to a merge.
			 * Only a pull request into the default branch is approved: the review read the rules and
			 * the diff against that branch, and another base merges something else.
			 */
			const applyApproval = Effect.fn("GithubProvider.applyApproval")(function* (
				installation: VcsInstallation,
				repo: VcsRepositoryRef,
				publication: PullRequestReviewPublication,
			) {
				const approval = publication.approval
				if (approval === undefined) return undefined
				const id = installation.externalInstallationId
				if (approval.action === "withdraw") {
					return yield* withdrawApprovals(id, repo, publication.number, approval.reason)
				}
				// An approval Maple could not later find and withdraw is one it must not give.
				if (appBotLogin === undefined) return "unsupported" as const
				const pull = yield* client.getPullRequestHead(id, repo.owner, repo.name, publication.number)
				if (pull.state !== "open") return "not_open" as const
				if (pull.draft === true) return "draft" as const
				if (pull.head.sha !== publication.headSha) return "head_moved" as const
				// The review read the diff against one base: retargeted since, the pull request merges
				// something else. A review that recorded no base vouches for none.
				if (approval.baseSha === undefined || pull.base.sha !== approval.baseSha) {
					return "base_moved" as const
				}
				// An unknown default branch reads as a different one.
				const defaultBranch = pull.base.repo?.default_branch
				if (defaultBranch === undefined || pull.base.ref !== defaultBranch) {
					return "base_not_default" as const
				}
				const author = pull.user?.login
				if (author === undefined || author === appBotLogin) return "untrusted_author" as const
				const permission = yield* client.getCollaboratorPermission(id, repo.owner, repo.name, author)
				if (!pushPermissions.has(permission)) return "untrusted_author" as const
				// Past the page cap a later withdrawal could not find this approval among the reviews.
				const reviews = yield* client.listPullRequestReviews(
					id,
					repo.owner,
					repo.name,
					publication.number,
				)
				if (reviews.truncated || reviews.items.length >= MAX_REVIEWS_BEFORE_APPROVAL) {
					return "too_many_reviews" as const
				}
				const approved = yield* client.createPullRequestReview(
					id,
					repo.owner,
					repo.name,
					publication.number,
					{ commitId: publication.headSha, body: approval.body, comments: [], event: "APPROVE" },
				)
				if (Option.isNone(approved)) {
					return yield* new GithubAppError({ message: "GitHub refused the approval", status: 422 })
				}
				return "approved" as const
			})

			const withdrawPullRequestApprovals: VcsProviderClient["withdrawPullRequestApprovals"] = (
				installation,
				repo,
				input,
			) =>
				Effect.gen(function* () {
					const id = installation.externalInstallationId
					// An event about a head the pull request has moved past arrived late: whatever Maple
					// approved since describes a newer head, so it stands.
					if (input.keepHead !== undefined && appBotLogin !== undefined) {
						const pull = yield* client.getPullRequestHead(id, repo.owner, repo.name, input.number)
						if (pull.head.sha !== input.keepHead) return "stale" as const
					}
					return yield* withdrawApprovals(id, repo, input.number, input.reason, input.keepHead)
				}).pipe(
					Effect.mapError(toVcsError),
					Effect.withSpan("GithubProvider.withdrawPullRequestApprovals", {
						attributes: {
							"vcs.owner.name": repo.owner,
							"vcs.repository.name": repo.name,
							"vcs.pull_request.number": input.number,
						},
					}),
				)

			// The check run first: it is what the PR's checks tab shows and it never fails on a bad
			// line. Then the summary comment, always, replacing the review's "reviewing" notice. Then the
			// inline notes, which are dropped if GitHub refuses them: the comment already carries
			// every finding.
			const publishPullRequestReview: VcsProviderClient["publishPullRequestReview"] = (
				installation,
				repo,
				publication,
			) =>
				Effect.gen(function* () {
					// Optional: an installation that has not granted `checks: write` (an App registered
					// before reviews existed, or a permission update not yet accepted) answers 403. The
					// summary comment only needs `pull_requests: write`, so the review still lands.
					const checkRun = yield* client
						.upsertCheckRun(installation.externalInstallationId, repo.owner, repo.name, {
							name: publication.checkName,
							headSha: publication.headSha,
							state: { status: "completed", conclusion: publication.conclusion },
							title: publication.title,
							summary: publication.summary,
							annotations: publication.annotations,
						})
						.pipe(
							Effect.map((run): { id: number | null; html_url: string | null } => ({
								id: run.id,
								html_url: run.html_url,
							})),
							Effect.catchTag("@maple/backend/vcs/GithubAppError", (error) =>
								// A secondary rate limit is also a 403, but carries a retry time.
								error.status === 403 && error.retryAfterSeconds === undefined
									? Effect.annotateCurrentSpan(
											"vcs.pull_request.check_run_skipped",
											"no_checks_permission",
										).pipe(
											Effect.andThen(
												Effect.logWarning(
													"[GitHub] installation has not granted checks: write; posting the review without a check run",
												),
											),
											Effect.as({ id: null, html_url: null }),
										)
									: Effect.fail(error),
							),
						)
					const comment = yield* client.upsertIssueComment(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						publication.number,
						publication.summaryComment.marker,
						publication.summaryComment.body,
					)
					yield* Effect.annotateCurrentSpan({
						"vcs.pull_request.check_run_id": checkRun.id ?? "none",
						"vcs.pull_request.comment_id": comment?.id ?? "none",
					})
					const published = {
						checkRunUrl: checkRun.html_url,
						commentUrl: comment?.html_url ?? null,
						inlineComments: [] as ReadonlyArray<{ key: string; commentId: string }>,
					}
					if (publication.comments.length === 0 && publication.reviewBody === null) {
						return { ...published, reviewUrl: null }
					}
					// A line outside the diff is a 422 for the whole review, so each comment is checked
					// against the diff first and only the ones it cannot carry are dropped; the summary
					// comment still has them. A failed read of the diff leaves the comments as they are.
					const patches = yield* client
						.listPullRequestFiles(
							installation.externalInstallationId,
							repo.owner,
							repo.name,
							publication.number,
						)
						.pipe(
							Effect.map(
								({ files }): ReadonlyMap<string, string | undefined> =>
									new Map(Arr.map(files, (file) => [file.filename, file.patch])),
							),
							Effect.option,
						)
					const { anchored: comments, dropped } = Option.isSome(patches)
						? anchorComments(publication.comments, patches.value)
						: { anchored: publication.comments, dropped: [] }
					yield* Effect.annotateCurrentSpan(
						"vcs.pull_request.review_comments_unanchored",
						dropped.length,
					)
					if (comments.length === 0) return { ...published, reviewUrl: null }
					const body =
						dropped.length === 0
							? (publication.reviewBody ?? "")
							: Str.trim(
									`${publication.reviewBody ?? ""}\n\n${dropped.length} ${dropped.length === 1 ? "finding sits" : "findings sit"} outside this diff and ${dropped.length === 1 ? "is" : "are"} only in the summary comment.`,
								)
					// Anything the check could not see (a head that moved since) still falls back whole.
					const review = yield* client.createPullRequestReview(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						publication.number,
						{
							commitId: publication.headSha,
							body,
							comments,
						},
					)
					if (Option.isNone(review)) {
						yield* Effect.annotateCurrentSpan("vcs.pull_request.review_comments_rejected", true)
						return { ...published, reviewUrl: null }
					}
					yield* Effect.annotateCurrentSpan("vcs.pull_request.review_id", review.value.id)
					// GitHub lists a review's comments in the order they were submitted; pair them back
					// to their keys by position, checking the path so a mismatch pairs nothing.
					const listed = yield* client
						.listReviewComments(
							installation.externalInstallationId,
							repo.owner,
							repo.name,
							publication.number,
							review.value.id,
						)
						.pipe(Effect.orElseSucceed(() => []))
					const inlineComments = Arr.flatMap(comments, (submitted, index) => {
						const posted = listed[index]
						return submitted.key !== undefined &&
							posted !== undefined &&
							posted.path === submitted.path
							? [{ key: submitted.key, commentId: String(posted.id) }]
							: []
					})
					return { ...published, inlineComments, reviewUrl: review.value.html_url ?? null }
				}).pipe(
					// Last, and never the publish's failure: the review is already posted, and a refused
					// approval leaves the pull request where it was, waiting for a person.
					Effect.zipWith(
						applyApproval(installation, repo, publication).pipe(
							Effect.tap((outcome) =>
								outcome === undefined
									? Effect.void
									: Effect.annotateCurrentSpan("vcs.pull_request.approval", outcome),
							),
							Effect.catchTag("@maple/backend/vcs/GithubAppError", (error) =>
								Effect.annotateCurrentSpan("vcs.pull_request.approval", "error").pipe(
									Effect.andThen(
										Effect.logWarning(
											"[GitHub] could not apply the review's approval",
										).pipe(
											Effect.annotateLogs({
												status: error.status ?? "none",
												error: error.message,
											}),
										),
									),
									Effect.as(undefined),
								),
							),
						),
						(published, approval) =>
							approval === undefined ? published : { ...published, approval },
					),
					Effect.mapError(toVcsError),
					// One span over the three posts, so each step's outcome lands on the publish itself.
					Effect.withSpan("GithubProvider.publishPullRequestReview", {
						attributes: {
							"vcs.owner.name": repo.owner,
							"vcs.repository.name": repo.name,
							"vcs.pull_request.number": publication.number,
							"vcs.pull_request.review_comments": publication.comments.length,
						},
					}),
				)

			const writePullRequestSummaryComment: VcsProviderClient["writePullRequestSummaryComment"] = (
				installation,
				repo,
				input,
			) =>
				client
					.upsertIssueComment(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						input.number,
						input.marker,
						input.body,
					)
					.pipe(
						Effect.mapBoth({
							onSuccess: (comment) => ({ url: comment?.html_url ?? null }),
							onFailure: toVcsError,
						}),
						Effect.withSpan("GithubProvider.writePullRequestSummaryComment", {
							attributes: {
								"vcs.owner.name": repo.owner,
								"vcs.repository.name": repo.name,
								"vcs.pull_request.number": input.number,
							},
						}),
					)

			const writePullRequestCheck: VcsProviderClient["writePullRequestCheck"] = (
				installation,
				repo,
				input,
			) =>
				client
					.upsertCheckRun(installation.externalInstallationId, repo.owner, repo.name, {
						...input,
						annotations: [],
					})
					.pipe(
						Effect.mapBoth({
							onSuccess: (run) => ({ url: run.html_url }),
							onFailure: toVcsError,
						}),
						Effect.withSpan("GithubProvider.writePullRequestCheck", {
							attributes: {
								"vcs.owner.name": repo.owner,
								"vcs.repository.name": repo.name,
								"vcs.check_run.status": input.state.status,
							},
						}),
					)

			const fetchCloneCredentials: VcsProviderClient["fetchCloneCredentials"] = (installation, repo) =>
				client
					.mintCloneCredentials(installation.externalInstallationId, repo.owner, repo.name)
					.pipe(Effect.mapError(toVcsCommitError))

			const streamWorkflowJobLog: VcsProviderClient["streamWorkflowJobLog"] = (
				installation,
				repo,
				jobId,
			) =>
				client
					.streamJobLog(installation.externalInstallationId, repo.owner, repo.name, jobId)
					.pipe(Stream.mapError(toVcsCommitError))

			const canReadRuleSuites: VcsProviderClient["canReadRuleSuites"] = (installation) =>
				client
					.canReadAdministration(installation.externalInstallationId)
					.pipe(Effect.mapError(toVcsCommitError))

			const canReadWorkflowLogs: VcsProviderClient["canReadWorkflowLogs"] = (installation) =>
				client
					.canReadActions(installation.externalInstallationId)
					.pipe(Effect.mapError(toVcsCommitError))

			const fetchWorkflowJobAnnotations: VcsProviderClient["fetchWorkflowJobAnnotations"] = (
				installation,
				repo,
				jobId,
			) =>
				client
					.listCheckRunAnnotations(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						jobId,
					)
					.pipe(
						Effect.mapBoth({
							onSuccess: (annotations) =>
								Arr.flatMap(annotations, (annotation) =>
									annotation.message === null || annotation.message === undefined
										? []
										: [
												{
													level: annotation.annotation_level ?? "failure",
													message: annotation.message,
													title: annotation.title ?? null,
													path: annotation.path ?? null,
													startLine: annotation.start_line ?? null,
												},
											],
								),
							onFailure: toVcsCommitError,
						}),
						Effect.withSpan("GithubProvider.fetchWorkflowJobAnnotations", {
							attributes: {
								"vcs.owner.name": repo.owner,
								"vcs.repository.name": repo.name,
								"cicd.pipeline.task.run.id": jobId,
							},
						}),
					)

			const fetchBillingUsage: VcsProviderClient["fetchBillingUsage"] = (installation, month) =>
				client
					.getOrganizationBillingUsage(
						installation.externalInstallationId,
						installation.accountLogin,
						month,
					)
					.pipe(Effect.mapError(toBillingError))

			const webBaseUrl = githubWebBaseUrl(env.GITHUB_API_BASE_URL)
			const installationSettingsUrl: VcsProviderClient["installationSettingsUrl"] = (installation) => {
				const id = encodeURIComponent(installation.externalInstallationId)
				return installation.accountType === "organization"
					? `${webBaseUrl}/organizations/${encodeURIComponent(installation.accountLogin)}/settings/installations/${id}`
					: `${webBaseUrl}/settings/installations/${id}`
			}

			return {
				id: PROVIDER,
				reviewerMention,
				webhookSignatureHeader: WEBHOOK_SIGNATURE_HEADER,
				webhookToJobs,
				fetchRepositories,
				fetchCommits,
				fetchBranches,
				fetchCommit,
				fetchPullRequests,
				fetchRefusedPushes,
				fetchPullRequest,
				fetchPullRequestFiles,
				fetchPullRequestContext,
				fetchReviewThreads,
				resolveReviewThread,
				hideEarlierComments,
				fetchChangesSince,
				fetchPullRequestHead,
				postPullRequestReply,
				reactToComment,
				fetchCommenterPermission,
				commitFiles,
				publishPullRequestReview,
				withdrawPullRequestApprovals,
				writePullRequestSummaryComment,
				writePullRequestCheck,
				searchCode,
				fetchSourceFile,
				resolveRef,
				fetchTreeFiles,
				fetchBlobText,
				repositorySizeBytes,
				fetchCloneCredentials,
				fetchWorkflowJobAnnotations,
				streamWorkflowJobLog,
				canReadWorkflowLogs,
				canReadRuleSuites,
				fetchBillingUsage,
				installationSettingsUrl,
			} satisfies VcsProviderClient
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(GithubAppClient.layer))
}
