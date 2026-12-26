import { Effect, Schema, String as Str } from "effect"
import { OrgId, UserId } from "@maple/primitives"
import { PullRequestLinkState } from "./fix-verification"
import { AuditTrailEventSchema } from "../audit-trail"
import { GithubAuditCategoryOverrides } from "../github-audit"

import {
	GitCommitSha,
	VcsAccountType,
	VcsBranchId,
	VcsCommitRowId,
	VcsInstallStatus,
	VcsInstallationId,
	VcsProviderId,
	VcsRepoSelection,
	VcsRepoStatus,
	VcsRepoSyncStatus,
	VcsRepositoryDiscovery,
	VcsRepositoryId,
} from "../vcs"
export {
	GitCommitSha,
	VcsAccountType,
	VcsBranchId,
	VcsCommitRowId,
	VcsInstallStatus,
	VcsInstallationId,
	VcsProviderId,
	VcsRepoSelection,
	VcsRepoStatus,
	VcsRepoSyncStatus,
	VcsRepositoryDiscovery,
	VcsRepositoryId,
} from "../vcs"

import { REPO_FULL_NAME_PATTERN } from "../vcs"
export { REPO_FULL_NAME_PATTERN, RepoFullName } from "../vcs"

// Vendor-agnostic VCS integration types.
//
// Everything here is provider-neutral: rows carry a `provider` discriminator
// and GitHub-specific concepts (App auth, REST/webhook payload shapes) live in
// the GitHub layer behind the `VcsProviderClient` port. Adding another provider
// means extending `VcsProviderId` + the enum normalizations — no new tables.

// `https://github.com/o/r[.git][/commit/…]` or `git@github.com:o/r[.git]`: the first two segments.
const GITHUB_URL =
	/^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?(?:\/.*)?$/iu

/**
 * A repository reference as `owner/name`, or null. Takes a full name or a GitHub URL (https or
 * ssh, any path after the name), since that is how telemetry and models write it.
 */
export const normalizeRepoFullName = (text: string): string | null => {
	const trimmed = Str.trim(text)
	const url = GITHUB_URL.exec(trimmed)
	const candidate = url === null ? trimmed : `${url[1]}/${url[2]}`
	return REPO_FULL_NAME_PATTERN.test(candidate) ? candidate : null
}

export class VcsInstallation extends Schema.Class<VcsInstallation>("VcsInstallation")({
	id: VcsInstallationId,
	orgId: OrgId,
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	accountLogin: Schema.String,
	accountType: VcsAccountType,
	externalAccountId: Schema.String,
	accountAvatarUrl: Schema.NullOr(Schema.String),
	repositorySelection: VcsRepoSelection,
	status: VcsInstallStatus,
	suspendedAt: Schema.NullOr(Schema.Number),
	/** Whether finished CI workflow runs become traces. On unless the org turned it off. */
	ciTracesEnabled: Schema.Boolean,
	/** Whether the installation's audit events go to the Security audit log. On unless the org turned it off. */
	auditLogEnabled: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(true))),
	/** The audit categories the org changed from their default (`@maple/domain/github-audit`). */
	auditCategories: GithubAuditCategoryOverrides.pipe(Schema.withConstructorDefault(Effect.succeed({}))),
	repositoryDiscovery: Schema.NullOr(VcsRepositoryDiscovery).pipe(
		Schema.withConstructorDefault(Effect.succeed(null)),
	),
	installedByUserId: UserId,
	createdAt: Schema.Number,
	updatedAt: Schema.Number,
}) {}

/**
 * The single, vendor-agnostic answer to "should the sync engine act on this
 * installation's data?". Only `active` installations are processed — `suspended`
 * (provider temporarily disabled it) and `disconnected` (uninstalled / access
 * revoked) are both skipped. Every data-processing path gates on this so the
 * rule lives in exactly one place.
 */
export const isInstallationProcessable = (installation: VcsInstallation): boolean =>
	installation.status === "active"

export class VcsRepo extends Schema.Class<VcsRepo>("VcsRepo")({
	id: VcsRepositoryId,
	orgId: OrgId,
	provider: VcsProviderId,
	/** The owning installation, by Maple's internal id (resolved from the external id). */
	installationId: VcsInstallationId,
	externalRepoId: Schema.String,
	owner: Schema.String,
	name: Schema.String,
	fullName: Schema.String,
	defaultBranch: Schema.String,
	/**
	 * The single branch this repo tracks — only its commits are backfilled and
	 * ingested. Seeded to `defaultBranch` on discovery and user-owned thereafter.
	 * Null only for a legacy row whose tracked branch was never set; the sync
	 * engine treats null as "fall back to `defaultBranch`".
	 */
	trackedBranch: Schema.NullOr(Schema.String),
	htmlUrl: Schema.String,
	isPrivate: Schema.Boolean,
	isArchived: Schema.Boolean,
	status: VcsRepoStatus,
	syncStatus: VcsRepoSyncStatus,
	lastSyncedAt: Schema.NullOr(Schema.Number),
	lastSyncError: Schema.NullOr(Schema.String),
	/** Opt-in: Maple reviews this repository's pull requests for observability. */
	prReviewEnabled: Schema.Boolean,
	createdAt: Schema.Number,
	updatedAt: Schema.Number,
}) {}

export class VcsCommit extends Schema.Class<VcsCommit>("VcsCommit")({
	id: VcsCommitRowId,
	orgId: OrgId,
	provider: VcsProviderId,
	/** The owning `vcs_repositories` row — a commit always belongs to one repo. */
	repositoryId: VcsRepositoryId,
	sha: GitCommitSha,
	message: Schema.String,
	authorName: Schema.NullOr(Schema.String),
	authorEmail: Schema.NullOr(Schema.String),
	authorLogin: Schema.NullOr(Schema.String),
	authorAvatarUrl: Schema.NullOr(Schema.String),
	authoredAt: Schema.NullOr(Schema.Number),
	committedAt: Schema.Number,
	htmlUrl: Schema.String,
	createdAt: Schema.Number,
}) {}

/**
 * A branch of a repository — just its identity (name + head). The list of these
 * rows is the dashboard's picker of branches the user can choose to track; which
 * one is actually tracked is named by `VcsRepo.trackedBranch`, not a flag here.
 * `isDefault` is a display hint and the seed for a repo's initial tracked branch.
 */
export class VcsBranch extends Schema.Class<VcsBranch>("VcsBranch")({
	id: VcsBranchId,
	orgId: OrgId,
	provider: VcsProviderId,
	/** The owning `vcs_repositories` row — a branch always belongs to one repo. */
	repositoryId: VcsRepositoryId,
	name: Schema.String,
	isDefault: Schema.Boolean,
	headSha: Schema.NullOr(GitCommitSha),
	createdAt: Schema.Number,
	updatedAt: Schema.Number,
}) {}

/**
 * One pull request as a provider reports it, normalized.
 *
 * Read-only and never persisted: this is what the attach-a-PR picker lists and
 * what hydrates a link at attach time. `state` collapses the provider's own
 * split representation — GitHub answers `state: "open" | "closed"` alongside a
 * separate `merged_at` — into the same three-way {@link PullRequestLinkState}
 * the stored link and the webhook mapper already use, so a merged PR is never
 * mistaken for a plain closed one.
 */
export const PullRequestSummary = Schema.Struct({
	number: Schema.Number,
	title: Schema.String,
	url: Schema.String,
	authorLogin: Schema.NullOr(Schema.String),
	state: PullRequestLinkState,
	/** The branch the PR merges *from* — what a person recognizes it by. */
	headRef: Schema.String,
	baseRef: Schema.String,
	isDraft: Schema.Boolean,
	updatedAtMs: Schema.Number,
	mergedAtMs: Schema.NullOr(Schema.Number),
	mergeCommitSha: Schema.NullOr(Schema.String),
})
export type PullRequestSummary = typeof PullRequestSummary.Type

export const PullRequestFileStatus = Schema.Literals([
	"added",
	"modified",
	"removed",
	"renamed",
	"copied",
	"changed",
	"unchanged",
])
export type PullRequestFileStatus = typeof PullRequestFileStatus.Type

/** One file of a pull request's diff, as the provider reports it. */
export const PullRequestFile = Schema.Struct({
	path: Schema.String,
	previousPath: Schema.NullOr(Schema.String),
	status: PullRequestFileStatus,
	additions: Schema.Number,
	deletions: Schema.Number,
	/** The unified diff of this file; null when the provider withholds it (binary, or too large). */
	patch: Schema.NullOr(Schema.String),
})
export type PullRequestFile = typeof PullRequestFile.Type

/**
 * What a reviewer reads around a pull request's diff: its commits, what people and other bots
 * already said on it (the reviewer's own comments excluded), and the checks on its head commit.
 */
export const PullRequestContext = Schema.Struct({
	commits: Schema.Array(Schema.Struct({ sha: Schema.String, message: Schema.String })),
	comments: Schema.Array(
		Schema.Struct({
			author: Schema.String,
			path: Schema.NullOr(Schema.String),
			line: Schema.NullOr(Schema.Number),
			body: Schema.String,
		}),
	),
	checks: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			status: Schema.String,
			conclusion: Schema.NullOr(Schema.String),
			title: Schema.NullOr(Schema.String),
		}),
	),
})
export type PullRequestContext = typeof PullRequestContext.Type

/**
 * An inline review comment on the new side of the diff; `startLine` makes it span a range. `key`
 * is the caller's own id for it, handed back with the comment's provider id once posted.
 */
export const PullRequestReviewComment = Schema.Struct({
	path: Schema.String,
	line: Schema.Number,
	startLine: Schema.optionalKey(Schema.Number),
	body: Schema.String,
	key: Schema.optionalKey(Schema.String),
})

/** A review thread on a pull request, with its first comments, as the reviewer tracks it. */
export const PullRequestReviewThread = Schema.Struct({
	id: Schema.String,
	isResolved: Schema.Boolean,
	/** Who resolved the thread, when the provider says; only its author or someone who can push may. */
	resolvedBy: Schema.optionalKey(Schema.String),
	/** The thread has more comments than were read, so its latest reply is not known. */
	commentsTruncated: Schema.optionalKey(Schema.Boolean),
	comments: Schema.Array(
		Schema.Struct({
			commentId: Schema.NullOr(Schema.String),
			author: Schema.String,
			/** Posted by an App or other automation, never a person's verdict; absent reads as a person. */
			isBot: Schema.optionalKey(Schema.Boolean),
			body: Schema.String,
			/** 👍 and 👎 on the comment: the author's verdict on a finding, read as precision. */
			thumbsUp: Schema.Number,
			thumbsDown: Schema.Number,
		}),
	),
})
export type PullRequestReviewThread = typeof PullRequestReviewThread.Type
export type PullRequestReviewComment = typeof PullRequestReviewComment.Type

export const PullRequestCheckAnnotation = Schema.Struct({
	path: Schema.String,
	startLine: Schema.Number,
	endLine: Schema.Number,
	level: Schema.Literals(["notice", "warning", "failure"]),
	title: Schema.String,
	message: Schema.String,
})
export type PullRequestCheckAnnotation = typeof PullRequestCheckAnnotation.Type

/**
 * What a provider posts back onto a pull request for one review: a check run on the head commit
 * and, when there is something to say inline, one review carrying the comments.
 */
export const PullRequestReviewPublication = Schema.Struct({
	number: Schema.Number,
	headSha: GitCommitSha,
	checkName: Schema.String,
	title: Schema.String,
	summary: Schema.String,
	/** `failure` only for a repository that asked to block on a broken telemetry contract. */
	conclusion: Schema.Literals(["success", "neutral", "failure"]),
	annotations: Schema.Array(PullRequestCheckAnnotation),
	/**
	 * The one summary comment the review keeps on the pull request. `marker` is a hidden line the
	 * provider finds it by, so a later review edits it in place instead of adding another.
	 */
	summaryComment: Schema.Struct({ marker: Schema.String, body: Schema.String }),
	reviewBody: Schema.NullOr(Schema.String),
	comments: Schema.Array(PullRequestReviewComment),
	/**
	 * Set only for a repository with `autoApprove` on: approve the reviewed head, or withdraw an
	 * approval this App gave the pull request earlier. The provider still checks the pull request
	 * itself (open, not a draft, head unmoved, an author with push access) before it approves.
	 */
	approval: Schema.optionalKey(
		Schema.Union([
			Schema.Struct({
				action: Schema.Literal("approve"),
				body: Schema.String,
				/** The base commit the review read the diff against. Absent, the base is not known. */
				baseSha: Schema.optionalKey(GitCommitSha),
			}),
			Schema.Struct({ action: Schema.Literal("withdraw"), reason: Schema.String }),
		]),
	),
})
export type PullRequestReviewPublication = typeof PullRequestReviewPublication.Type

/**
 * What an approval request came to: `approved` and `withdrawn` did what was asked; the rest are why
 * the provider would not approve the pull request as it stands now.
 */
export const PullRequestApprovalOutcome = Schema.Literals([
	"approved",
	"withdrawn",
	"not_open",
	"draft",
	"head_moved",
	"base_moved",
	"base_not_default",
	"untrusted_author",
	"too_many_reviews",
	"unsupported",
])
export type PullRequestApprovalOutcome = typeof PullRequestApprovalOutcome.Type

export const PullRequestReviewPublished = Schema.Struct({
	checkRunUrl: Schema.NullOr(Schema.String),
	commentUrl: Schema.NullOr(Schema.String),
	reviewUrl: Schema.NullOr(Schema.String),
	/** The provider's id for each posted inline comment that carried a `key`. */
	inlineComments: Schema.Array(Schema.Struct({ key: Schema.String, commentId: Schema.String })),
	/** What became of the publication's `approval`; absent when it asked for none. */
	approval: Schema.optionalKey(PullRequestApprovalOutcome),
})
export type PullRequestReviewPublished = typeof PullRequestReviewPublished.Type

/** Normalized repository, returned by a provider and persisted by the repo. */
export const RepoUpsertInput = Schema.Struct({
	externalRepoId: Schema.String,
	owner: Schema.String,
	name: Schema.String,
	fullName: Schema.String,
	defaultBranch: Schema.String,
	htmlUrl: Schema.String,
	isPrivate: Schema.Boolean,
	isArchived: Schema.Boolean,
})
export type RepoUpsertInput = typeof RepoUpsertInput.Type

/** Normalized commit, returned by a provider (or extracted from a push). */
export const CommitUpsertInput = Schema.Struct({
	sha: Schema.String,
	message: Schema.String,
	authorName: Schema.NullOr(Schema.String),
	authorEmail: Schema.NullOr(Schema.String),
	authorLogin: Schema.NullOr(Schema.String),
	authorAvatarUrl: Schema.NullOr(Schema.String),
	authoredAt: Schema.NullOr(Schema.Number),
	committedAt: Schema.Number,
	htmlUrl: Schema.String,
})
export type CommitUpsertInput = typeof CommitUpsertInput.Type

/**
 * Normalized branch, returned by a provider's fetchBranches. Names + head only —
 * the provider is oblivious to which branch is the default; the repo layer derives
 * the `isDefault` display hint by comparing against the repo's `defaultBranch`.
 */
export const BranchUpsertInput = Schema.Struct({
	name: Schema.String,
	headSha: Schema.NullOr(Schema.String),
})
export type BranchUpsertInput = typeof BranchUpsertInput.Type

/**
 * Result of a provider commit fetch: the normalized commits, plus an optional
 * resume cursor. The branch head is deliberately NOT reported — incremental sync
 * derives its watermark from `max(committed_at)` of the persisted commits, so no
 * provider has to claim a head and no caller infers one from array position.
 *
 * `next` is present iff the walk was cut short before the requested window was
 * fully fetched, for one of two reasons:
 *  - `"rate-limited"`: the provider throttled us — resume after `retryAfterSeconds`.
 *  - `"page-budget"`: the provider voluntarily yielded after a bounded number of
 *    pages, to keep a single consumer invocation's wall-clock under the queue's
 *    limit — resume immediately (`retryAfterSeconds` is 0).
 * Either way, resume the backfill from `untilMs` (a committer-date watermark).
 * Absent ⇒ the window is complete.
 *
 * `untilMs` is `min(committedAt)` of the commits in this page, and the caller
 * resumes strictly *below* it — which is only correct if a truncated page is the
 * descending-committer-date prefix of the requested window (newest-first, no gap).
 * A provider that truncates out of order would advance the watermark past commits
 * it never returned, silently skipping them. See `VcsProviderClient.fetchCommits`
 * for the full ordering contract a provider must honour.
 */
export interface VcsCommitFetch {
	readonly commits: ReadonlyArray<CommitUpsertInput>
	readonly next?: {
		readonly untilMs: number
		readonly retryAfterSeconds: number
		readonly reason: "rate-limited" | "page-budget"
	}
}

/** Minimal repo identity a provider needs to fetch commits or branches. */
export const VcsRepositoryRef = Schema.Struct({
	externalRepoId: Schema.String,
	owner: Schema.String,
	name: Schema.String,
})
export type VcsRepositoryRef = typeof VcsRepositoryRef.Type

export const VcsInstallationSyncReason = Schema.Literals([
	"created",
	"updated",
	"unsuspend",
	"repositories_added",
	"repositories_removed",
	"suspend",
	"deleted",
	// A periodic (cron) reconcile: re-list repos (reconciling both additions and
	// removals), refresh each repo's branches, and backfill each tracked branch —
	// the backstop for webhook deliveries that were missed. Carries no status
	// transition and no sibling purge; it is a pure data refresh.
	"scheduled",
]).annotate({ identifier: "@maple/VcsInstallationSyncReason", title: "VCS Installation Sync Reason" })
export type VcsInstallationSyncReason = typeof VcsInstallationSyncReason.Type

// Jobs carry only `externalInstallationId` (+ provider); the sync orchestrator resolves `orgId`
// from the installation row (a webhook handler has no DB access and cannot know the Maple org).
export const InstallationSyncJob = Schema.Struct({
	kind: Schema.Literal("installation-sync"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	reason: VcsInstallationSyncReason,
	/** Only this connect's job may acknowledge its repository discovery. */
	requestId: Schema.optionalKey(Schema.String),
	deliveryId: Schema.optionalKey(Schema.String),
	/** When the event happened (epoch ms), so a retried or reordered status event can't undo a newer one. */
	eventAt: Schema.optionalKey(Schema.Number),
})
export type InstallationSyncJob = typeof InstallationSyncJob.Type

// Walk the repo's tracked branch over a window, upserting each commit found onto
// the repo (commits belong to the repo, not a branch). Enqueued for the single
// tracked branch by the sync-branches handler, on a tracked-branch change (after
// the repo's commits are wiped), and as a reconciling re-walk after a force-push.
// A walk cut short by a rate limit / page budget resumes via `untilMs`.
export const SyncCommitsJob = Schema.Struct({
	kind: Schema.Literal("sync-commits"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	owner: Schema.String,
	name: Schema.String,
	// The ref to walk — all commits fetched are stored against this branch.
	branch: Schema.String,
	sinceMs: Schema.Number,
	// Resume cursor for a continuation requeued after a rate limit: fetch commits
	// committed at-or-before `untilMs` (a committer-date watermark). Absent on a
	// fresh walk.
	untilMs: Schema.optionalKey(Schema.Number),
	// Count of consecutive continuations that fetched zero commits (rate-limited
	// before any progress). Reset to 0 whenever a run makes progress; bounded so a
	// permanently throttled installation can't requeue forever. Absent ⇒ 0.
	staleAttempts: Schema.optionalKey(Schema.Number),
})
export type SyncCommitsJob = typeof SyncCommitsJob.Type

// A push event's commits, applied incrementally — purely best-effort enrichment.
// GitHub caps `commits` at 2048 per delivery and never splits a push across
// deliveries, so this is never treated as authoritative: the commit backfill
// re-fetches the full branch history regardless.
export const PushJob = Schema.Struct({
	kind: Schema.Literal("push"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	branch: Schema.String,
	// GitHub `forced: true` ⇒ a force-push (rebase / history rewrite). Triggers a
	// reconciling backfill of the branch so stale commit membership is pruned.
	forced: Schema.optionalKey(Schema.Boolean),
	commits: Schema.Array(CommitUpsertInput),
	deliveryId: Schema.optionalKey(Schema.String),
})
export type PushJob = typeof PushJob.Type

// List + reconcile a repo's branches (names only — never the commits on them).
// Enqueued per repo by an installation-sync; re-lists from the provider, prunes
// vanished branches (falling back to the default if the tracked one vanished),
// and re-enqueues a backfill of the repo's single tracked branch.
export const SyncBranchesJob = Schema.Struct({
	kind: Schema.Literal("sync-branches"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	owner: Schema.String,
	name: Schema.String,
	/** Set by the scheduled sync: enqueue the dependency scan after the listing, with the head it found. */
	scanDependencies: Schema.optionalKey(Schema.Boolean),
})
export type SyncBranchesJob = typeof SyncBranchesJob.Type

// A branch create/delete webhook (`create`/`delete`, ref_type=branch). Mutates
// the branch table directly — no provider call. Deleting the repo's tracked
// branch falls it back to the default (wipe + resync); other deletions just drop
// the branch row (its commits stay — they may be referenced by past telemetry).
export const BranchEventJob = Schema.Struct({
	kind: Schema.Literal("branch-event"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	action: Schema.Literals(["created", "deleted"]),
	branch: Schema.String,
	deliveryId: Schema.optionalKey(Schema.String),
})
export type BranchEventJob = typeof BranchEventJob.Type

// A pull request webhook. Unlike every other job here this one touches no VCS
// table: it is forwarded to the errors side, which owns the issue⇄PR link and
// the post-merge verification window. The job carries only VCS facts (the
// provider's own ids, the PR's text) so this layer stays ignorant of issues —
// `VcsSyncService` resolves the org and hands it over.
//
// `title` and `body` are carried because the auto-link scan reads them: a PR
// that names a Maple issue in its description links itself. `body` is nullable
// (GitHub sends null for an empty description) and unbounded here; the scan
// itself is a bounded regex.
export const PullRequestEventJob = Schema.Struct({
	kind: Schema.Literal("pull-request-event"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	repoFullName: Schema.String,
	number: Schema.Number,
	// GitHub's `action`, narrowed to the ones that change a link's meaning.
	// `closed` covers both "merged" and "closed without merging"; `merged`
	// below is what distinguishes them.
	action: Schema.Literals(["opened", "edited", "reopened", "closed", "synchronize", "ready_for_review"]),
	url: Schema.String,
	title: Schema.NullOr(Schema.String),
	body: Schema.NullOr(Schema.String),
	authorLogin: Schema.NullOr(Schema.String),
	/** GitHub's `author_association` for the pull request's author; absent means untrusted. */
	authorAssociation: Schema.optionalKey(Schema.String),
	merged: Schema.Boolean,
	mergeCommitSha: Schema.NullOr(Schema.String),
	mergedAtMs: Schema.NullOr(Schema.Number),
	/** GitHub's `updated_at`, which orders events that arrive out of order. Absent on older jobs. */
	updatedAtMs: Schema.optionalKey(Schema.Number),
	/** GitHub's `state` for the PR, so an `edited` close keeps it closed. Absent on older jobs. */
	prState: Schema.optionalKey(Schema.Literals(["open", "closed"])),
	deliveryId: Schema.optionalKey(Schema.String),
	// The commits the review runs against. `optionalKey` so a job queued before
	// these fields existed still decodes; the review trigger skips a job without a head.
	headSha: Schema.optionalKey(GitCommitSha),
	baseSha: Schema.optionalKey(GitCommitSha),
	headRef: Schema.optionalKey(Schema.String),
	baseRef: Schema.optionalKey(Schema.String),
	draft: Schema.optionalKey(Schema.Boolean),
	/** The head repository, which differs from `repoFullName` on a fork's pull request. */
	headRepoFullName: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** On `edited`: whether the edit moved the pull request to another base branch. */
	baseChanged: Schema.optionalKey(Schema.Boolean),
	/**
	 * Set on the copy the review trigger re-enqueues with a delay, to start a review once a burst
	 * of pushes settles. Every other reader of pull request events ignores that copy.
	 */
	deferredReview: Schema.optionalKey(Schema.Boolean),
})
export type PullRequestEventJob = typeof PullRequestEventJob.Type

/**
 * A new comment on a pull request that mentions Maple, or a reply on a review thread that does not.
 * The webhook cannot tell whose thread a reply is on; the conversation service drops the others.
 */
export const PullRequestCommentJob = Schema.Struct({
	kind: Schema.Literal("pull-request-comment"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	repoFullName: Schema.String,
	number: Schema.Number,
	commentId: Schema.String,
	surface: Schema.Literals(["conversation", "review_thread"]),
	/** The thread's first comment, which a reply is posted under. Review threads only. */
	threadRootId: Schema.optionalKey(Schema.String),
	authorLogin: Schema.String,
	/** GitHub's `author_association`: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ... */
	authorAssociation: Schema.String,
	body: Schema.String,
	/** Command parsed from the complete comment before queue truncation, if present. */
	command: Schema.optionalKey(Schema.Literals(["ask", "review", "fix"])),
	/** A thread reply with no mention: answered only on the thread of one of Maple's findings. */
	plainReply: Schema.optionalKey(Schema.Boolean),
	url: Schema.String,
	path: Schema.optionalKey(Schema.String),
	line: Schema.optionalKey(Schema.Number),
	deliveryId: Schema.optionalKey(Schema.String),
})
export type PullRequestCommentJob = typeof PullRequestCommentJob.Type

/**
 * A person ticked or unticked "Before merge" steps on a review comment. Mapped from an `edited`
 * comment the App wrote, only when the edit changed at least one box.
 */
export const PullRequestChecklistJob = Schema.Struct({
	kind: Schema.Literal("pull-request-checklist"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	repoFullName: Schema.String,
	number: Schema.Number,
	commentId: Schema.String,
	editorLogin: Schema.String,
	ticks: Schema.Array(Schema.Struct({ key: Schema.String, done: Schema.Boolean })),
	deliveryId: Schema.optionalKey(Schema.String),
})
export type PullRequestChecklistJob = typeof PullRequestChecklistJob.Type

/**
 * Someone other than the author ran CI on a pull request: approved a fork's workflows, or re-ran
 * them. Mapped from `workflow_run`; the review side checks the approver's permission and that the
 * pull request's head is still `headSha` before reviewing it as a trusted author's.
 */
export const PullRequestCiApprovedJob = Schema.Struct({
	kind: Schema.Literal("pull-request-ci-approved"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	repoFullName: Schema.String,
	runId: Schema.String,
	headSha: GitCommitSha,
	headBranch: Schema.String,
	/** The repository the head branch lives in: a fork's on a fork's pull request. */
	headRepoFullName: Schema.String,
	/** Who let the run go (GitHub `triggering_actor`). */
	approverLogin: Schema.String,
	/** Who opened the run's pull request (GitHub `actor`). */
	authorLogin: Schema.String,
	/** Empty on a fork's run: GitHub does not link those to their pull request. */
	pullRequestNumbers: Schema.Array(Schema.Number),
	deliveryId: Schema.optionalKey(Schema.String),
})
export type PullRequestCiApprovedJob = typeof PullRequestCiApprovedJob.Type

/**
 * A finished CI workflow run (GitHub `workflow_run`, action `completed`). Becomes the root span of
 * the run's trace; its jobs arrive separately as `WorkflowJobJob`s keyed by the same run and attempt.
 */
export const WorkflowRunJob = Schema.Struct({
	kind: Schema.Literal("workflow-run"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	repoFullName: Schema.String,
	runId: Schema.String,
	runAttempt: Schema.Number,
	runNumber: Schema.Number,
	workflowName: Schema.String,
	/** The workflow file, e.g. `.github/workflows/ci.yml`. */
	workflowPath: Schema.NullOr(Schema.String),
	/** What triggered the run: `push`, `pull_request`, `schedule`, ... */
	triggerEvent: Schema.String,
	/** GitHub's conclusion: `success`, `failure`, `cancelled`, `timed_out`, `skipped`, ... */
	conclusion: Schema.NullOr(Schema.String),
	headBranch: Schema.NullOr(Schema.String),
	headSha: Schema.NullOr(Schema.String),
	actorLogin: Schema.NullOr(Schema.String),
	pullRequestNumbers: Schema.Array(Schema.Number),
	url: Schema.String,
	startedAtMs: Schema.Number,
	completedAtMs: Schema.Number,
	deliveryId: Schema.optionalKey(Schema.String),
})
export type WorkflowRunJob = typeof WorkflowRunJob.Type

export const WorkflowStep = Schema.Struct({
	number: Schema.Number,
	name: Schema.String,
	conclusion: Schema.NullOr(Schema.String),
	startedAtMs: Schema.Number,
	completedAtMs: Schema.Number,
})
export type WorkflowStep = typeof WorkflowStep.Type

/** A finished CI job (GitHub `workflow_job`, action `completed`), with its steps. */
export const WorkflowJobJob = Schema.Struct({
	kind: Schema.Literal("workflow-job"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	repoFullName: Schema.String,
	runId: Schema.String,
	runAttempt: Schema.Number,
	jobId: Schema.String,
	name: Schema.String,
	workflowName: Schema.NullOr(Schema.String),
	conclusion: Schema.NullOr(Schema.String),
	headBranch: Schema.NullOr(Schema.String),
	headSha: Schema.NullOr(Schema.String),
	runnerName: Schema.NullOr(Schema.String),
	labels: Schema.Array(Schema.String),
	url: Schema.String,
	/** When the job was queued; `startedAtMs - queuedAtMs` is the wait for a runner. */
	queuedAtMs: Schema.Number,
	startedAtMs: Schema.Number,
	completedAtMs: Schema.Number,
	steps: Schema.Array(WorkflowStep),
	deliveryId: Schema.optionalKey(Schema.String),
})
export type WorkflowJobJob = typeof WorkflowJobJob.Type

/**
 * What a CI job reported about itself: test failures, compiler errors and the runner's own
 * `Process completed with exit code 1.`, as GitHub records them on the job's check run.
 */
export const WorkflowJobAnnotation = Schema.Struct({
	/** `failure`, `warning` or `notice`. */
	level: Schema.String,
	message: Schema.String,
	title: Schema.NullOr(Schema.String),
	path: Schema.NullOr(Schema.String),
	startLine: Schema.NullOr(Schema.Number),
})
export type WorkflowJobAnnotation = typeof WorkflowJobAnnotation.Type

/** A pull request's head as the reviewer needs it to answer, and to commit a fix. */
export const PullRequestHead = Schema.Struct({
	number: Schema.Number,
	title: Schema.String,
	url: Schema.String,
	body: Schema.NullOr(Schema.String),
	authorLogin: Schema.NullOr(Schema.String),
	state: Schema.String,
	draft: Schema.Boolean,
	headSha: GitCommitSha,
	headRef: Schema.String,
	baseSha: GitCommitSha,
	baseRef: Schema.String,
	/** Null when the head repository was deleted. */
	headRepoFullName: Schema.NullOr(Schema.String),
})
export type PullRequestHead = typeof PullRequestHead.Type

/** What started a dependency scan; only a scan of the tracked branch head reconciles findings. */
export const DependencyScanTrigger = Schema.Literals(["push", "schedule", "manual", "production"])
export type DependencyScanTrigger = typeof DependencyScanTrigger.Type

// Scan one repository's lockfiles. Without `commitSha` the scanner reads the tracked branch's
// head at scan time, so a push's truncated commit list never decides what is scanned.
export const DependencyScanJob = Schema.Struct({
	kind: Schema.Literal("dependency-scan"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	trigger: DependencyScanTrigger,
	commitSha: Schema.optionalKey(GitCommitSha),
	// The tracked branch head a branch sync just listed. A scheduled scan of that branch uses it
	// instead of asking the provider; unlike `commitSha` it keeps the scheduled precheck.
	knownHead: Schema.optionalKey(Schema.Struct({ ref: Schema.String, sha: GitCommitSha })),
})
export type DependencyScanJob = typeof DependencyScanJob.Type

/** What started a repository scan (secrets and infrastructure as code). */
export const RepoScanTrigger = Schema.Literals(["push", "schedule", "manual"])
export type RepoScanTrigger = typeof RepoScanTrigger.Type

// Scan one repository's tracked branch head for secrets and misconfigurations in the sandbox.
export const RepoScanJob = Schema.Struct({
	kind: Schema.Literal("repo-scan"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	externalRepoId: Schema.String,
	trigger: RepoScanTrigger,
	/** How many times the job waited for a checkout the sandbox was still cloning. */
	checkoutWaits: Schema.optionalKey(Schema.Number),
})
export type RepoScanJob = typeof RepoScanJob.Type

/**
 * An audit event a provider webhook carried (an org member added, a repository deleted, the app
 * installed). The provider maps it; `VcsSyncService` resolves the org and writes it to the audit trail.
 */
export const AuditEventJob = Schema.Struct({
	kind: Schema.Literal("audit-event"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	event: AuditTrailEventSchema,
	/**
	 * A force push to a branch other than the default: the worker checks whether one of the
	 * branch's open pull requests belongs to someone other than the pusher.
	 */
	forcedBranch: Schema.optionalKey(Schema.Struct({ repository: VcsRepositoryRef, branch: Schema.String })),
	/** How many times the job waited for its installation to be stored (a connect still finishing). */
	installationWaits: Schema.optionalKey(Schema.Number),
	deliveryId: Schema.optionalKey(Schema.String),
	/** The webhook's replay-guard keys, released if the job exhausts so a redelivery is accepted. */
	replayKeys: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type AuditEventJob = typeof AuditEventJob.Type

/**
 * Read the pushes an installation's rulesets refused since each repository's last read, for the
 * audit log. A scan stops after a bounded number of repositories and continues after the last one.
 */
export const RuleSuiteScanJob = Schema.Struct({
	kind: Schema.Literal("rule-suite-scan"),
	provider: VcsProviderId,
	externalInstallationId: Schema.String,
	afterRepositoryId: Schema.optionalKey(VcsRepositoryId),
	/** How many times this batch was retried after a provider rate limit. */
	attempt: Schema.optionalKey(Schema.Number),
})
export type RuleSuiteScanJob = typeof RuleSuiteScanJob.Type

export const VcsSyncJob = Schema.Union([
	AuditEventJob,
	RuleSuiteScanJob,
	InstallationSyncJob,
	SyncCommitsJob,
	PushJob,
	SyncBranchesJob,
	BranchEventJob,
	PullRequestEventJob,
	PullRequestCommentJob,
	PullRequestChecklistJob,
	PullRequestCiApprovedJob,
	WorkflowRunJob,
	WorkflowJobJob,
	DependencyScanJob,
	RepoScanJob,
])
export type VcsSyncJob = typeof VcsSyncJob.Type

export class VcsRepoPersistenceError extends Schema.TaggedError<VcsRepoPersistenceError>()(
	"@maple/http/errors/VcsRepoPersistenceError",
	{ message: Schema.String },
	{ httpApiStatus: 503 },
) {}

export class VcsRepoDecodeError extends Schema.TaggedError<VcsRepoDecodeError>()(
	"@maple/http/errors/VcsRepoDecodeError",
	{ message: Schema.String, table: Schema.String, column: Schema.optionalKey(Schema.String) },
	{ httpApiStatus: 500 },
) {}

export class VcsQueueError extends Schema.TaggedError<VcsQueueError>()(
	"@maple/http/errors/VcsQueueError",
	{ message: Schema.String },
	{ httpApiStatus: 503 },
) {}

export class VcsProviderError extends Schema.TaggedError<VcsProviderError>()(
	"@maple/http/errors/VcsProviderError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
		cause: Schema.optionalKey(Schema.Defect()),
	},
	{ httpApiStatus: 502 },
) {}

/**
 * The provider is certain the installation no longer exists / access is
 * permanently revoked at the installation level (e.g. GitHub's installation
 * token endpoint returning 410 Gone). The ONLY error the sync orchestrator treats
 * as a disconnect — raw HTTP status never drives that decision. Providers must
 * only raise this when the signal is unambiguous.
 */
export class VcsInstallationGoneError extends Schema.TaggedError<VcsInstallationGoneError>()(
	"@maple/http/errors/VcsInstallationGoneError",
	{ message: Schema.String },
	{ httpApiStatus: 410 },
) {}

/**
 * The provider is certain a specific repository is permanently inaccessible
 * (deleted / renamed / access lost). Scoped to the repo — never the installation.
 */
export class VcsRepoUnavailableError extends Schema.TaggedError<VcsRepoUnavailableError>()(
	"@maple/http/errors/VcsRepoUnavailableError",
	{ message: Schema.String },
	{ httpApiStatus: 404 },
) {}

/**
 * The provider is permanently refusing access to a specific repository for a
 * reason retrying cannot clear: GitHub answers `451 Unavailable For Legal
 * Reasons` (DMCA takedown, `{"block":{"reason":"dmca"}}`) or a `403` carrying
 * the same block body. Distinct from `VcsRepoUnavailableError` (deleted /
 * renamed / access lost) so the two are separable in telemetry — a blocked repo
 * needs an operator, a gone repo needs nothing.
 *
 * TERMINAL: the sync consumer must drain the job, never redeliver it. A DMCA
 * block on one repo retried ~12x per scheduled run, every 12h, for a year before
 * this existed.
 */
export class VcsRepositoryBlockedError extends Schema.TaggedError<VcsRepositoryBlockedError>()(
	"@maple/http/errors/VcsRepositoryBlockedError",
	{ message: Schema.String, status: Schema.optionalKey(Schema.Number) },
	{ httpApiStatus: 451 },
) {}

/**
 * A provider rate limit too far out to wait inline. `retryAfterSeconds` is seconds
 * until the budget resets (from `retry-after` / rate-limit headers). The sync
 * consumer redelivers the failed job with this delay; backfill catches it earlier
 * and requeues from a cursor (see `VcsCommitFetch.next`).
 */
export class VcsRateLimitedError extends Schema.TaggedError<VcsRateLimitedError>()(
	"@maple/http/errors/VcsRateLimitedError",
	{ message: Schema.String, retryAfterSeconds: Schema.Number },
	{ httpApiStatus: 429 },
) {}

export class VcsWebhookSignatureError extends Schema.TaggedError<VcsWebhookSignatureError>()(
	"@maple/http/errors/VcsWebhookSignatureError",
	{ message: Schema.String },
	{ httpApiStatus: 401 },
) {}

export class VcsWebhookParseError extends Schema.TaggedError<VcsWebhookParseError>()(
	"@maple/http/errors/VcsWebhookParseError",
	{ message: Schema.String },
	{ httpApiStatus: 400 },
) {}

export class UnknownVcsProviderError extends Schema.TaggedError<UnknownVcsProviderError>()(
	"@maple/http/errors/UnknownVcsProviderError",
	{ provider: Schema.String, message: Schema.String },
	{ httpApiStatus: 404 },
) {}

/**
 * The requested commit reference is not a resolvable git SHA — it failed the
 * strict 40-hex `GitCommitSha` shape. Telemetry `vcs.ref.head.revision` is
 * unguarded OTel data, so a value can be a short SHA, a tag, or arbitrary text;
 * the hover-card endpoint surfaces that as this distinct, non-retryable error
 * (422) rather than a generic 400, so the dashboard can render a muted
 * "non-standard commit reference" state instead of a failure.
 */
export class VcsCommitShaInvalidError extends Schema.TaggedError<VcsCommitShaInvalidError>()(
	"@maple/http/errors/VcsCommitShaInvalidError",
	{ message: Schema.String, sha: Schema.String },
	{ httpApiStatus: 422 },
) {}

/**
 * The SHA is a valid 40-hex commit, but no connected repository in the org
 * contains it (neither stored nor resolvable on the fly from any provider).
 */
export class VcsCommitNotFoundError extends Schema.TaggedError<VcsCommitNotFoundError>()(
	"@maple/http/errors/VcsCommitNotFoundError",
	{ message: Schema.String, sha: Schema.String },
	{ httpApiStatus: 404 },
) {}

export class OAuthStatePersistenceError extends Schema.TaggedError<OAuthStatePersistenceError>()(
	"@maple/http/errors/OAuthStatePersistenceError",
	{ message: Schema.String },
	{ httpApiStatus: 503 },
) {}

// The source reads behind the agent's code tools. Each is the answer to a wrong guess (a repository,
// path or ref that does not exist), so the 404 keeps their spans out of error tracking.

export class VcsSourceRepositoryNotFoundError extends Schema.TaggedError<VcsSourceRepositoryNotFoundError>()(
	"@maple/backend/vcs/VcsSourceRepositoryNotFoundError",
	{ repository: Schema.String, message: Schema.String },
	{ httpApiStatus: 404 },
) {}

export class VcsSourceFileNotFoundError extends Schema.TaggedError<VcsSourceFileNotFoundError>()(
	"@maple/backend/vcs/VcsSourceFileNotFoundError",
	{ repository: Schema.String, path: Schema.String, ref: Schema.String, message: Schema.String },
	{ httpApiStatus: 404 },
) {}

export class VcsSourceRefNotFoundError extends Schema.TaggedError<VcsSourceRefNotFoundError>()(
	"@maple/backend/vcs/VcsSourceRefNotFoundError",
	{ repository: Schema.String, ref: Schema.String, message: Schema.String },
	{ httpApiStatus: 404 },
) {}
