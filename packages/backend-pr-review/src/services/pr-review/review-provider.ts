import {
	type GitCommitSha,
	type PrReview,
	type PrReviewId,
	type PrReviewRepositoryConfig,
	type OrgId,
	PR_REVIEW_COMMENT_MARKER_PREFIX,
	prReviewAutoApproval,
	type PullRequestReviewThread,
	type SubmitPrReviewRequest,
	type VcsInstallation,
	type VcsRepo,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewFindings, PrReviews } from "@maple/db/tables"
import { Array as Arr, Cause, Effect, Exit, Option, Result, String as Str } from "effect"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import type { VcsProviderRegistry } from "@maple/backend-vcs/VcsProviderRegistry"
import type { makeRepoUpstream } from "./repo-upstream"
import { threadForFinding } from "./findings"
import {
	type PrReviewStatusNotice,
	prReviewCommentMarker,
	withReviewStatus,
	reviewCheckFor,
	pausedCheckFor,
	renderWithdrawalFailure,
	renderReopenReply,
	WITHDRAWAL_FAILURE_MARKER,
	buildPublication,
	providerApprovalRefusal,
} from "./review-publication"
import type { ReviewDbExecute } from "./review-persistence"
import type { ReconciledFindings } from "./finding-reconciliation"

export const makeReviewProvider = (
	dbExecute: ReviewDbExecute,
	providers: VcsProviderRegistry["Service"],
	{ upstreamFor }: Effect.Success<typeof makeRepoUpstream>,
) => {
	/** A write for one completed attempt; a no-op once the row was reclaimed for a new one. */
	const updateAttempt = (
		orgId: OrgId,
		reviewId: PrReviewId,
		commentAttempt: number,
		values: PG.UpdateSetOf<typeof PrReviews>,
	) =>
		dbExecute((db) =>
			db.run(
				PG.update(PrReviews)
					.set(values)
					.where(($) => [
						$.orgId.eq(orgId),
						$.id.eq(reviewId),
						$.status.eq("completed"),
						$.commentAttempt.eq(commentAttempt),
					]),
			),
		)

	/** The marker of the review's current comment; 0 for a row that is gone. */
	const commentAttemptOf = (orgId: OrgId, reviewId: PrReviewId) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviews)
					.select("commentAttempt")
					.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)])
					.limit(1),
			),
		).pipe(Effect.map((rows) => rows[0]?.commentAttempt ?? 0))

	/**
	 * Put a status notice on the review's own comment and its check run, so the
	 * review shows as running in CI. Best effort, each on its own: a review that cannot say
	 * it started still runs, and its finished result replaces both anyway.
	 * `attempt`: the comment to write, when the caller holds one; else the row's current one.
	 */
	const postReviewStatus = (
		orgId: OrgId,
		reviewId: PrReviewId,
		repo: VcsRepo,
		number: number,
		notice: PrReviewStatusNotice,
		attempt?: number,
	) =>
		Effect.gen(function* () {
			const target = yield* upstreamFor(orgId, repo)
			if (Option.isNone(target)) return
			const { provider, installation, ref } = target.value
			const marker = prReviewCommentMarker(
				reviewId,
				attempt ?? (yield* commentAttemptOf(orgId, reviewId)),
			)
			const warn = (what: string) =>
				Effect.catchCause((cause: Cause.Cause<unknown>) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning(`[PrReview] could not post the review status ${what}`).pipe(
								Effect.annotateLogs({
									orgId,
									number,
									status: notice.kind,
									cause: summarizeCause(cause),
								}),
							),
				)
			yield* Effect.all(
				[
					provider
						.writePullRequestSummaryComment(installation, ref, {
							number,
							marker,
							body: (existing) =>
								withReviewStatus(existing, marker, notice, provider.reviewerMention),
						})
						.pipe(warn("comment")),
					provider
						.writePullRequestCheck(
							installation,
							ref,
							reviewCheckFor(notice, provider.reviewerMention),
						)
						.pipe(warn("check run")),
				],
				{ concurrency: "unbounded", discard: true },
			)
		}).pipe(
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.logWarning("[PrReview] could not post the review status").pipe(
							Effect.annotateLogs({
								orgId,
								number,
								status: notice.kind,
								cause: summarizeCause(cause),
							}),
						),
			),
			Effect.withSpan("PrReviewService.postReviewStatus", {
				attributes: { orgId, "maple.pr_review.status_notice": notice.kind },
			}),
		)

	/**
	 * Dismiss the approvals Maple gave a pull request. A review never fails on it, but a
	 * withdrawal that could not be made is not silent: it is tried twice, logged as an error,
	 * and said on the pull request so a person can dismiss the approval.
	 * `keepHead`: an approval of this commit still stands, so a repeated push event spares it.
	 */
	const withdrawApprovals = (
		orgId: OrgId,
		repo: VcsRepo,
		number: number,
		reason: string,
		keepHead?: GitCommitSha,
	) =>
		Effect.gen(function* () {
			const target = yield* upstreamFor(orgId, repo)
			if (Option.isNone(target)) return
			const { provider, installation, ref } = target.value
			const withdrawn = yield* provider
				.withdrawPullRequestApprovals(installation, ref, {
					number,
					reason,
					...Option.match(Option.fromUndefinedOr(keepHead), {
						onNone: () => undefined,
						onSome: (keepHead) => ({ keepHead }),
					}),
				})
				.pipe(Effect.retry({ times: 1 }), Effect.exit)
			if (Exit.isSuccess(withdrawn)) {
				yield* Effect.annotateCurrentSpan("vcs.pull_request.approval", withdrawn.value)
				return
			}
			yield* Effect.annotateCurrentSpan("vcs.pull_request.approval", "withdraw_failed")
			yield* Effect.logError("[PrReview] could not withdraw the review's approval").pipe(
				Effect.annotateLogs({ orgId, number, cause: summarizeCause(withdrawn.cause) }),
			)
			yield* provider
				.writePullRequestSummaryComment(installation, ref, {
					number,
					marker: WITHDRAWAL_FAILURE_MARKER,
					body: () => renderWithdrawalFailure(reason),
				})
				.pipe(
					Effect.catchCauseFilter(nonInterruptCause, (cause) =>
						Effect.logError("[PrReview] could not say that the approval was not withdrawn").pipe(
							Effect.annotateLogs({ orgId, number, cause: summarizeCause(cause) }),
						),
					),
				)
		}).pipe(
			Effect.catchCauseFilter(nonInterruptCause, (cause) =>
				Effect.logError("[PrReview] could not withdraw the review's approval").pipe(
					Effect.annotateLogs({ orgId, number, cause: summarizeCause(cause) }),
				),
			),
			Effect.withSpan("PrReviewService.withdrawApprovals", { attributes: { orgId } }),
		)

	/** Say on the head's checks that pushes no longer start reviews. Best effort, like every status. */
	const postPausedCheck = (
		orgId: OrgId,
		repo: VcsRepo,
		headSha: GitCommitSha,
		limit: number,
		outsideAuthor: boolean,
	) =>
		Effect.gen(function* () {
			const target = yield* upstreamFor(orgId, repo)
			if (Option.isNone(target)) return
			const { provider, installation, ref } = target.value
			yield* provider.writePullRequestCheck(
				installation,
				ref,
				pausedCheckFor(headSha, limit, provider.reviewerMention, outsideAuthor),
			)
		}).pipe(
			Effect.catchCauseFilter(nonInterruptCause, (cause) =>
				Effect.logWarning("[PrReview] could not post the paused check").pipe(
					Effect.annotateLogs({ orgId, cause: summarizeCause(cause) }),
				),
			),
		)

	// Only the attempt returned by the active-to-completed write can reach publication.
	const publish = Effect.fnUntraced(function* (input: {
		readonly review: PrReview
		readonly attempt: number
		readonly nowMs: number
		readonly repo: VcsRepo
		readonly installation: VcsInstallation
		readonly config: PrReviewRepositoryConfig
		readonly request: Pick<SubmitPrReviewRequest, "partial" | "partialReason">
		readonly result: Pick<ReconciledFindings, "report" | "carried" | "approvalSignals" | "reopened">
		readonly keys: ReadonlyMap<string, string>
	}) {
		const { review, attempt, nowMs, repo, installation, config, request, keys } = input
		const { id: reviewId, orgId } = review
		const { report, carried, approvalSignals, reopened } = input.result
		const { resolved } = carried
		const ref = { externalRepoId: repo.externalRepoId, owner: repo.owner, name: repo.name }
		const provider = yield* providers.resolve(repo.provider).pipe(Effect.result)
		if (Result.isFailure(provider)) {
			yield* updateAttempt(orgId, reviewId, attempt, {
				publishError: Str.slice(0, 500)(provider.failure.message),
				updatedAt: nowMs,
			})
			return
		}
		const loadThreads = () =>
			provider.success
				.fetchReviewThreads(installation, ref, review.number)
				.pipe(Effect.orElseSucceed((): ReadonlyArray<PullRequestReviewThread> => []))
		// An early end gets the retry notice, not a half review that reads as finished. The partial
		// report stays stored for the review page.
		if (request.partial === true) {
			// Its own comment: a repeat that reclaimed the row already wrote a newer one.
			yield* postReviewStatus(
				orgId,
				reviewId,
				repo,
				review.number,
				{
					kind: "failed",
					headSha: review.headSha,
					reason: request.partialReason ?? "ended_early",
				},
				attempt,
			)
			// A review of the same head asked for again may end early after an approval; what it
			// saw is unknown, so the approval goes.
			if (config.autoApprove === true) {
				yield* withdrawApprovals(orgId, repo, review.number, "its latest review ended early")
			}
		} else {
			// A finding a review confirmed fixed that came back reopens its original thread rather
			// than posting a duplicate; any thread that is gone or refuses the reply falls back to
			// a new inline comment under the same handle below.
			const reopenedInThread = new Set<string>()
			const toReopen = Arr.filter(reopened, ({ previous }) => previous.commentId !== null)
			if (toReopen.length > 0) {
				const threads = yield* loadThreads()
				yield* Effect.forEach(
					toReopen,
					({ previous, finding }) => {
						const thread = threadForFinding(previous, threads)
						if (
							thread === undefined ||
							previous.commentId === null ||
							thread.commentsTruncated === true ||
							thread.comments.length >= 20
						)
							return Effect.void
						return provider.success
							.unresolveReviewThread(installation, ref, {
								number: review.number,
								threadId: thread.id,
								commentId: previous.commentId,
								reply: renderReopenReply(finding, review.headSha, repo.htmlUrl),
							})
							.pipe(
								Effect.tap(() =>
									Effect.sync(() => {
										reopenedInThread.add(previous.handle)
									}),
								),
								Effect.catchCause((cause) =>
									Cause.hasInterruptsOnly(cause)
										? Effect.interrupt
										: Effect.logWarning(
												"[PrReview] could not reopen a regressed finding's thread; posting a new comment",
											).pipe(
												Effect.annotateLogs({
													orgId,
													reviewId,
													handle: previous.handle,
													cause: summarizeCause(cause),
												}),
											),
								),
							)
					},
					{ discard: true },
				)
			}
			if (reopened.length > 0) {
				yield* Effect.annotateCurrentSpan("maple.pr_review.reopened_in_thread", reopenedInThread.size)
			}
			const approval =
				config.autoApprove === true
					? prReviewAutoApproval({
							report,
							carriedOpen: carried.open,
							uncheckedFixes: carried.uncheckedFixes ?? 0,
							...approvalSignals,
						})
					: undefined
			if (approval !== undefined) {
				yield* Effect.annotateCurrentSpan(
					"maple.pr_review.auto_approve",
					approval.approve ? "approve" : approval.refusal,
				)
			}
			const publicationInput = {
				reviewId,
				commentAttempt: attempt,
				repositoryUrl: repo.htmlUrl,
				isPrivate: repo.isPrivate,
				number: review.number,
				headSha: review.headSha,
				baseSha: review.baseSha,
				report,
				partial: false,
				carried,
				keys,
				...(reopenedInThread.size > 0 ? { reopenedInThread } : undefined),
				mention: provider.success.reviewerMention,
				...Option.match(Option.fromUndefinedOr(config.minInlineSeverity), {
					onNone: () => undefined,
					onSome: (minInlineSeverity) => ({ minInlineSeverity }),
				}),
				...(config.blockOnContractBreaks === true ? { blockOnContractBreaks: true } : undefined),
				...Option.match(Option.fromUndefinedOr(approval), {
					onNone: () => undefined,
					onSome: (approval) => ({ approval }),
				}),
			}
			const publication = buildPublication(publicationInput)
			const published = yield* provider.success
				.publishPullRequestReview(installation, ref, publication)
				.pipe(Effect.result)
			if (Result.isFailure(published)) {
				// Recorded, not retried: the usual cause is the installation not having
				// accepted `checks: write` yet, and the report itself is already safe.
				yield* Effect.logWarning("[PrReview] could not publish the review to the provider").pipe(
					Effect.annotateLogs({ orgId, reviewId, error: published.failure.message }),
				)
				yield* Effect.annotateCurrentSpan({ "maple.pr_review.published": false })
				yield* updateAttempt(orgId, reviewId, attempt, {
					publishError: Str.slice(0, 500)(published.failure.message),
					updatedAt: nowMs,
				})
				// The refusal never reached the provider, so an earlier approval would still stand.
				if (approval?.approve === false) {
					yield* withdrawApprovals(orgId, repo, review.number, approval.reason)
				}
			} else {
				yield* Effect.annotateCurrentSpan({ "maple.pr_review.published": true })
				yield* updateAttempt(orgId, reviewId, attempt, {
					checkRunUrl: published.success.checkRunUrl,
					commentUrl: published.success.commentUrl,
					reviewUrl: published.success.reviewUrl,
					publishError: null,
					updatedAt: nowMs,
				})
				// The review cleared the change but the provider would not approve it (a draft, an
				// author without push access): the comment says so, or it reads as a lost approval.
				const providerRefusal =
					approval?.approve === true && published.success.approval !== undefined
						? providerApprovalRefusal(published.success.approval)
						: undefined
				// The publication asked to withdraw and the provider did not say it had: an approval
				// may still stand, so it is tried again here, where a failure is told to the pull request.
				if (approval?.approve === false && published.success.approval === undefined) {
					yield* withdrawApprovals(orgId, repo, review.number, approval.reason)
				}
				if (providerRefusal !== undefined) {
					const explained = buildPublication({ ...publicationInput, providerRefusal })
					yield* provider.success
						.writePullRequestSummaryComment(installation, ref, {
							number: review.number,
							marker: explained.summaryComment.marker,
							body: () => explained.summaryComment.body,
						})
						.pipe(
							Effect.catchCauseFilter(nonInterruptCause, (cause) =>
								Effect.logWarning(
									"[PrReview] could not say why the approval was refused",
								).pipe(
									Effect.annotateLogs({
										orgId,
										reviewId,
										cause: summarizeCause(cause),
									}),
								),
							),
						)
				}
				yield* Effect.forEach(
					published.success.inlineComments,
					({ key, commentId }) =>
						dbExecute((db) =>
							db.run(
								PG.update(PrReviewFindings)
									.set({ commentId })
									.where(($) => [$.id.eq(key)]),
							),
						),
					{ discard: true },
				)
				// If a regressed finding could neither reopen its old thread nor record a new
				// inline comment, detach the stale resolved commentId so the next review does not
				// mistake the old resolved thread for a human resolution of the regression.
				const inlineReceiptKeys = new Set(Arr.map(published.success.inlineComments, ({ key }) => key))
				const detachedReopened = Arr.filter(
					reopened,
					({ previous }) =>
						previous.commentId !== null &&
						!reopenedInThread.has(previous.handle) &&
						!inlineReceiptKeys.has(previous.id),
				)
				yield* Effect.forEach(
					detachedReopened,
					({ previous }) =>
						dbExecute((db) =>
							db.run(
								PG.update(PrReviewFindings)
									.set({ commentId: null })
									.where(($) => [$.id.eq(previous.id)]),
							),
						),
					{ discard: true },
				)
				// Each push posts a new summary; the earlier ones fold away as outdated, so
				// the pull request reads one review instead of one per push. Losing this only
				// leaves them open, so a refusal is logged.
				const hidden = yield* provider.success
					.hideEarlierComments(installation, ref, {
						number: review.number,
						prefix: PR_REVIEW_COMMENT_MARKER_PREFIX,
						keep: publication.summaryComment.marker,
					})
					.pipe(
						Effect.catchCauseFilter(nonInterruptCause, (cause) =>
							Effect.logWarning("[PrReview] could not hide earlier review comments").pipe(
								Effect.annotateLogs({
									orgId,
									reviewId,
									cause: summarizeCause(cause),
								}),
								Effect.as(0),
							),
						),
					)
				yield* Effect.annotateCurrentSpan("maple.pr_review.earlier_comments_hidden", hidden)
			}
		}

		// A fixed finding's thread is answered and resolved, so the conversation shows it.
		const toResolve = Arr.filter(resolved, (finding) => finding.commentId !== null)
		if (toResolve.length === 0) return
		const threads = yield* loadThreads()
		yield* Effect.forEach(
			toResolve,
			(finding) => {
				const thread = threadForFinding(finding, threads)
				if (thread === undefined || thread.isResolved || finding.commentId === null)
					return Effect.void
				return provider.success
					.resolveReviewThread(installation, ref, {
						number: review.number,
						threadId: thread.id,
						commentId: finding.commentId,
						reply: `Fixed in \`${Str.slice(0, 7)(review.headSha)}\`.`,
					})
					.pipe(
						Effect.catchCauseFilter(nonInterruptCause, (cause) =>
							Effect.logWarning("[PrReview] could not resolve a fixed finding's thread").pipe(
								Effect.annotateLogs({
									orgId,
									reviewId,
									handle: finding.handle,
									cause: summarizeCause(cause),
								}),
							),
						),
					)
			},
			{ discard: true },
		)
	})

	return { postReviewStatus, withdrawApprovals, postPausedCheck, publish }
}
