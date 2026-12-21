import { randomUUID } from "node:crypto"
import {
	type PrReview,
	type PrReviewId,
	type PrReviewPersistenceError,
	type PrReviewRepositoryConfig,
	type PrReviewTelemetry,
	type OrgId,
	PrReviewFinding,
	PrReviewReport,
	type PrReviewFeedbackScope,
	type PrReviewSeverity,
	confidencePrReview,
	prReviewDiffSignals,
	isPrReviewDefectHistory,
	scorePrReview,
	type SubmitPrReviewRequest,
	type VcsRepo,
	type VcsRepositoryId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewFindingEmbeddings, PrReviewFindings, PrReviews } from "@maple/db/tables"
import { Array as Arr, Cause, Effect, Option, Result, Number as Num } from "effect"
import type { Database } from "@maple/backend-platform/DatabaseLive"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import type { makeRepoUpstream } from "./repo-upstream"
import {
	applyFeedback,
	FEEDBACK_EXAMPLE_LIMIT,
	FEEDBACK_EXAMPLE_PAGE,
	type FeedbackExample,
	feedbackLabel,
	type FeedbackVotes,
	findingText,
	NO_FEEDBACK_VOTES,
	tallyFeedback,
} from "./feedback"
import { privacyFindings, privacyValueLines, withoutReviewerOverlap } from "./telemetry/privacy"
import {
	type reconcileMergeSteps,
	detectMergeSteps,
	type NameVerdict,
	searchVerdict,
} from "./merge-checklist"
import { fixedContractBreaks, telemetryFindings, weighByTraffic } from "./telemetry/render"
import {
	capUnsourcedPrivacyCriticals,
	findingSettlers,
	untrustedSettlements,
	wordSettledIssues,
	nextHandles,
	pathIgnored,
	resolvedByHandle,
	uncheckedFixes,
	type TrackedFinding,
	withoutRepeats,
} from "./findings"
import type { ReviewDbExecute } from "./review-persistence"
import type { makeFindingHistory } from "./finding-history"
import type { makeReviewKickoff } from "./review-kickoff"
import type { FindingEmbedderApi } from "./FindingEmbedder"

/** Names searched for on the default branch per review; the rest are listed unverified. */
const MAX_CHECKLIST_SEARCHES = 10

/** People whose push access one approval decision asks the provider about; settlers past it are not trusted. */
const MAX_SETTLER_LOOKUPS = 5

/** Where the next page of feedback examples starts: the last row read, by creation then id. */
interface FeedbackExampleCursor {
	readonly createdAt: number
	readonly findingId: string
}

/**
 * A vector as one `float4[]` literal. Bound as a number array, the driver types each element on
 * its own, so a component that is exactly `0` reads as int4 beside float8 and the insert fails.
 */
const float4ArrayParam = (vector: ReadonlyArray<number>) =>
	PG.sql(PG.array(PG.float4))`${`{${Arr.join(Arr.map(vector, String), ",")}}`}::float4[]`

export const makeFindingReconciliation = (
	database: Database["Service"],
	dbExecute: ReviewDbExecute,
	{ upstreamFor, pushAccess }: Effect.Success<typeof makeRepoUpstream>,
	{ loadTracked, loadReviewHistory, loadHeldBack, setFindingStatus }: ReturnType<typeof makeFindingHistory>,
	generatedPathsAt: ReturnType<typeof makeReviewKickoff>["generatedPathsAt"],
	embedder: FindingEmbedderApi | undefined,
) => {
	/**
	 * One page of the findings the team voted on, embedded with `model`, newest first, after
	 * `cursor`. `repositoryId` narrows the pool to one repository; absent, the whole org counts.
	 */
	const feedbackExamplePage = (
		orgId: OrgId,
		model: string,
		repositoryId: VcsRepositoryId | undefined,
		cursor: FeedbackExampleCursor | undefined,
		limit: number,
	) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviewFindingEmbeddings)
					.innerJoin(PrReviewFindings, "finding", (embedding, finding) =>
						finding.id.eq(embedding.findingId),
					)
					.select(($) => ({
						findingId: $.findingId,
						createdAt: $.createdAt,
						status: $.finding.status,
						reactionsUp: $.finding.reactionsUp,
						reactionsDown: $.finding.reactionsDown,
						embedding: $.embedding,
					}))
					.where(($) => [
						$.orgId.eq(orgId),
						$.model.eq(model),
						$.finding.orgId.eq(orgId),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(repositoryId), (repositoryId) =>
								$.repositoryId.eq(repositoryId),
							),
						),
						PG.or(
							$.finding.status.in_("dismissed", "resolved"),
							$.finding.reactionsUp.gt(0),
							$.finding.reactionsDown.gt(0),
						),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(cursor), (cursor) =>
								PG.or(
									$.createdAt.lt(cursor.createdAt),
									PG.and(
										$.createdAt.eq(cursor.createdAt),
										$.findingId.lt(cursor.findingId),
									),
								),
							),
						),
					])
					.orderBy(($) => [
						[$.createdAt, "desc"],
						[$.findingId, "desc"],
					])
					.limit(limit),
			),
		)

	/**
	 * Each finding's votes over the newest {@link FEEDBACK_EXAMPLE_LIMIT} labelled examples, read a
	 * page at a time: a page is tallied and dropped, so the vectors are never all in memory.
	 */
	const tallyFeedbackExamples = (
		orgId: OrgId,
		model: string,
		repositoryId: VcsRepositoryId | undefined,
		embeddings: ReadonlyArray<ReadonlyArray<number>>,
	) => {
		const next = (
			votes: ReadonlyArray<FeedbackVotes>,
			read: number,
			cursor: FeedbackExampleCursor | undefined,
		): Effect.Effect<
			{ readonly votes: ReadonlyArray<FeedbackVotes>; readonly examples: number },
			PrReviewPersistenceError
		> =>
			feedbackExamplePage(
				orgId,
				model,
				repositoryId,
				cursor,
				Num.min(FEEDBACK_EXAMPLE_PAGE, Num.subtract(FEEDBACK_EXAMPLE_LIMIT, read)),
			).pipe(
				Effect.flatMap((rows) => {
					const examples = Arr.flatMap(rows, (row): ReadonlyArray<FeedbackExample> => {
						const label = feedbackLabel(row)
						return label === undefined ? [] : [{ label, embedding: row.embedding }]
					})
					const tallied = Arr.map(votes, (tally, i) =>
						tallyFeedback(tally, embeddings[i] ?? [], examples),
					)
					const last = rows.at(-1)
					const total = Num.sum(read, rows.length)
					return last === undefined ||
						rows.length < FEEDBACK_EXAMPLE_PAGE ||
						total >= FEEDBACK_EXAMPLE_LIMIT
						? Effect.succeed({ votes: tallied, examples: total })
						: next(tallied, total, {
								createdAt: last.createdAt,
								findingId: last.findingId,
							})
				}),
			)
		return next(
			Arr.map(embeddings, () => NO_FEEDBACK_VOTES),
			0,
			undefined,
		)
	}

	/**
	 * Drop the findings the team's votes reject, before they are stored or posted. Answers the
	 * findings to keep and, when the model answered, their vectors to store for later reviews.
	 * An embedding or read failure keeps every finding: the filter may only ever remove.
	 */
	const filterByFeedback = Effect.fn("PrReviewService.filterByFeedback")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		scope: PrReviewFeedbackScope,
		findings: ReadonlyArray<PrReviewFinding>,
	) {
		const none: ReadonlyArray<PrReviewFinding> = []
		const keepAll = (state: string) =>
			Effect.as(Effect.annotateCurrentSpan({ "maple.pr_review.feedback_filter": state }), {
				kept: findings,
				vectors: undefined,
				suppressed: none,
			})
		if (findings.length === 0) return yield* keepAll("empty")
		if (embedder === undefined) return yield* keepAll("no_embedder")
		// Embedded even with the filter off, so turning it on later has history to read.
		const embedded = yield* embedder.embed(Arr.map(findings, findingText)).pipe(Effect.result)
		if (Result.isFailure(embedded) || embedded.success.length !== findings.length) {
			yield* Effect.logWarning("[PrReview] could not embed findings; posting all of them").pipe(
				Effect.annotateLogs({
					orgId,
					error: Result.isFailure(embedded)
						? embedded.failure.message
						: `expected ${findings.length} vectors, got ${embedded.success.length}`,
				}),
			)
			return yield* keepAll("embed_failed")
		}
		const vectors = embedded.success
		const unfiltered = (state: string) =>
			Effect.as(Effect.annotateCurrentSpan({ "maple.pr_review.feedback_filter": state }), {
				kept: findings,
				vectors,
				suppressed: none,
			})
		if (scope === "off") return yield* unfiltered("off")
		const tallied = yield* tallyFeedbackExamples(
			orgId,
			embedder.model,
			scope === "repository" ? repositoryId : undefined,
			vectors,
		).pipe(Effect.result)
		if (Result.isFailure(tallied)) {
			yield* Effect.logWarning(
				"[PrReview] could not read feedback examples; posting all findings",
			).pipe(Effect.annotateLogs({ orgId, error: tallied.failure.message }))
			return yield* unfiltered("read_failed")
		}
		const { kept, keptVectors, suppressed } = applyFeedback(findings, vectors, tallied.success.votes)
		yield* Effect.annotateCurrentSpan({
			"maple.pr_review.feedback_filter": "applied",
			"maple.pr_review.feedback_scope": scope,
			"maple.pr_review.feedback_examples": tallied.success.examples,
		})
		return { kept, vectors: keptVectors, suppressed }
	})

	/**
	 * The diff's reads at submit: the "before merge" candidates with a verdict for each name
	 * from a search of the default branch (5 hits, so a whole-word match can be found among
	 * token matches; a failed search leaves the name unverified), and the privacy scan.
	 * `undefined` when the files cannot be read; the review posts without either.
	 */
	const diffFactsFor = (orgId: OrgId, repo: VcsRepo, number: number) =>
		Effect.gen(function* () {
			const target = yield* upstreamFor(orgId, repo)
			if (Option.isNone(target)) return undefined
			const { provider, installation, ref } = target.value
			const { files, truncated } = yield* provider.fetchPullRequestFiles(installation, ref, number)
			const detected = detectMergeSteps(files)
			const verdicts = yield* Effect.forEach(
				detected.names.slice(0, MAX_CHECKLIST_SEARCHES),
				({ name }) =>
					provider.searchCode(installation, ref, `"${name}"`, { limit: 5 }).pipe(
						Effect.map((hits) => [[name, searchVerdict(name, hits)] as const]),
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed([]),
						),
					),
				{ concurrency: 2 },
			)
			return {
				files,
				truncated,
				paths: Arr.map(files, (file) => file.path),
				patchless: Arr.map(
					Arr.filter(files, (file) => file.patch === null),
					(file) => file.path,
				),
				detected,
				verdicts: new Map<string, NameVerdict>(verdicts.flat()),
				privacy: privacyFindings(files),
				privacyValues: privacyValueLines(files),
			}
		}).pipe(
			Effect.timeout("15 seconds"),
			Effect.withSpan("PrReviewService.diffFactsFor"),
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.logWarning("[PrReview] could not read the diff for the before-merge steps").pipe(
							Effect.annotateLogs({ orgId, number, cause: summarizeCause(cause) }),
							Effect.as(undefined),
						),
			),
		)

	/** Who opened the pull request a review is of; null on a row from before it was kept. */
	const authorLoginOf = (orgId: OrgId, reviewId: PrReviewId) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviews)
					.select("authorLogin")
					.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)])
					.limit(1),
			),
		).pipe(Effect.map((rows) => rows[0]?.authorLogin ?? null))

	/**
	 * How many warnings and criticals were settled by word alone by someone an approval cannot
	 * lean on ({@link untrustedSettlements}). Push access is asked of the provider for each
	 * person; a thread or permission that cannot be read counts against the approval.
	 */
	const untrustedSettlementsOf = (
		orgId: OrgId,
		repo: VcsRepo,
		number: number,
		settled: ReadonlyArray<TrackedFinding>,
		authorLogin: string | null,
	) =>
		Effect.gen(function* () {
			const target = yield* upstreamFor(orgId, repo)
			if (Option.isNone(target)) return settled.length
			const { provider, installation, ref } = target.value
			const threads = yield* provider.fetchReviewThreads(installation, ref, number)
			const settlers = findingSettlers(settled, threads)
			const logins = Arr.dedupe(
				Arr.flatMap(settlers, ({ settler }) => (settler === undefined ? [] : [settler])),
			).slice(0, MAX_SETTLER_LOOKUPS)
			const pushers = yield* Effect.forEach(
				logins,
				(login) =>
					pushAccess(target.value, login).pipe(
						Effect.map((access) => (access.canPush ? [login] : [])),
					),
				{ concurrency: 2 },
			)
			return untrustedSettlements(settlers, authorLogin, new Set(pushers.flat()))
		}).pipe(
			Effect.catchCauseFilter(nonInterruptCause, (cause) =>
				Effect.logWarning("[PrReview] could not read who settled the findings").pipe(
					Effect.annotateLogs({ orgId, number, cause: summarizeCause(cause) }),
					Effect.as(settled.length),
				),
			),
			Effect.withSpan("PrReviewService.untrustedSettlementsOf", { attributes: { orgId } }),
		)

	// Prepare the report without touching tracking state. Submission may still lose to a newer head.
	const reconcile = Effect.fnUntraced(function* (input: {
		readonly review: PrReview
		readonly request: SubmitPrReviewRequest
		readonly repository: Option.Option<VcsRepo>
		readonly config: PrReviewRepositoryConfig
		readonly telemetry: PrReviewTelemetry | undefined
		readonly read: Effect.Success<ReturnType<typeof diffFactsFor>>
		readonly beforeMerge: ReturnType<typeof reconcileMergeSteps>["steps"]
	}) {
		const { review, request, repository, config, telemetry, read, beforeMerge } = input
		const { id: reviewId, orgId } = review
		// Earlier findings: the ones this head fixes, and the ones still open.
		const tracked = yield* loadTracked(orgId, review.repositoryId, review.number)
		const open = Arr.filter(tracked, (finding) => finding.status === "open")
		const resolved = Arr.dedupeWith(
			[...resolvedByHandle(request.resolved ?? [], open), ...fixedContractBreaks(open, telemetry)],
			(a, b) => a === b,
		)
		// Ones the reviewer agrees do not hold, usually on a person's reply; a fix wins over both.
		const dismissedReasons = new Map(
			Arr.map(request.dismissed ?? [], (item) => [item.handle, item.reason] as const),
		)
		const dismissedByReviewer = Arr.filter(
			resolvedByHandle([...dismissedReasons.keys()], open),
			(finding) => !resolved.includes(finding),
		)
		const stillOpen = Arr.filter(
			open,
			(finding) => !resolved.includes(finding) && !dismissedByReviewer.includes(finding),
		)
		if (dismissedByReviewer.length > 0) {
			yield* Effect.logInfo("[PrReview] reviewer dismissed earlier findings").pipe(
				Effect.annotateLogs({
					orgId,
					reviewId,
					dismissed: Arr.join(
						Arr.map(
							dismissedByReviewer,
							(finding) =>
								`${finding.handle} ${finding.path}:${finding.line}: ${dismissedReasons.get(finding.handle) ?? ""}`,
						),
						" | ",
					),
				}),
			)
		}
		// A value the scan recognized on the finding's lines is the evidence itself.
		const sourced = capUnsourcedPrivacyCriticals(request.report.findings, (own) =>
			Arr.some(
				read?.privacyValues ?? [],
				(value) =>
					value.path === own.path &&
					value.line >= own.line &&
					value.line <= (own.endLine ?? own.line),
			),
		)
		if (sourced.downgraded.length > 0) {
			yield* Effect.logInfo(
				"[PrReview] credential findings without a cited source filed as warnings",
			).pipe(
				Effect.annotateLogs({
					orgId,
					reviewId,
					downgraded: Arr.join(
						Arr.map(
							sourced.downgraded,
							(finding) => `${finding.path}:${finding.line} ${finding.title}`,
						),
						" | ",
					),
				}),
			)
		}
		// The model's findings weighed by production traffic, and the facts the service files
		// itself. The repository's settings are enforced here, not only stated in the kickoff.
		const scanned = withoutReviewerOverlap(read?.privacy ?? [], sourced.findings)
		// A repository Maple cannot read back is treated as public.
		const visibility = { isPrivate: Option.isSome(repository) && repository.value.isPrivate }
		const proposed = [
			...weighByTraffic(sourced.findings, telemetry, visibility),
			...telemetryFindings(telemetry, visibility),
			...scanned,
		]
		const allowed = Arr.filter(
			proposed,
			(finding) =>
				!pathIgnored(finding.path, config.ignorePaths) &&
				(config.categories === undefined ||
					config.categories.length === 0 ||
					config.categories.includes(finding.category)),
		)
		const { fresh, reopened, repeated, reraisedDismissed, restatedResolved } = withoutRepeats(
			allowed,
			Arr.map(
				Arr.filter(tracked, (finding) => !resolved.includes(finding)),
				(finding): TrackedFinding =>
					dismissedByReviewer.includes(finding) ? { ...finding, status: "dismissed" } : finding,
			),
		)
		// The team's votes on earlier findings, applied to what is left; never to security or
		// critical findings. A suppressed finding is neither stored nor posted.
		const feedback = yield* filterByFeedback(
			orgId,
			review.repositoryId,
			config.feedbackScope ?? "organization",
			fresh,
		)
		if (feedback.suppressed.length > 0) {
			yield* Effect.logInfo("[PrReview] findings suppressed by the team's feedback").pipe(
				Effect.annotateLogs({
					orgId,
					reviewId,
					suppressed: Arr.join(
						Arr.map(
							feedback.suppressed,
							(finding) => `${finding.path}:${finding.line} ${finding.title}`,
						),
						" | ",
					),
				}),
			)
		}
		// What auto-approval must also know, beyond the report: issues a person set aside or the
		// repository's rules kept off it, now or in an earlier review, and files no review read.
		// A diff Maple could not read itself refuses on its own.
		const isIssue = (finding: { readonly severity: PrReviewSeverity }) => finding.severity !== "info"
		const heldBack = Num.sum(
			Num.sum(
				Arr.filter(proposed, (finding) => isIssue(finding) && !allowed.includes(finding)).length,
				Arr.filter(feedback.suppressed, isIssue).length,
			),
			Arr.filter(restatedResolved, isIssue).length,
		)
		// Kept on the row, not the report, so a review of this head asked for again keeps it.
		const heldBackRows = yield* loadHeldBack(orgId, review.repositoryId, review.number)
		const heldBackBefore = Arr.reduce(heldBackRows, 0, (sum, row) => Num.sum(sum, row.heldBack))
		const heldBackHere = Num.sum(
			Arr.findFirst(heldBackRows, (row) => row.id === reviewId).pipe(
				Option.map((row) => row.heldBack),
				Option.getOrUndefined,
			) ?? 0,
			heldBack,
		)
		// The pass never read the generated paths, so approval counts them as ignored, which
		// refuses it. Unknown generated paths refuse it too, as an unread diff does.
		const generated =
			config.autoApprove === true && Option.isSome(repository)
				? yield* generatedPathsAt(
						orgId,
						repository.value,
						review.baseSha ?? repository.value.defaultBranch,
					)
				: []
		const approvalIgnores = [...(config.ignorePaths ?? []), ...(generated ?? [])]
		const unignored = (paths: ReadonlyArray<string>) =>
			Arr.filter(paths, (path) => !pathIgnored(path, approvalIgnores))
		// Asked only when the repository approves: each costs a read the review itself does not need.
		const authorLogin = config.autoApprove === true ? yield* authorLoginOf(orgId, reviewId) : null
		const settledByWord = config.autoApprove === true ? wordSettledIssues(tracked) : []
		const approvalSignals = {
			diffUnavailable: read === undefined || generated === undefined,
			patchlessFiles: read === undefined ? 0 : unignored(read.patchless).length,
			ignoredFiles:
				read === undefined ? 0 : Num.subtract(read.paths.length, unignored(read.paths).length),
			// From Maple's own read of the diff, never from what the model said it read.
			...Option.match(Option.fromUndefinedOr(read), {
				onNone: () => undefined,
				onSome: (read) => ({
					diff: prReviewDiffSignals({
						files: read.files,
						truncated: read.truncated,
						isIgnored: (path) => pathIgnored(path, approvalIgnores),
					}),
				}),
			}),
			...Option.match(Option.fromUndefinedOr(request.submitted), {
				onNone: () => undefined,
				onSome: (submitted) => ({ submitted }),
			}),
			untrustedSettlements:
				settledByWord.length === 0 || Option.isNone(repository)
					? settledByWord.length
					: yield* untrustedSettlementsOf(
							orgId,
							repository.value,
							review.number,
							settledByWord,
							authorLogin,
						),
			authorLogin,
			dismissedIssues: Num.sum(
				Arr.filter(tracked, (finding) => finding.status === "dismissed" && isIssue(finding)).length,
				Arr.filter(dismissedByReviewer, isIssue).length,
			),
			filteredIssues: Num.sum(heldBack, heldBackBefore),
		}
		const handles = nextHandles(
			Arr.map(tracked, (finding) => finding.handle),
			feedback.kept.length,
		)
		const newFindings = Arr.map(
			feedback.kept,
			(finding, i) => new PrReviewFinding({ ...finding, handle: handles[i] ?? "" }),
		)
		// Regressed findings keep their original handle rather than taking a fresh one.
		const reopenedFindings = Arr.map(reopened, ({ previous, finding }) => ({
			previous,
			finding: new PrReviewFinding({ ...finding, handle: previous.handle }),
		}))
		const findings = [...Arr.map(reopenedFindings, ({ finding }) => finding), ...newFindings]
		const hasIssues = Arr.some([...findings, ...stillOpen], (finding) => finding.severity !== "info")
		// The reviewer's steps are already merged into `beforeMerge`.
		const { beforeMerge: _reviewerSteps, ...submitted } = request.report
		const settled = new PrReviewReport({
			...submitted,
			...Option.match(Option.fromUndefinedOr(telemetry), {
				onNone: () => undefined,
				onSome: (telemetry) => ({ telemetry }),
			}),
			...(beforeMerge.length > 0 ? { beforeMerge } : undefined),
			findings,
			verdict: hasIssues
				? "issues"
				: request.report.verdict === "issues"
					? "clean"
					: request.report.verdict,
		})
		// Stored capped, so every reader of the row sees the confidence the comment shows.
		// Defects fixed since the last whole-diff pass: nothing has re-read the pull request
		// around them. A pass that read the whole diff checked every fix up to this head.
		const reopenedIds = new Set(Arr.map(reopenedFindings, ({ previous }) => previous.id))
		const unchecked =
			settled.wholeDiff === true
				? 0
				: yield* loadReviewHistory(orgId, review.repositoryId, review.number).pipe(
						Effect.map((history) =>
							Num.sum(
								uncheckedFixes(
									history,
									Arr.filter(tracked, (finding) => !reopenedIds.has(finding.id)),
								),
								Arr.filter(resolved, isPrReviewDefectHistory).length,
							),
						),
					)
		const confidence = confidencePrReview(settled, stillOpen, request.partial === true, unchecked)
		const { confidenceReason: _reason, ...rest } = settled
		const report =
			confidence === undefined
				? settled
				: new PrReviewReport({
						...rest,
						confidence: confidence.confidence,
						// An early end is shown as the review's warning; its capped reason would repeat it.
						...(confidence.reason === undefined || confidence.cappedBy === "partial"
							? undefined
							: { confidenceReason: confidence.reason }),
					})
		const carried = { open: stillOpen, resolved, uncheckedFixes: unchecked }
		const score = scorePrReview(report, stillOpen).score
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.pr_review.id": reviewId,
			"maple.pr_review.verdict": report.verdict,
			"maple.pr_review.score": score,
			"maple.pr_review.confidence": confidence?.confidence ?? 0,
			"maple.pr_review.confidence_capped": confidence?.capped === true,
			"maple.pr_review.findings": report.findings.length,
			"maple.pr_review.reopened": reopenedFindings.length,
			"maple.pr_review.repeated": repeated,
			"maple.pr_review.reraised_dismissed": reraisedDismissed,
			"maple.pr_review.dismissed_by_reviewer": dismissedByReviewer.length,
			"maple.pr_review.privacy.downgraded": sourced.downgraded.length,
			"maple.pr_review.suppressed": feedback.suppressed.length,
			"maple.pr_review.ignored": Num.subtract(proposed.length, allowed.length),
			"maple.pr_review.privacy.scanned": read?.privacy.length ?? 0,
			"maple.pr_review.privacy.filed": scanned.length,
			"maple.pr_review.resolved": resolved.length,
			"maple.pr_review.carried_open": stillOpen.length,
			"maple.pr_review.coverage": report.coverage.length,
			"maple.pr_review.partial": request.partial === true,
			"maple.pr_review.whole_diff": settled.wholeDiff === true,
			"maple.pr_review.unchecked_fixes": unchecked,
		})

		return {
			report,
			score,
			heldBackHere,
			approvalSignals,
			carried,
			newFindings,
			reopened: reopenedFindings,
			dismissedByReviewer,
			vectors: feedback.vectors,
		}
	})

	const persist = Effect.fnUntraced(function* (
		review: PrReview,
		result: Effect.Success<ReturnType<typeof reconcile>>,
		partial: boolean,
		nowMs: number,
	) {
		const { id: reviewId, orgId } = review
		const {
			newFindings,
			reopened,
			carried: { resolved },
			dismissedByReviewer,
			vectors,
		} = result
		const keys = new Map<string, string>([
			...Arr.map(newFindings, (finding) => [finding.handle ?? "", randomUUID()] as const),
			...Arr.map(reopened, ({ previous }) => [previous.handle, previous.id] as const),
		])
		// A partial's findings are never posted, so they are not tracked: a later review must not
		// carry them forward or drop its own as repeats of findings nobody saw.
		const tracksNew = !partial && newFindings.length > 0
		if (tracksNew) {
			yield* dbExecute((db) =>
				db.run(
					PG.insertInto(PrReviewFindings).values(
						Arr.map(newFindings, (finding) => ({
							id: keys.get(finding.handle ?? "") ?? randomUUID(),
							orgId,
							repositoryId: review.repositoryId,
							number: review.number,
							reviewId,
							handle: finding.handle ?? "",
							path: finding.path,
							line: finding.line,
							category: finding.category,
							severity: finding.severity,
							title: finding.title,
							status: "open" as const,
							createdAt: nowMs,
							updatedAt: nowMs,
						})),
					),
				),
			)
		}
		if (!partial && reopened.length > 0) {
			yield* Effect.forEach(
				reopened,
				({ previous, finding }) =>
					dbExecute((db) =>
						db.run(
							PG.update(PrReviewFindings)
								.set({
									status: "open",
									resolvedSha: null,
									line: finding.line,
									severity: finding.severity,
									title: finding.title,
									updatedAt: nowMs,
								})
								.where(($) => [$.orgId.eq(orgId), $.id.eq(previous.id)]),
						),
					),
				{ discard: true },
			)
		}
		// The vectors a later review compares against. Losing them only weakens a later filter,
		// so a failed write is logged rather than failing a review that is already stored.

		if (embedder !== undefined && vectors !== undefined && tracksNew) {
			yield* database
				.execute((db) =>
					db.run(
						PG.insertInto(PrReviewFindingEmbeddings)
							.values(
								Arr.map(newFindings, (finding, i) => ({
									findingId: keys.get(finding.handle ?? "") ?? randomUUID(),
									orgId,
									repositoryId: review.repositoryId,
									model: embedder.model,
									embedding: float4ArrayParam(vectors[i] ?? []),
									createdAt: nowMs,
								})),
							)
							.onConflictDoNothing(),
					),
				)
				.pipe(
					Effect.catch((error) =>
						Effect.logWarning("[PrReview] could not store finding embeddings").pipe(
							Effect.annotateLogs({ orgId, reviewId, error: error.message }),
						),
					),
				)
		}
		yield* setFindingStatus(
			orgId,
			Arr.map(resolved, (finding) => finding.id),
			{ status: "resolved", resolvedSha: review.headSha, updatedAt: nowMs },
		)
		yield* setFindingStatus(
			orgId,
			Arr.map(dismissedByReviewer, (finding) => finding.id),
			{ status: "dismissed", updatedAt: nowMs },
			{ onlyOpen: true },
		)

		return keys
	})
	return { diffFactsFor, reconcile, persist }
}
export type ReconciledFindings = Effect.Success<
	ReturnType<ReturnType<typeof makeFindingReconciliation>["reconcile"]>
>
