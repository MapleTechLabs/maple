import type { AuditTrailEvent } from "@maple/domain/audit-trail"
import type { Effect, Option, Stream } from "effect"
import type {
	BranchUpsertInput,
	CommitUpsertInput,
	GitCommitSha,
	PullRequestCheckAnnotation,
	PullRequestContext,
	PullRequestFile,
	PullRequestHead,
	PullRequestReviewThread,
	PullRequestReviewPublication,
	PullRequestReviewPublished,
	PullRequestSummary,
	RepoUpsertInput,
	VcsCommitFetch,
	VcsInstallation,
	VcsInstallationGoneError,
	VcsProviderError,
	VcsProviderId,
	VcsRateLimitedError,
	VcsRepositoryBlockedError,
	VcsRepositoryRef,
	VcsRepoUnavailableError,
	VcsSyncJob,
	VcsWebhookParseError,
	VcsWebhookSignatureError,
	WorkflowJobAnnotation,
} from "@maple/domain/http"

// The single typed seam between the vendor-agnostic core and a VCS provider.
//
// Everything ABOVE this port (queue, orchestrator, webhook router, repo, tables)
// is provider-neutral and never imports a provider module. Everything BELOW it
// (GithubProvider, GithubAppClient, GitHub schemas) is provider-specific and
// never imports the vcs_* tables. The registry is the only place a provider id
// is wired to an implementation.

/** What changed on a pull request since an earlier reviewed head. */
export interface PullRequestDelta {
	/** Paths whose change differs, or undefined when it cannot be told and everything needs a look. */
	readonly paths: ReadonlyArray<string> | undefined
	/** The earlier head is no longer in the branch's history: a rebase or a force-push. */
	readonly rewritten: boolean
}

export interface VcsWebhookRequest {
	readonly headers: Record<string, string | undefined>
	readonly rawBody: string
}

/** A provider-neutral code-search hit returned to the investigation layer. */
export interface VcsCodeSearchMatch {
	readonly path: string
	readonly sha: string
	readonly htmlUrl: string
	readonly snippets: ReadonlyArray<string>
}

/** A file (blob) in a repository's tree at one commit. */
export interface VcsTreeFile {
	readonly path: string
	/** The blob's sha: the same content always has the same sha. */
	readonly sha: string
	readonly size: number
}

/** A text source file fetched from a repository at an explicit ref. */
export interface VcsSourceFile {
	readonly path: string
	readonly sha: string
	readonly htmlUrl: string
	readonly size: number
	readonly content: string
}

/**
 * What a provider answered for one month of an account's billed usage. A refusal is an answer,
 * not a failure: most installations lack the permission, and a failed span would put each in
 * error tracking. `NotGranted`: the installation never accepted it, so nothing was asked.
 */
export type VcsBillingUsageAnswer =
	| { readonly _tag: "Usage"; readonly body: string }
	| { readonly _tag: "NotGranted" }
	| { readonly _tag: "Refused"; readonly status: number; readonly body: string }

/** A calendar month, 1 to 12. */
export interface VcsBillingMonth {
	readonly year: number
	readonly month: number
}

export interface VcsProviderClient {
	readonly id: VcsProviderId

	/** How people address the review bot on this provider, e.g. `@maple-review-bot`. */
	readonly reviewerMention: string

	/** The header carrying the webhook signature; a delivery without it is refused unread. */
	readonly webhookSignatureHeader: string

	/** Verify the webhook signature, parse the event, and map it to generic jobs. */
	readonly webhookToJobs: (
		input: VcsWebhookRequest,
	) => Effect.Effect<ReadonlyArray<VcsSyncJob>, VcsWebhookSignatureError | VcsWebhookParseError>

	/**
	 * All repositories visible to an installation, normalized. A rate limit too far
	 * out to ride inline surfaces as `VcsRateLimitedError` (the caller redelivers the
	 * whole job after the delay — repo lists are small, so refetch is cheap).
	 */
	readonly fetchRepositories: (
		installation: VcsInstallation,
	) => Effect.Effect<
		ReadonlyArray<RepoUpsertInput>,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Commits on `branch` *committed* in `(sinceMs, untilMs]`, normalized. `branch`
	 * is always explicit — no implicit default-branch fallback. `untilMs` resumes a
	 * rate-limited backfill from a watermark; omit it for a fresh walk from the tip.
	 *
	 * Being cut short is NOT an error: on a rate limit, OR after a bounded number of
	 * pages (so one invocation's wall-clock stays under the queue limit), the provider
	 * returns what it fetched plus `VcsCommitFetch.next` (resume cursor + delay +
	 * reason). Failures: `VcsInstallationGoneError` (disconnect),
	 * `VcsRepoUnavailableError` (repo-scoped), `VcsProviderError` (transient).
	 *
	 * ORDERING CONTRACT (load-bearing — read before implementing a new provider):
	 * when the walk is cut short, the returned commits MUST be the descending-
	 * committer-date *prefix* of the requested `(sinceMs, untilMs]` window — i.e. the
	 * provider must walk the window newest-first, and a truncated page must contain
	 * the newest commits in the window, contiguously, with no gap. The resume
	 * watermark is `min(committedAt)` of the page, so the caller assumes everything
	 * from that watermark up to `untilMs` is fully fetched and resumes *below* it.
	 * A provider that truncates a page out of committer-date order (oldest-first or
	 * arbitrary) would push the watermark down past commits it never returned, and
	 * those commits are then silently skipped forever — a coverage gap, not a crash.
	 * (An *untruncated* page — `next` absent — may be in any order; the requirement
	 * only bites on truncation.) GitHub satisfies this because its commits listing is
	 * newest-first; any new provider must guarantee the same.
	 */
	readonly fetchCommits: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		opts: { readonly sinceMs: number; readonly untilMs?: number; readonly branch: string },
	) => Effect.Effect<
		VcsCommitFetch,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/**
	 * All branch names of a repo (never the commits on them), normalized. `truncated`
	 * is true when the provider's listing hit its page cap — the caller then skips
	 * delete-reconciliation (absence isn't authoritative). A rate limit too far out
	 * surfaces as `VcsRateLimitedError` (the caller redelivers; branch lists are small).
	 */
	readonly fetchBranches: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
	) => Effect.Effect<
		{ readonly branches: ReadonlyArray<BranchUpsertInput>; readonly truncated: boolean },
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Resolve a single commit by SHA within one repo, normalized. `Option.none`
	 * means "not found in this repo" (404 — expected, not a failure); errors
	 * signal genuine provider/installation failures so callers can distinguish
	 * "keep looking" from "the provider is down".
	 */
	readonly fetchCommit: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		sha: GitCommitSha,
	) => Effect.Effect<
		Option.Option<CommitUpsertInput>,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/**
	 * The repository's most recently updated pull requests, newest first,
	 * normalized. Bounded to `limit` and deliberately NOT paginated: this feeds a
	 * picker, and the PR that fixes a live issue is recent by construction.
	 * With `head` (`owner:branch`), only the pull requests from that branch: the open ones, or
	 * every state with `state: "all"`.
	 */
	readonly fetchPullRequests: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		opts: { readonly limit: number; readonly head?: string; readonly state?: "open" | "all" },
	) => Effect.Effect<
		ReadonlyArray<PullRequestSummary>,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Pushes the repository's rulesets refused after `sinceMs`, as audit events, oldest first.
	 * Reads at most a few pages, newest first: `truncated` says older refusals were left unread.
	 * `newestMs` is the newest refusal read, the cursor's next value.
	 */
	readonly fetchRefusedPushes: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef & { readonly fullName: string },
		opts: { readonly sinceMs: number; readonly nowMs: number },
	) => Effect.Effect<
		{
			readonly events: ReadonlyArray<AuditTrailEvent>
			readonly newestMs: number | undefined
			readonly truncated: boolean
		},
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * One pull request by number, normalized. `Option.none` means "no such PR in
	 * this repo" (404 — expected, not a failure), matching `fetchCommit`.
	 */
	readonly fetchPullRequest: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		number: number,
	) => Effect.Effect<
		Option.Option<PullRequestSummary>,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Every file of one pull request's diff, with the provider's unified patch where it gives one.
	 * `truncated` says the provider stopped listing before the end, so `files` is not the whole diff.
	 */
	readonly fetchPullRequestFiles: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		number: number,
	) => Effect.Effect<
		{ readonly files: ReadonlyArray<PullRequestFile>; readonly truncated: boolean },
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** Every review thread on a pull request, to follow the reviewer's own findings. */
	readonly fetchReviewThreads: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		number: number,
	) => Effect.Effect<
		ReadonlyArray<PullRequestReviewThread>,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Hide this App's earlier comments whose body starts with `prefix` as outdated, all but the one
	 * carrying `keep` and any posted after it, so a pull request shows only its latest review. Answers how many it hid.
	 */
	readonly hideEarlierComments: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: { readonly number: number; readonly prefix: string; readonly keep: string },
	) => Effect.Effect<
		number,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** Reply on a finding's thread, then resolve it: a later head fixed it. */
	readonly resolveReviewThread: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: {
			readonly number: number
			readonly threadId: string
			readonly commentId: string
			readonly reply: string
		},
	) => Effect.Effect<
		void,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** Unresolve a finding's thread and reply on it: a problem a review confirmed fixed came back. */
	readonly unresolveReviewThread: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: {
			readonly number: number
			readonly threadId: string
			readonly commentId: string
			readonly reply: string
		},
	) => Effect.Effect<
		void,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * What a pull request changed between an earlier head and this one. Safe across a rebase or
	 * force-push: when the earlier head is no longer an ancestor, each head's diff against the base
	 * is compared file by file, so the base branch's own changes are never reported.
	 */
	readonly fetchChangesSince: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: {
			readonly previousHead: string
			readonly head: string
			/** The pull request's current base; without it a rewritten history cannot be compared. */
			readonly base: string | undefined
		},
	) => Effect.Effect<
		PullRequestDelta,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** A pull request's head and base, read fresh: a comment event does not carry them. */
	readonly fetchPullRequestHead: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		number: number,
	) => Effect.Effect<
		PullRequestHead,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** Post the reviewer's answer: in the conversation, or under a review thread's first comment. */
	readonly postPullRequestReply: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: { readonly number: number; readonly body: string; readonly threadRootId?: string },
	) => Effect.Effect<
		{ readonly url: string },
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** A reaction on a comment, to acknowledge a mention before the answer is ready. */
	readonly reactToComment: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: {
			readonly surface: "conversation" | "review_thread"
			readonly commentId: string
			readonly content: "eyes" | "+1" | "confused"
		},
	) => Effect.Effect<
		void,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** A person's permission on the repository: `admin`, `maintain`, `write`, `triage`, `read`, `none`. */
	readonly fetchCommenterPermission: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		login: string,
	) => Effect.Effect<
		string,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * One commit of whole-file contents on top of `parentSha`, fast-forwarding `branch` to it. The
	 * only write that changes code. Never forced: a branch that moved fails rather than overwrites.
	 */
	readonly commitFiles: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: {
			readonly branch: string
			readonly parentSha: string
			readonly message: string
			readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>
		},
	) => Effect.Effect<
		{ readonly sha: string; readonly htmlUrl: string | null },
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** Commits, existing discussion and head checks of one pull request, for the reviewer. */
	readonly fetchPullRequestContext: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		number: number,
	) => Effect.Effect<
		PullRequestContext,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Post one review's outcome onto the pull request: a check run on the head
	 * commit, and a comment-only review when there is anything to say inline.
	 * The only write on this port. Needs the App's `checks: write` and
	 * `pull_requests: write`; an installation that has not accepted them fails
	 * repository-scoped, which the review records rather than retries.
	 */
	readonly publishPullRequestReview: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		publication: PullRequestReviewPublication,
	) => Effect.Effect<
		PullRequestReviewPublished,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Dismiss every approval this App gave the pull request that still stands, saying why. For a
	 * repository with `autoApprove` on: a new head leaves an earlier approval about other code.
	 * Answers `unsupported` when the provider cannot tell its own reviews apart.
	 */
	readonly withdrawPullRequestApprovals: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		/**
		 * `keepHead`: the head the event is about. An approval of it is spared, and nothing is
		 * withdrawn (`stale`) when the pull request has moved past it.
		 */
		input: { readonly number: number; readonly reason: string; readonly keepHead?: string },
	) => Effect.Effect<
		"withdrawn" | "unsupported" | "stale",
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Show the review as a check run on the head: running while its turn works, completed when it
	 * ends without a result or when a reply refreshes a completed review's outcome.
	 * `publishPullRequestReview` completes the same run with the initial review result.
	 */
	readonly writePullRequestCheck: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: {
			readonly name: string
			readonly headSha: string
			readonly state:
				| { readonly status: "in_progress" }
				| {
						readonly status: "completed"
						readonly conclusion: "success" | "neutral" | "failure" | "skipped"
				  }
			readonly title: string
			readonly summary: string
			readonly annotations?: ReadonlyArray<PullRequestCheckAnnotation>
			/** Leave an active (`in_progress`/`queued`) run untouched rather than overwriting it. */
			readonly skipIfInProgress?: boolean
		},
	) => Effect.Effect<
		{ readonly url: string | null },
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/**
	 * Write a review's summary comment, found by `marker` and edited in place, from the body
	 * already there. How a review says it has started before it has anything else to say.
	 * The read and the write are two requests, so the body function should only replace what it
	 * recognises (see `withReviewStatus`).
	 */
	readonly writePullRequestSummaryComment: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		input: {
			readonly number: number
			readonly marker: string
			/** `undefined` leaves the comment as it is; `null` deletes it. */
			readonly body: (existing: string | undefined) => string | null | undefined
		},
	) => Effect.Effect<
		{ readonly url: string | null },
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** Search source within one repository visible to this installation. */
	readonly searchCode: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		query: string,
		opts: { readonly path?: string; readonly limit: number },
	) => Effect.Effect<
		ReadonlyArray<VcsCodeSearchMatch>,
		| VcsProviderError
		| VcsInstallationGoneError
		| VcsRepoUnavailableError
		| VcsRepositoryBlockedError
		| VcsRateLimitedError
	>

	/** The repository's size in bytes as the provider reports it, read without cloning. */
	readonly repositorySizeBytes: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
	) => Effect.Effect<
		number,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/** The commit a ref (branch, tag or SHA) names right now. `Option.none` is an unknown ref. */
	readonly resolveRef: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		ref: string,
	) => Effect.Effect<
		Option.Option<GitCommitSha>,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/**
	 * How to clone one repository: the credential-free remote, and a short-lived
	 * credential scoped to that repository alone. The two are kept apart so the
	 * token never has to travel inside a URL.
	 */
	readonly fetchCloneCredentials: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
	) => Effect.Effect<
		{ readonly remoteUrl: string; readonly token: string },
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/** Every file in the tree of a commit; `truncated` when the provider cut the listing short. */
	readonly fetchTreeFiles: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		commitSha: GitCommitSha,
	) => Effect.Effect<
		{ readonly files: ReadonlyArray<VcsTreeFile>; readonly truncated: boolean },
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/** A file's content as UTF-8 by its blob sha, refused past `maxBytes` instead of read whole. */
	readonly fetchBlobText: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		blobSha: string,
		maxBytes: number,
	) => Effect.Effect<
		string,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/** Fetch a UTF-8 source file. `Option.none` is an expected missing path/ref. */
	readonly fetchSourceFile: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		path: string,
		ref: string,
	) => Effect.Effect<
		Option.Option<VcsSourceFile>,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/**
	 * The annotations a finished CI job recorded: why it failed, in its own words. Bounded by the
	 * provider, which reads until it has a failure.
	 */
	readonly fetchWorkflowJobAnnotations: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		jobId: string,
	) => Effect.Effect<
		ReadonlyArray<WorkflowJobAnnotation>,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/**
	 * A finished CI job's log, one line per element, as the provider wrote it. Lazy: nothing is
	 * fetched until it is run, and taking a prefix stops the download.
	 */
	readonly streamWorkflowJobLog: (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		jobId: string,
	) => Stream.Stream<
		string,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/** Whether the installation has granted the provider access to rulesets' rule insights. */
	readonly canReadRuleSuites: (
		installation: VcsInstallation,
	) => Effect.Effect<
		boolean,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/** Whether the installation has granted the provider access to CI job logs. */
	readonly canReadWorkflowLogs: (
		installation: VcsInstallation,
	) => Effect.Effect<
		boolean,
		VcsProviderError | VcsInstallationGoneError | VcsRepoUnavailableError | VcsRepositoryBlockedError
	>

	/**
	 * One month of what the provider billed the installation's account, as the provider's own
	 * report (the cost sync reads it). Only an organization account has one.
	 */
	readonly fetchBillingUsage: (
		installation: Pick<VcsInstallation, "externalInstallationId" | "accountLogin">,
		month: VcsBillingMonth,
	) => Effect.Effect<
		VcsBillingUsageAnswer,
		VcsProviderError | VcsInstallationGoneError | VcsRateLimitedError
	>

	/** Where the installation's account accepts the permissions the provider's app asks for. */
	readonly installationSettingsUrl: (
		installation: Pick<VcsInstallation, "externalInstallationId" | "accountLogin" | "accountType">,
	) => string
}
