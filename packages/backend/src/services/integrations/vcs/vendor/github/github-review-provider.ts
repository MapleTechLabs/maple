import {
	type PullRequestReviewPublication,
	type VcsInstallation,
	type VcsRepositoryRef,
} from "@maple/domain/http"
import { type Context, Effect, Option, String as Str, Array as Arr } from "effect"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { anchorComments } from "@maple/backend/services/integrations/vcs/diff-anchors"
import { type GithubAppClient, GithubAppError } from "./GithubAppClient"
import { toVcsError } from "./github-provider-errors"

/**
 * Reviews a pull request may already have for Maple to approve it. The review list reads 1,000,
 * so an approval is given only well short of that: it and the reviews after it stay findable.
 */
const MAX_REVIEWS_BEFORE_APPROVAL = 900

export const makeReviewProvider = (
	client: Context.Service.Shape<typeof GithubAppClient>,
	appBotLogin: string | undefined,
) => {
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
		const reviews = yield* client.listPullRequestReviews(id, repo.owner, repo.name, publication.number)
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
			yield* Effect.annotateCurrentSpan("vcs.pull_request.review_comments_unanchored", dropped.length)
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
				return submitted.key !== undefined && posted !== undefined && posted.path === submitted.path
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
								Effect.logWarning("[GitHub] could not apply the review's approval").pipe(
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
				(published, approval) => (approval === undefined ? published : { ...published, approval }),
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

	const writePullRequestCheck: VcsProviderClient["writePullRequestCheck"] = (installation, repo, input) =>
		client
			.upsertCheckRun(installation.externalInstallationId, repo.owner, repo.name, {
				...input,
				annotations: input.annotations ?? [],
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

	return {
		publishPullRequestReview,
		withdrawPullRequestApprovals,
		writePullRequestSummaryComment,
		writePullRequestCheck,
	}
}
