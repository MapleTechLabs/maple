/**
 * Code review of pull requests, observability included.
 *
 * The service coordinates admission, submission and failure for each review.
 *
 *   1. A `pull_request` webhook lands (`onPullRequestEvent`). If the repository has opted in and
 *      the delivery is one worth reviewing, a `pr_reviews` row is written and one turn of the
 *      `pr-review` agent is started on a chat session named after it, exactly the way an
 *      investigation's autonomous pass is started.
 *   2. The agent files its report through `submit_review` (`submitReview`). The report is
 *      persisted first, then posted to the provider as a check run plus a comment-only review.
 *      A post the provider refuses is recorded on the row, never retried into the agent's run.
 *   3. The turn ends without a report (`failReview`), and the row says so.
 *
 * The pull request a review is posted to is bound here at trigger time and read back from the
 * row, never taken from tool arguments: a prompt injection in a diff cannot redirect the post.
 */
import { randomUUID } from "node:crypto"
import {
	type GitCommitSha,
	type PrReviewId,
	type PrReviewPersistenceError,
	type OrgId,
	PrReview,
	PrReviewNotFoundError,
	type PrReviewModel,
	type PrReviewSkipReason,
	PrReviewTelemetry,
	openContractBreaks,
	prReviewFailureReason,
	type PullRequestChecklistJob,
	type PullRequestEventJob,
	type SubmitPrReviewRequest,
	type VcsInstallation,
	type VcsRepo,
	type VcsRepositoryId,
} from "@maple/domain/http"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewMergeSteps, PrReviews, type PrReviewRow } from "@maple/db/tables"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Duration,
	Effect,
	Exit,
	Layer,
	Option,
	Result,
	Schema,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { PollersClusterWake } from "@maple/backend-platform/cluster-wake"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import { VcsProviderRegistry } from "@maple/backend-vcs/VcsProviderRegistry"
import { VcsRepository } from "@maple/backend-vcs/VcsRepository"
import { makeRepoUpstream } from "./repo-upstream"
import { FindingEmbedder } from "./FindingEmbedder"
import { isRuntimeSource } from "./telemetry/diff"
import { POST_MERGE_FIRST_LOOK } from "./telemetry/post-merge"
import { PrReviewTelemetryService } from "./telemetry/PrReviewTelemetryService"
import {
	buildChecklist,
	checklistAttributes,
	NO_DETECTED_STEPS,
	reconcileMergeSteps,
} from "./merge-checklist"
import { lineStillEmits, withDismissals } from "./telemetry/render"
import { pathIgnored } from "./findings"
import { renderMergeReminder } from "./review-publication"
import { ACTIVE_STATUSES, makeReviewUpdates, toPersistence } from "./review-persistence"
import { makeReviewProvider } from "./review-provider"
import { makeReviewKickoff } from "./review-kickoff"
import { makeFindingHistory } from "./finding-history"
import { makeFindingReconciliation } from "./finding-reconciliation"
import { makeReviewAdmission, utcDayStart } from "./review-admission"
import { uncountReviewStarted } from "@maple/backend-vcs/pr-review-activity"

export { PR_REVIEW_PUSH_DEBOUNCE_SECONDS, isTrustedAuthorAssociation } from "./review-admission"

export {
	buildReviewKickoff,
	withGeneratedPaths,
	PR_REVIEW_RULE_FILES,
	type RepositoryRuleFile,
} from "./review-kickoff"

export {
	PR_REVIEW_CHECK_NAME,
	type CarriedFindings,
	prReviewCommentMarker,
	PrReviewStatusNotice,
	withReviewStatus,
	reviewCheckFor,
	type ReviewMarkdownInput,
	renderBeforeMerge,
	renderWithdrawalFailure,
	WITHDRAWAL_FAILURE_MARKER,
	MERGE_REMINDER_MARKER,
	renderMergeReminder,
	renderReviewMarkdown,
	renderCheckSummary,
	renderSummaryComment,
	renderReopenReply,
	clampSummary,
	buildPublication,
	providerApprovalRefusal,
} from "./review-publication"

export interface PrReviewTriggerOutcome {
	readonly reviewId: PrReviewId | null
	readonly outcome: "started" | "deferred" | "skipped" | "failed"
	readonly skipReason?: PrReviewSkipReason
}

export interface PrReviewServiceApi {
	/**
	 * Webhook entry point. Never fails: a delivery the VCS layer already handled must not be
	 * redelivered because the review side had a bad minute.
	 */
	readonly onPullRequestEvent: (
		orgId: OrgId,
		job: PullRequestEventJob,
	) => Effect.Effect<PrReviewTriggerOutcome>
	/**
	 * Marks a still-queued deferred review failed after cluster retry exhaustion, leaving rows
	 * that already started, completed, or were superseded untouched.
	 */
	readonly settleExhaustedDeferredReview: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		prNumber: number,
		headSha: GitCommitSha,
	) => Effect.Effect<void, PrReviewPersistenceError>
	readonly getReview: (
		orgId: OrgId,
		reviewId: PrReviewId,
	) => Effect.Effect<Option.Option<PrReview>, PrReviewPersistenceError>

	/**
	 * The model the organization picked for its reviews and replies, or none for the deployment's
	 * default. Never fails: an unreadable setting reviews on the default.
	 */
	readonly reviewModel: (orgId: OrgId) => Effect.Effect<Option.Option<PrReviewModel>>

	/**
	 * The repository, pull request and commit a review reads: its checkout starts before the agent
	 * asks, and its diff tools are pinned to them.
	 */
	readonly reviewTarget: (
		orgId: OrgId,
		reviewId: PrReviewId,
	) => Effect.Effect<
		Option.Option<{
			readonly repository: string
			readonly number: number
			readonly headSha: GitCommitSha
		}>,
		PrReviewPersistenceError
	>
	/**
	 * Record the agent's report and post it to the provider. The row is `completed` once the
	 * report is stored, whether or not the provider accepted the post.
	 */
	readonly submitReview: (
		orgId: OrgId,
		reviewId: PrReviewId,
		request: SubmitPrReviewRequest,
	) => Effect.Effect<void, PrReviewPersistenceError | PrReviewNotFoundError>

	/**
	 * Review a head now, as someone asked with `@maple review`: no debounce, drafts included, and a
	 * head that was already reviewed is reviewed again. Never fails, like the webhook entry.
	 */
	readonly reviewNow: (orgId: OrgId, job: PullRequestEventJob) => Effect.Effect<PrReviewTriggerOutcome>

	/**
	 * Review a head whose CI someone with write access let go, as the webhook would for a trusted
	 * author: an outside contributor's pull request is reviewed once a maintainer approves its run.
	 */
	readonly onCiApproved: (orgId: OrgId, job: PullRequestEventJob) => Effect.Effect<PrReviewTriggerOutcome>

	/**
	 * Someone ticked or unticked "Before merge" steps on a review comment. Never fails, like the
	 * webhook entry: a lost tick shows unticked on the next comment, and can be ticked again.
	 */
	readonly onMergeStepsTicked: (orgId: OrgId, job: PullRequestChecklistJob) => Effect.Effect<void>

	/**
	 * Adds what a turn of this review cost the provider, in microdollars, whatever the review's
	 * status: a superseded or failed turn was billed too.
	 */
	readonly addCost: (
		orgId: OrgId,
		reviewId: PrReviewId,
		costMicrousd: number,
	) => Effect.Effect<void, PrReviewPersistenceError>

	/** The turn ended without a report. */
	readonly failReview: (
		orgId: OrgId,
		reviewId: PrReviewId,
		error: string,
	) => Effect.Effect<void, PrReviewPersistenceError>

	/**
	 * A superseded review's agent never ran: its day gets the slot back, and the head counts as never
	 * started. A start later than `turnStartedAt` is another attempt's, and stays.
	 */
	readonly returnUnusedStart: (
		orgId: OrgId,
		reviewId: PrReviewId,
		turnStartedAt?: number,
	) => Effect.Effect<void, PrReviewPersistenceError>
}

const decodeReview = Schema.decodeUnknownSync(PrReview)

const rowToReview = (row: PrReviewRow): PrReview =>
	decodeReview({
		id: row.id,
		orgId: row.orgId,
		repositoryId: row.repositoryId,
		number: row.number,
		headSha: row.headSha,
		baseSha: row.baseSha ?? null,
		url: row.url,
		title: row.title ?? null,
		status: row.status,
		skipReason: row.skipReason ?? null,
		sessionId: row.sessionId ?? null,
		report: row.reportJson ?? null,
		score: row.score ?? null,
		checkRunUrl: row.checkRunUrl ?? null,
		commentUrl: row.commentUrl ?? null,
		reviewUrl: row.reviewUrl ?? null,
		publishError: row.publishError ?? null,
		error: row.error ?? null,
		model: row.model ?? null,
		inputTokens: row.inputTokens ?? null,
		outputTokens: row.outputTokens ?? null,
		startedAt: row.startedAt,
		finishedAt: row.finishedAt,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		postMergeStatus: row.postMergeStatus ?? null,
		postMerge: row.postMergeJson ?? null,
	})

export class PrReviewService extends Context.Service<PrReviewService, PrReviewServiceApi>()(
	"@maple/backend/services/pr-review/PrReviewService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "PrReviewService", toPersistence)
			const repositories = yield* VcsRepository
			const providers = yield* VcsProviderRegistry
			// None outside the agent's Worker; then the feedback filter is off.
			const embedderOption = yield* FindingEmbedder
			const embedder = Option.getOrUndefined(embedderOption)
			const telemetryReader = yield* PrReviewTelemetryService

			const getReview: PrReviewServiceApi["getReview"] = Effect.fn("PrReviewService.getReview")(
				function* (orgId, reviewId) {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.select()
								.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)])
								.limit(1),
						),
					)
					return Option.fromUndefinedOr(rows[0]).pipe(Option.map(rowToReview))
				},
			)

			const upstream = yield* makeRepoUpstream
			const { upstreamFor } = upstream
			const updates = makeReviewUpdates(dbExecute)
			const { updateWhere } = updates
			const provider = makeReviewProvider(dbExecute, providers, upstream)
			const { postReviewStatus } = provider
			const kickoff = makeReviewKickoff(upstream, telemetryReader)
			const history = makeFindingHistory(dbExecute, upstream)
			const findings = makeFindingReconciliation(
				database,
				dbExecute,
				upstream,
				history,
				kickoff.generatedPathsAt,
				embedder,
			)
			/**
			 * A merged pull request's last review with telemetry facts gets a look at production once
			 * the merge ships (`PrReviewPostMergeService`). Called by the merge, and by a review that
			 * finishes after its pull request merged. Once per pull request: a redelivered event finds
			 * the row already scheduled.
			 */
			const schedulePostMerge = (
				orgId: OrgId,
				repositoryId: VcsRepositoryId,
				merge: {
					readonly number: number
					readonly mergeCommitSha: string | null
					readonly mergedAtMs: number
				},
				nowMs: number,
			) =>
				Effect.gen(function* () {
					const config = yield* repositories.getEffectivePrReviewConfig(orgId, repositoryId)
					if (config.postMergeCheck === false) return
					const dueAt = Num.sum(merge.mergedAtMs, Duration.toMillis(POST_MERGE_FIRST_LOOK))
					// Serialize per PR so concurrent merge webhooks and late review submissions
					// never schedule two post-merge evaluations (or post duplicate comments).
					const scheduled = yield* database.execute((db) =>
						db.transaction(
							Effect.gen(function* () {
								yield* db.execute(
									Orm.sql`select pg_advisory_xact_lock(hashtext(${`${orgId}:${repositoryId}:${merge.number}`}), hashtext('pr_review_post_merge'))`,
								)
								const alreadyScheduled = yield* db.run(
									PG.from(PrReviews)
										.select("id")
										.where(($) => [
											$.orgId.eq(orgId),
											$.repositoryId.eq(repositoryId),
											$.number.eq(merge.number),
											$.postMergeStatus.isNotNull(),
										])
										.limit(1),
								)
								if (alreadyScheduled.length > 0) return undefined
								const latest = yield* db.run(
									PG.from(PrReviews)
										.select("id", "commentAttempt")
										.where(($) => [
											$.orgId.eq(orgId),
											$.repositoryId.eq(repositoryId),
											$.number.eq(merge.number),
											$.status.eq("completed"),
											$.telemetryJson.isNotNull(),
										])
										.orderBy(($) => [[$.finishedAt, "desc"]])
										.limit(1),
								)
								const row = latest[0]
								if (row === undefined) return undefined
								const updated = yield* db.run(
									PG.update(PrReviews)
										.set({
											mergeCommitSha: merge.mergeCommitSha,
											postMergeStatus: "waiting",
											postMergeAfter: dueAt,
											updatedAt: nowMs,
										})
										.where(($) => [
											$.orgId.eq(orgId),
											$.id.eq(row.id),
											$.commentAttempt.eq(row.commentAttempt),
											$.postMergeStatus.isNull(),
										])
										.returning("id"),
								)
								return updated.length === 0 ? undefined : row
							}),
						),
					)
					if (scheduled === undefined) return
					const pollersWake = yield* Effect.serviceOption(PollersClusterWake)
					if (Option.isSome(pollersWake)) {
						yield* pollersWake.value
							.trigger({
								_tag: "PostMergeReview",
								orgId,
								reviewId: scheduled.id,
								commentAttempt: scheduled.commentAttempt,
								dueAt,
							})
							.pipe(Effect.timeout("5 seconds"))
					}
					yield* Effect.annotateCurrentSpan("maple.pr_review.post_merge_scheduled", scheduled.id)
				}).pipe(
					Effect.catchCauseFilter(nonInterruptCause, (cause) =>
						Effect.logWarning("[PrReview] could not schedule the post-merge look").pipe(
							Effect.annotateLogs({ orgId, cause: summarizeCause(cause) }),
						),
					),
				)

			/**
			 * The telemetry facts stored at start, with each dismissal the reviewer could prove: the
			 * file it names, read at the head, still emits the name on that line. Anything that cannot
			 * be read is not proof.
			 */
			const telemetryAtSubmit = Effect.fn("PrReviewService.telemetryAtSubmit")(function* (
				orgId: OrgId,
				reviewId: PrReviewId,
				headSha: GitCommitSha,
				dismissals: ReadonlyArray<{
					readonly name: string
					readonly path: string
					readonly line: number
				}>,
				repository: Option.Option<VcsRepo>,
				installation: Option.Option<VcsInstallation>,
			) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(PrReviews)
							// As stored, so a document from an older shape reads as none below.
							.select(($) => ({
								telemetryJson: PG.undecoded($.telemetryJson),
							}))
							.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)])
							.limit(1),
					),
				)
				const stored = rows[0]?.telemetryJson
				if (stored === null || stored === undefined) return undefined
				const telemetry = yield* Schema.decodeUnknownEffect(PrReviewTelemetry)(stored).pipe(
					Effect.option,
				)
				if (Option.isNone(telemetry)) return undefined
				// Each claim names the open break it answers, and is checked against that break's kind.
				const kindOf = new Map(
					Arr.map(openContractBreaks(telemetry.value), (item) => [item.name, item.kind] as const),
				)
				const candidates = Arr.flatMap(dismissals, (item) => {
					const kind = kindOf.get(item.name)
					return kind !== undefined && isRuntimeSource(item.path) ? [{ ...item, kind }] : []
				})
				if (candidates.length === 0 || Option.isNone(repository) || Option.isNone(installation))
					return telemetry.value
				const target = yield* upstreamFor(orgId, repository.value).pipe(
					Effect.option,
					Effect.map(Option.flatten),
				)
				if (Option.isNone(target)) return telemetry.value
				const { provider, ref } = target.value
				const verified = yield* Effect.forEach(
					candidates,
					(item) =>
						provider.fetchSourceFile(installation.value, ref, item.path, headSha).pipe(
							Effect.map((file) =>
								Option.isSome(file) &&
								lineStillEmits(file.value.content, item.line, item.name, item.kind)
									? [{ name: item.name, path: item.path, line: item.line }]
									: [],
							),
							Effect.catchCauseFilter(nonInterruptCause, () => Effect.succeed([])),
						),
					{ concurrency: 4 },
				)
				yield* Effect.annotateCurrentSpan({
					"maple.pr_review.telemetry.dismissals_claimed": dismissals.length,
					"maple.pr_review.telemetry.dismissals_verified": verified.flat().length,
				})
				return withDismissals(telemetry.value, verified.flat())
			})

			/** The pull request's tracked "Before merge" steps, every status. */
			const loadMergeSteps = (orgId: OrgId, repositoryId: VcsRepositoryId, number: number) =>
				database
					.execute((db) =>
						db.run(
							PG.from(PrReviewMergeSteps)
								.select("key", "kind", "title", "status", "doneBy")
								.where(($) => [
									$.orgId.eq(orgId),
									$.repositoryId.eq(repositoryId),
									$.number.eq(number),
								]),
						),
					)
					.pipe(Effect.mapError(toPersistence))

			/**
			 * This review's steps, upserted by key: the wording follows the latest review, a step that
			 * is back after going obsolete opens again, and a done step stays done. Open steps this
			 * head no longer produces become obsolete.
			 */
			const storeMergeSteps = (
				orgId: OrgId,
				repositoryId: VcsRepositoryId,
				number: number,
				reviewId: PrReviewId,
				reconciled: ReturnType<typeof reconcileMergeSteps>,
				nowMs: number,
			) =>
				Effect.gen(function* () {
					if (Arr.isReadonlyArrayNonEmpty(reconciled.upserts)) {
						yield* database.execute((db) =>
							db.run(
								PG.insertInto(PrReviewMergeSteps)
									.values(
										Arr.map(reconciled.upserts, ({ key, step }) => ({
											id: randomUUID(),
											orgId,
											repositoryId,
											number,
											key,
											kind: step.kind,
											title: step.title,
											source: step.source,
											path: step.path ?? null,
											status: "open" as const,
											firstReviewId: reviewId,
											lastReviewId: reviewId,
											createdAt: nowMs,
											updatedAt: nowMs,
										})),
									)
									.onConflictDoUpdate({
										target: ["repositoryId", "number", "key"],
										set: ($, excluded) => ({
											kind: excluded.kind,
											title: excluded.title,
											source: excluded.source,
											path: excluded.path,
											status: PG.caseWhen(
												[
													[
														$.status.eq("obsolete"),
														PG.typedValue(
															PrReviewMergeSteps.columns.status,
															"open",
														),
													],
												],
												$.status,
											),
											lastReviewId: excluded.lastReviewId,
											updatedAt: excluded.updatedAt,
										}),
									}),
							),
						)
					}
					if (Arr.isReadonlyArrayNonEmpty(reconciled.obsolete)) {
						yield* database.execute((db) =>
							db.run(
								PG.update(PrReviewMergeSteps)
									.set({ status: "obsolete", lastReviewId: reviewId, updatedAt: nowMs })
									.where(($) => [
										$.orgId.eq(orgId),
										$.repositoryId.eq(repositoryId),
										$.number.eq(number),
										$.status.eq("open"),
										$.key.in_(...reconciled.obsolete),
									]),
							),
						)
					}
				}).pipe(Effect.mapError(toPersistence))

			const submitReview: PrReviewServiceApi["submitReview"] = Effect.fn(
				"PrReviewService.submitReview",
			)(function* (orgId, reviewId, request) {
				const nowMs = yield* Clock.currentTimeMillis
				const existing = yield* getReview(orgId, reviewId)
				if (Option.isNone(existing)) {
					return yield* new PrReviewNotFoundError({ message: "No such review", reviewId })
				}
				const review = existing.value
				// Resolved before the row completes: a transient read failure here must leave the
				// review active, so a retried submission can still publish.
				const repository = yield* repositories
					.getRepositoryById(orgId, review.repositoryId)
					.pipe(Effect.mapError(toPersistence))
				const installation = Option.isNone(repository)
					? Option.none()
					: yield* repositories
							.getInstallationById(orgId, repository.value.installationId)
							.pipe(Effect.mapError(toPersistence))
				const config = yield* repositories
					.getEffectivePrReviewConfig(orgId, review.repositoryId)
					.pipe(Effect.mapError(toPersistence))

				// The telemetry facts read at start, with the dismissals the reviewer could prove, and the
				// checklist's reads; independent, so neither waits on the other.
				const [telemetry, read] = yield* Effect.all(
					[
						telemetryAtSubmit(
							orgId,
							reviewId,
							review.headSha,
							request.telemetryDismissals ?? [],
							repository,
							installation,
						),
						Option.isNone(repository)
							? Effect.undefined
							: findings.diffFactsFor(orgId, repository.value, review.number),
					],
					{ concurrency: "unbounded" },
				)
				const checklist = buildChecklist({
					detected: read?.detected ?? NO_DETECTED_STEPS,
					verdicts: read?.verdicts ?? new Map(),
					reviewer: request.report.beforeMerge ?? [],
					isIgnored: (path) => pathIgnored(path, config.ignorePaths),
				})
				// Ticks from earlier comments on this pull request carry onto this review's steps.
				const trackedSteps = yield* loadMergeSteps(orgId, review.repositoryId, review.number)
				// An unread diff says nothing about what the head produces, so nothing goes obsolete.
				const reconciledAll = reconcileMergeSteps(checklist.steps, trackedSteps)
				const reconciled = read === undefined ? { ...reconciledAll, obsolete: [] } : reconciledAll
				const beforeMerge = reconciled.steps
				const checklistTrace = {
					...checklistAttributes(read === undefined ? "unread" : "read", checklist),
					"maple.pr_review.checklist.done": Arr.filter(beforeMerge, (step) => step.done === true)
						.length,
					"maple.pr_review.checklist.obsolete": reconciled.obsolete.length,
				}
				yield* Effect.annotateCurrentSpan(checklistTrace)
				// One line per review that found anything, so a missed or spurious step can be traced.
				if (checklist.trace.names.length > 0 || beforeMerge.length > 0) {
					yield* Effect.logInfo("[PrReview] before-merge checklist").pipe(
						Effect.annotateLogs({ orgId, reviewId, ...checklistTrace }),
					)
				}

				const result = yield* findings.reconcile({
					review,
					request,
					repository,
					config,
					telemetry,
					read,
					beforeMerge,
				})
				const { report, score, heldBackHere } = result
				// From an active state only. A review superseded while its completion call was in
				// flight stays `skipped`, and its stale findings never reach the pull request.
				const storedRows = yield* dbExecute((db) =>
					db.run(
						PG.update(PrReviews)
							.set({
								status: "completed",
								reportJson: report,
								heldBack: heldBackHere,
								score,
								model: request.model ?? null,
								inputTokens: request.inputTokens ?? null,
								outputTokens: request.outputTokens ?? null,
								finishedAt: nowMs,
								updatedAt: nowMs,
								...(Option.isNone(repository)
									? { publishError: "repository is no longer connected" }
									: Option.isNone(installation)
										? { publishError: "installation is no longer connected" }
										: undefined),
							})
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(reviewId),
								$.status.in_(...ACTIVE_STATUSES),
							])
							.returning("commentAttempt"),
					),
				)
				// The attempt this submission completed; later writes are guarded on it.
				const attempt = storedRows[0]?.commentAttempt
				if (attempt === undefined) {
					yield* Effect.annotateCurrentSpan({
						"maple.pr_review.published": false,
						"maple.pr_review.stale_submission": review.status,
					})
					yield* Effect.logInfo(
						"[PrReview] submission for a review that is no longer active was dropped",
					).pipe(Effect.annotateLogs({ orgId, reviewId, status: review.status }))
					return
				}
				// The pull request merged while this review ran: the merge found nothing to schedule.
				const merged = yield* dbExecute((db) =>
					db.run(
						PG.from(PrReviews)
							.select("mergedAt", "mergeCommitSha")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)])
							.limit(1),
					),
				)
				const mergedAtMs = merged[0]?.mergedAt ?? null
				if (mergedAtMs !== null) {
					yield* schedulePostMerge(
						orgId,
						review.repositoryId,
						{
							number: review.number,
							mergeCommitSha: merged[0]?.mergeCommitSha ?? null,
							mergedAtMs,
						},
						nowMs,
					)
				}

				const keys = yield* findings.persist(review, result, request.partial === true, nowMs)
				// Like findings, a partial's steps were never posted, so they are not tracked.
				if (request.partial !== true) {
					yield* storeMergeSteps(
						orgId,
						review.repositoryId,
						review.number,
						reviewId,
						reconciled,
						nowMs,
					)
					// The pull request merged while this review ran: the merge reminded only the steps
					// stored then. The claim on `reminded_at` keeps a step from being reminded twice.
					if (mergedAtMs !== null && Option.isSome(repository)) {
						yield* remindOpenMergeSteps(orgId, repository.value, review.number, nowMs)
					}
				}

				if (Option.isNone(repository) || Option.isNone(installation)) return

				yield* provider.publish({
					review,
					attempt,
					nowMs,
					repo: repository.value,
					installation: installation.value,
					config,
					request,
					result,
					keys,
				})
			})
			const addCost: PrReviewServiceApi["addCost"] = Effect.fn("PrReviewService.addCost")(
				function* (orgId, reviewId, costMicrousd) {
					yield* Effect.annotateCurrentSpan({ orgId, "maple.pr_review.id": reviewId })
					yield* dbExecute((db) =>
						db.run(
							PG.update(PrReviews)
								.set(($) => ({
									costMicrousd: PG.sql(
										PG.int4,
									)`(coalesce(${$.costMicrousd}, 0) + ${costMicrousd})::int`,
								}))
								.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)]),
						),
					)
				},
			)

			const failReview: PrReviewServiceApi["failReview"] = Effect.fn("PrReviewService.failReview")(
				function* (orgId, reviewId, error) {
					const nowMs = yield* Clock.currentTimeMillis
					yield* Effect.annotateCurrentSpan({ orgId, "maple.pr_review.id": reviewId })
					// A superseded review's turn ending late must not overwrite `skipped`.
					const failed = yield* updateWhere(orgId, reviewId, ACTIVE_STATUSES, {
						status: "failed",
						error,
						finishedAt: nowMs,
						updatedAt: nowMs,
					})
					if (!failed) return
					// The comment still says the review is running; say it stopped.
					const review = yield* getReview(orgId, reviewId)
					if (Option.isNone(review)) return
					const repository = yield* repositories
						.getRepositoryById(orgId, review.value.repositoryId)
						.pipe(Effect.mapError(toPersistence))
					if (Option.isNone(repository)) return
					const reason = prReviewFailureReason(error)
					yield* Effect.annotateCurrentSpan("maple.pr_review.failure_reason", reason ?? "unknown")
					yield* postReviewStatus(orgId, reviewId, repository.value, review.value.number, {
						kind: "failed",
						headSha: review.value.headSha,
						...Option.match(Option.fromUndefinedOr(reason), {
							onNone: () => undefined,
							onSome: (reason) => ({ reason }),
						}),
					})
				},
			)

			const returnUnusedStart: PrReviewServiceApi["returnUnusedStart"] = Effect.fn(
				"PrReviewService.returnUnusedStart",
			)(function* (orgId, reviewId, turnStartedAt) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.pr_review.id": reviewId })
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const [row] = yield* db.run(
								PG.from(PrReviews)
									.select("repositoryId", "startedAt")
									.where(($) => [
										$.orgId.eq(orgId),
										$.id.eq(reviewId),
										$.status.eq("skipped"),
										$.startedAt.isNotNull(),
									])
									.forUpdate(),
							)
							if (row === undefined || row.startedAt === null) return
							if (turnStartedAt !== undefined && row.startedAt > turnStartedAt) return
							// Cleared in the same step, so a second call returns nothing.
							yield* db.run(
								PG.update(PrReviews)
									.set({ startedAt: null })
									.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)]),
							)
							yield* uncountReviewStarted(db, row.repositoryId, utcDayStart(row.startedAt))
						}),
					),
				)
			})

			const reviewTarget: PrReviewServiceApi["reviewTarget"] = Effect.fn(
				"PrReviewService.reviewTarget",
			)(function* (orgId, reviewId) {
				const review = yield* getReview(orgId, reviewId)
				if (Option.isNone(review)) return Option.none()
				const repository = yield* repositories
					.getRepositoryById(orgId, review.value.repositoryId)
					.pipe(Effect.mapError(toPersistence))
				return Option.map(repository, (repo) => ({
					repository: repo.fullName,
					number: review.value.number,
					headSha: review.value.headSha,
				}))
			})

			const reviewModel: PrReviewServiceApi["reviewModel"] = (orgId) =>
				repositories.getPrReviewSettings(orgId).pipe(
					Effect.map((settings) => Option.fromUndefinedOr(settings.model)),
					Effect.tap((model) =>
						Effect.annotateCurrentSpan(
							"maple.pr_review.model",
							Option.getOrElse(model, () => "default"),
						),
					),
					Effect.catch((error) =>
						Effect.logWarning("Could not read the review model; using the default").pipe(
							Effect.annotateLogs({ orgId, error: error.message }),
							Effect.as(Option.none()),
						),
					),
					Effect.withSpan("PrReviewService.reviewModel"),
				)

			const onMergeStepsTicked: PrReviewServiceApi["onMergeStepsTicked"] = (orgId, job) =>
				Effect.gen(function* () {
					yield* Effect.annotateCurrentSpan({
						orgId,
						"vcs.pull_request.number": job.number,
						"maple.pr_review.checklist.ticked": Arr.filter(job.ticks, (tick) => tick.done).length,
						"maple.pr_review.checklist.unticked": Arr.filter(job.ticks, (tick) => !tick.done)
							.length,
					})
					const repository = yield* repositories
						.resolveRepository(orgId, job.provider, job.externalRepoId)
						.pipe(Effect.mapError(toPersistence))
					if (Option.isNone(repository)) return
					const nowMs = yield* Clock.currentTimeMillis
					const [done, undone] = Arr.partition(job.ticks, (tick) =>
						tick.done ? Result.succeed(tick.key) : Result.fail(tick.key),
					)
					const writes: ReadonlyArray<{
						readonly keys: ReadonlyArray<string>
						readonly set: PG.UpdateSetOf<typeof PrReviewMergeSteps>
					}> = [
						{
							keys: done,
							set: { status: "done", doneBy: job.editorLogin, doneAt: nowMs, updatedAt: nowMs },
						},
						{
							keys: undone,
							set: { status: "open", doneBy: null, doneAt: null, updatedAt: nowMs },
						},
					]
					const updated = yield* Effect.forEach(
						Arr.filter(writes, ({ keys }) => Arr.isReadonlyArrayNonEmpty(keys)),
						({ keys, set }) =>
							database
								.execute((db) =>
									db.run(
										PG.update(PrReviewMergeSteps)
											.set(set)
											.where(($) => [
												$.orgId.eq(orgId),
												$.repositoryId.eq(repository.value.id),
												$.number.eq(job.number),
												$.status.neq("obsolete"),
												$.key.in_(...keys),
											])
											.returning("key"),
									),
								)
								.pipe(Effect.mapError(toPersistence)),
					)
					yield* Effect.annotateCurrentSpan({
						"maple.pr_review.checklist.updated": Arr.flatten(updated).length,
					})
				}).pipe(
					Effect.catchCauseFilter(nonInterruptCause, (cause) =>
						Effect.logWarning("[PrReview] could not record ticked before-merge steps").pipe(
							Effect.annotateLogs({
								orgId,
								number: job.number,
								cause: summarizeCause(cause),
							}),
						),
					),
					Effect.withSpan("PrReviewService.onMergeStepsTicked"),
				)

			/**
			 * The pull request merged with steps still open: say so once, on the pull request, while
			 * someone can still act. Claimed before the post, so a redelivered `closed` posts nothing,
			 * and released when the post cannot be made, so a redelivery can try again.
			 */
			const remindOpenMergeSteps = (orgId: OrgId, repo: VcsRepo, number: number, nowMs: number) =>
				Effect.gen(function* () {
					const open = yield* database
						.execute((db) =>
							db.run(
								PG.update(PrReviewMergeSteps)
									.set({ remindedAt: nowMs })
									.where(($) => [
										$.orgId.eq(orgId),
										$.repositoryId.eq(repo.id),
										$.number.eq(number),
										$.status.eq("open"),
										$.remindedAt.isNull(),
									])
									.returning("key", "kind", "title"),
							),
						)
						.pipe(Effect.mapError(toPersistence))
					yield* Effect.annotateCurrentSpan({
						"maple.pr_review.checklist.open_at_merge": open.length,
					})
					if (!Arr.isReadonlyArrayNonEmpty(open)) return
					const release = database
						.execute((db) =>
							db.run(
								PG.update(PrReviewMergeSteps)
									.set({ remindedAt: null })
									.where(($) => [
										$.orgId.eq(orgId),
										$.repositoryId.eq(repo.id),
										$.number.eq(number),
										$.key.in_(...Arr.map(open, (step) => step.key)),
									]),
							),
						)
						.pipe(Effect.mapError(toPersistence))
					// Whether the reminder went out; the claim is released on any other end.
					yield* upstreamFor(orgId, repo).pipe(
						Effect.flatMap(
							Option.match({
								onNone: () => Effect.succeed(false),
								onSome: ({ provider, installation, ref }) =>
									provider
										.postPullRequestReply(installation, ref, {
											number,
											body: renderMergeReminder(open, repo.htmlUrl),
										})
										.pipe(Effect.as(true)),
							}),
						),
						Effect.onExit((exit) => (Exit.isSuccess(exit) && exit.value ? Effect.void : release)),
					)
				}).pipe(
					Effect.catchCauseFilter(nonInterruptCause, (cause) =>
						Effect.logWarning("[PrReview] could not post the open before-merge steps").pipe(
							Effect.annotateLogs({ orgId, number, cause: summarizeCause(cause) }),
						),
					),
				)

			const { onPullRequestEvent, onCiApproved, reviewNow, settleExhaustedDeferredReview } =
				yield* makeReviewAdmission({
					dbExecute,
					repositories,
					upstream,
					updates,
					provider,
					kickoff,
					history,
					schedulePostMerge,
					remindOpenMergeSteps,
				})
			return {
				reviewTarget,
				reviewModel,
				onPullRequestEvent,
				reviewNow,
				onCiApproved,
				settleExhaustedDeferredReview,
				onMergeStepsTicked,
				getReview,
				submitReview,
				addCost,
				failReview,
				returnUnusedStart,
			} satisfies PrReviewServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(VcsRepository.layer, VcsProviderRegistry.layer, PrReviewTelemetryService.layer),
		),
	)
}
