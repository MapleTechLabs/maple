/**
 * Re-render and update the current head's summary comment and check run after a reply settles
 * one or more findings, without running a new review.
 *
 * Read-only against Postgres: the stored review report stays immutable for analytics, while the
 * summary comment and check run are re-rendered from the latest tracked finding statuses.
 */
import {
	type GitCommitSha,
	type OrgId,
	PrReviewMergeStep,
	PrReviewReport,
	type VcsRepositoryId,
	mergeStepKey,
	parseMergeStepTicks,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewFindings, PrReviewMergeSteps, PrReviews, type PrReviewFindingRow } from "@maple/db/tables"
import { Array as Arr, Cause, Effect, Number as Num, Option, Result, Semaphore } from "effect"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import type { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { type TrackedFinding, uncheckedFixes } from "./findings"
import type { makeRepoUpstream } from "./repo-upstream"
import { ACTIVE_STATUSES, type ReviewDbExecute, toPersistence } from "./review-persistence"
import { buildPublication, type CarriedFindings, isReviewStatusNotice } from "./review-publication"

const toTracked = (row: PrReviewFindingRow): TrackedFinding => ({
	id: row.id,
	handle: row.handle,
	path: row.path,
	line: row.line,
	category: row.category,
	severity: row.severity,
	title: row.title,
	status: row.status,
	commentId: row.commentId ?? null,
	resolvedSha: row.resolvedSha ?? null,
})

export const makeReviewRefresh = (
	dbExecute: ReviewDbExecute,
	repositories: VcsRepository["Service"],
	{ upstreamFor }: Pick<Effect.Success<typeof makeRepoUpstream>, "upstreamFor">,
) => {
	// Serialize concurrent settlement refreshes for the same pull request so out-of-order
	// writes cannot overwrite a newer finding snapshot.
	const refreshLocks = new Map<string, { readonly gate: Semaphore.Semaphore; waiters: number }>()
	const withRefreshLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
		Effect.acquireUseRelease(
			Effect.sync(() => {
				let entry = refreshLocks.get(key)
				if (entry === undefined) {
					entry = { gate: Semaphore.makeUnsafe(1), waiters: 0 }
					refreshLocks.set(key, entry)
				}
				entry.waiters = Num.increment(entry.waiters)
				return entry
			}),
			(entry) => entry.gate.withPermits(1)(effect),
			(entry) =>
				Effect.sync(() => {
					entry.waiters = Num.decrement(entry.waiters)
					if (entry.waiters <= 0 && refreshLocks.get(key) === entry) {
						refreshLocks.delete(key)
					}
				}),
		)

	/**
	 * The published completed review for `headSha`, only while no review of this pull request is
	 * queued or running. Partial or failed-publish rows have no summary comment and return none.
	 */
	const loadCurrentReview = (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		number: number,
		headSha: GitCommitSha,
	) =>
		Effect.gen(function* () {
			const active = yield* dbExecute((db) =>
				db.run(
					PG.from(PrReviews)
						.select("id")
						.where(($) => [
							$.orgId.eq(orgId),
							$.repositoryId.eq(repositoryId),
							$.number.eq(number),
							$.status.in_(...ACTIVE_STATUSES),
						])
						.limit(1),
				),
			)
			if (active.length > 0) return Option.none()
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(PrReviews)
						.select(
							"id",
							"headSha",
							"baseSha",
							"commentAttempt",
							"reportJson",
							"commentUrl",
							"publishError",
						)
						.where(($) => [
							$.orgId.eq(orgId),
							$.repositoryId.eq(repositoryId),
							$.number.eq(number),
							$.headSha.eq(headSha),
							$.status.eq("completed"),
						])
						.limit(1),
				),
			)
			const row = rows[0]
			if (
				row === undefined ||
				row.reportJson === null ||
				row.commentUrl === null ||
				row.publishError !== null
			) {
				return Option.none()
			}
			return Option.some({
				id: row.id,
				headSha: row.headSha,
				baseSha: row.baseSha,
				commentAttempt: row.commentAttempt,
				report: row.reportJson,
			})
		})

	const loadTracked = (orgId: OrgId, repositoryId: VcsRepositoryId, number: number) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviewFindings)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.repositoryId.eq(repositoryId), $.number.eq(number)]),
			),
		).pipe(Effect.map((rows) => Arr.map(rows, toTracked)))

	const loadReviewHistory = (orgId: OrgId, repositoryId: VcsRepositoryId, number: number) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviews)
					.select(($) => ({
						headSha: $.headSha,
						wholeDiff: PG.sql(PG.bool)`coalesce((${$.reportJson}->>'wholeDiff')::boolean, false)`,
					}))
					.where(($) => [
						$.orgId.eq(orgId),
						$.repositoryId.eq(repositoryId),
						$.number.eq(number),
						$.status.eq("completed"),
					])
					.orderBy(($) => [[$.finishedAt, "desc"]]),
			),
		)

	const loadMergeSteps = (orgId: OrgId, repositoryId: VcsRepositoryId, number: number) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviewMergeSteps)
					.select("key", "kind", "title", "status", "doneBy")
					.where(($) => [$.orgId.eq(orgId), $.repositoryId.eq(repositoryId), $.number.eq(number)]),
			),
		)

	/**
	 * Refresh the summary comment and check run for `headSha` using the current tracked findings.
	 * Never fails: a refresh error is logged so an already-posted reply is never marked failed.
	 */
	const refreshSummary = (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		number: number,
		headSha: GitCommitSha,
	): Effect.Effect<boolean> =>
		withRefreshLock(
			`${orgId}:${repositoryId}:${number}`,
			Effect.gen(function* () {
				const current = yield* loadCurrentReview(orgId, repositoryId, number, headSha)
				if (Option.isNone(current)) {
					yield* Effect.annotateCurrentSpan(
						"maple.pr_reply.summary_refresh_skipped",
						"no_current_review",
					)
					return false
				}
				const review = current.value
				const repo = yield* repositories
					.getRepositoryById(orgId, repositoryId)
					.pipe(Effect.mapError(toPersistence))
				if (Option.isNone(repo)) return false
				const upstream = yield* upstreamFor(orgId, repo.value)
				if (Option.isNone(upstream)) return false
				const { provider, installation, ref } = upstream.value

				// Confirm the pull request has not moved past the head this reply read.
				const liveHead = yield* provider
					.fetchPullRequestHead(installation, ref, number)
					.pipe(Effect.result)
				if (Result.isFailure(liveHead)) {
					yield* Effect.logWarning(
						"[PrReply] could not verify pull request head before summary refresh",
					).pipe(
						Effect.annotateLogs({
							orgId,
							reviewId: review.id,
							number,
							error: liveHead.failure.message,
						}),
					)
					yield* Effect.annotateCurrentSpan(
						"maple.pr_reply.summary_refresh_skipped",
						"head_unreadable",
					)
					return false
				}
				if (liveHead.success.headSha !== headSha) {
					yield* Effect.annotateCurrentSpan("maple.pr_reply.summary_refresh_skipped", "stale_head")
					return false
				}

				const storedReport = review.report
				const [config, unchecked, beforeMerge] = yield* Effect.all(
					[
						repositories
							.getEffectivePrReviewConfig(orgId, repositoryId)
							.pipe(Effect.mapError(toPersistence)),
						storedReport.wholeDiff === true
							? Effect.succeed(0)
							: loadReviewHistory(orgId, repositoryId, number),
						storedReport.beforeMerge === undefined || storedReport.beforeMerge.length === 0
							? Effect.succeed(storedReport.beforeMerge)
							: loadMergeSteps(orgId, repositoryId, number).pipe(
									Effect.map((steps) => {
										if (steps.length === 0) return storedReport.beforeMerge
										const byKey = new Map(
											Arr.map(steps, (step) => [step.key, step] as const),
										)
										return Arr.map(storedReport.beforeMerge ?? [], (step) => {
											const key = step.key ?? mergeStepKey(step)
											const row = byKey.get(key)
											if (row === undefined) return step
											const { done: _done, doneBy: _doneBy, ...base } = step
											return new PrReviewMergeStep({
												...base,
												key,
												...(row.status === "done"
													? {
															done: true,
															...Option.match(
																Option.fromNullishOr(row.doneBy),
																{
																	onNone: () => undefined,
																	onSome: (doneBy) => ({ doneBy }),
																},
															),
														}
													: undefined),
											})
										})
									}),
								),
					],
					{ concurrency: "unbounded" },
				)
				const mergeLiveTicks = (
					steps: ReadonlyArray<PrReviewMergeStep> | undefined,
					existing: string,
				): ReadonlyArray<PrReviewMergeStep> | undefined => {
					if (steps === undefined || steps.length === 0) return steps
					const liveTicks = parseMergeStepTicks(existing)
					if (liveTicks.size === 0) return steps
					return Arr.map(steps, (step) => {
						const key = step.key ?? mergeStepKey(step)
						const ticked = liveTicks.get(key)
						if (ticked === undefined) return step
						const { done: _done, doneBy: _doneBy, ...base } = step
						return new PrReviewMergeStep({
							...base,
							key,
							...(ticked
								? {
										done: true,
										...Option.match(Option.fromNullishOr(step.doneBy), {
											onNone: () => undefined,
											onSome: (doneBy) => ({ doneBy }),
										}),
									}
								: undefined),
						})
					})
				}

				const buildCurrentPublication = (
					currentTracked: ReadonlyArray<TrackedFinding>,
					steps: ReadonlyArray<PrReviewMergeStep> | undefined,
				) => {
					const uncheckedCount =
						typeof unchecked === "number" ? unchecked : uncheckedFixes(unchecked, currentTracked)
					const trackedByHandle = new Map(
						Arr.map(currentTracked, (finding) => [finding.handle, finding] as const),
					)
					const openFindings = Arr.filter(storedReport.findings, (finding) => {
						if (finding.handle === undefined) return true
						const row = trackedByHandle.get(finding.handle)
						return row === undefined || row.status === "open"
					})
					const openHandles = new Set(
						Arr.flatMap(openFindings, (finding) =>
							finding.handle === undefined ? [] : [finding.handle],
						),
					)
					const carriedOpen = Arr.filter(
						currentTracked,
						(finding) => finding.status === "open" && !openHandles.has(finding.handle),
					)
					const carriedResolved = Arr.filter(
						currentTracked,
						(finding) => finding.status === "resolved" && finding.resolvedSha === review.headSha,
					)
					const hasIssues = Arr.some(
						[...openFindings, ...carriedOpen],
						(finding) => finding.severity !== "info",
					)
					const {
						confidence: _confidence,
						confidenceReason: _confidenceReason,
						...reportBase
					} = storedReport
					const refreshedReport = new PrReviewReport({
						...reportBase,
						...Option.match(Option.fromUndefinedOr(steps), {
							onNone: () => undefined,
							onSome: (beforeMerge) => ({ beforeMerge }),
						}),
						findings: openFindings,
						verdict: hasIssues
							? "issues"
							: storedReport.verdict === "issues"
								? "clean"
								: storedReport.verdict,
					})
					const carried: CarriedFindings = {
						open: carriedOpen,
						resolved: carriedResolved,
						uncheckedFixes: uncheckedCount,
					}
					return buildPublication({
						reviewId: review.id,
						commentAttempt: review.commentAttempt,
						repositoryUrl: repo.value.htmlUrl,
						isPrivate: repo.value.isPrivate,
						number,
						headSha: review.headSha,
						baseSha: review.baseSha,
						report: refreshedReport,
						partial: false,
						carried,
						mention: provider.reviewerMention,
						...(config.blockOnContractBreaks === true
							? { blockOnContractBreaks: true }
							: undefined),
					})
				}

				// Re-verify review attempt and re-read tracked findings right before writing so neither
				// a replaced review nor a concurrent reply settlement is overwritten with a stale snapshot.
				const [stillCurrent, latestTracked] = yield* Effect.all(
					[
						loadCurrentReview(orgId, repositoryId, number, headSha),
						loadTracked(orgId, repositoryId, number),
					],
					{ concurrency: 2 },
				)
				if (
					Option.isNone(stillCurrent) ||
					stillCurrent.value.commentAttempt !== review.commentAttempt
				) {
					yield* Effect.annotateCurrentSpan(
						"maple.pr_reply.summary_refresh_skipped",
						"review_replaced",
					)
					return false
				}
				const publication = buildCurrentPublication(latestTracked, beforeMerge)

				const warn = (what: string) =>
					Effect.catchCause((cause: Cause.Cause<unknown>) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning(`[PrReply] could not refresh the review ${what}`).pipe(
									Effect.annotateLogs({
										orgId,
										reviewId: review.id,
										number,
										cause: summarizeCause(cause),
									}),
								),
					)
				// Gate the check update on an eligible published summary comment for this attempt:
				// a lookup failure, missing marker (e.g. a partial repeat carrying an earlier attempt's
				// commentUrl), or status notice skips both writes so the check never diverges from the comment.
				let summaryEligible = false
				let checkPublication = publication
				yield* provider
					.writePullRequestSummaryComment(installation, ref, {
						number,
						marker: publication.summaryComment.marker,
						body: (existing) => {
							if (existing === undefined || isReviewStatusNotice(existing)) {
								return undefined
							}
							summaryEligible = true
							const mergedSteps = mergeLiveTicks(beforeMerge, existing)
							if (mergedSteps === beforeMerge) return publication.summaryComment.body
							checkPublication = buildCurrentPublication(latestTracked, mergedSteps)
							return checkPublication.summaryComment.body
						},
					})
					.pipe(warn("summary comment"))
				if (!summaryEligible) {
					yield* Effect.annotateCurrentSpan(
						"maple.pr_reply.summary_refresh_skipped",
						"ineligible_comment",
					)
					return false
				}
				yield* provider
					.writePullRequestCheck(installation, ref, {
						name: checkPublication.checkName,
						headSha: checkPublication.headSha,
						state: { status: "completed", conclusion: checkPublication.conclusion },
						title: checkPublication.title,
						summary: checkPublication.summary,
						annotations: checkPublication.annotations,
						skipIfInProgress: true,
					})
					.pipe(warn("check run"))
				return true
			}),
		).pipe(
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.logWarning("[PrReply] could not refresh the review summary").pipe(
							Effect.annotateLogs({ orgId, number, cause: summarizeCause(cause) }),
							Effect.as(false),
						),
			),
			Effect.withSpan("PrReviewConversationService.refreshSummary", {
				attributes: { orgId, "vcs.pull_request.number": number },
			}),
		)

	return { refreshSummary }
}
