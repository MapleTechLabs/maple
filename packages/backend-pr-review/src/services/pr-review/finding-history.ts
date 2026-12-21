import {
	type GitCommitSha,
	type PrReviewRepositoryConfig,
	type OrgId,
	type PrReviewSeverity,
	prReviewDiffMayApprove,
	prReviewDiffSignals,
	isPrReviewDefectHistory,
	type PullRequestReviewThread,
	type VcsRepo,
	type VcsRepositoryId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewFindings, PrReviews, type PrReviewFindingRow } from "@maple/db/tables"
import { Array as Arr, Effect, Option, Number as Num } from "effect"
import { nonInterruptCause } from "@maple/backend-platform/describe-cause"
import type { PullRequestDelta } from "@maple/backend-vcs/VcsProviderClient"
import type { makeRepoUpstream } from "./repo-upstream"
import {
	latestReplies,
	settledFindings,
	pathIgnored,
	renderFollowUp,
	uncheckedFixes,
	threadForFinding,
	type TrackedFinding,
} from "./findings"
import type { ReviewDbExecute } from "./review-persistence"

export const makeFindingHistory = (
	dbExecute: ReviewDbExecute,
	{ upstreamFor }: Effect.Success<typeof makeRepoUpstream>,
) => {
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

	/** Every finding this pull request has had, in handle order. */
	const loadTracked = (orgId: OrgId, repositoryId: VcsRepositoryId, number: number) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviewFindings)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.repositoryId.eq(repositoryId), $.number.eq(number)]),
			),
		).pipe(Effect.map((rows) => Arr.map(rows, toTracked)))

	/** The pull request's completed reviews, newest first, and whether each read the whole diff. */
	const loadReviewHistory = (orgId: OrgId, repositoryId: VcsRepositoryId, number: number) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviews)
					// The flag alone, read in SQL, so a long-lived pull request never loads its reports.
					.select(($) => ({
						headSha: $.headSha,
						wholeDiff: PG.sql(PG.bool)`coalesce((${$.reportJson}->>'wholeDiff')::boolean, false)`,
						// Reviewed files the pass left unread: the next pass is due them too.
						unreviewed: PG.sql(
							PG.array(PG.text),
						)`array(select jsonb_array_elements_text(coalesce(${$.reportJson}->'unreviewed', '[]'::jsonb)))`,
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

	/** Reviews of the pull request that held a warning or critical back, of any status. */
	const loadHeldBack = (orgId: OrgId, repositoryId: VcsRepositoryId, number: number) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviews)
					.select(($) => ({ id: $.id, heldBack: $.heldBack }))
					.where(($) => [
						$.orgId.eq(orgId),
						$.repositoryId.eq(repositoryId),
						$.number.eq(number),
						$.heldBack.gt(0),
					]),
			),
		)

	const setFindingStatus = (
		orgId: OrgId,
		ids: ReadonlyArray<string>,
		values: PG.UpdateSetOf<typeof PrReviewFindings>,

		/** Only rows still open: a person's verdict never overwrites a fix a review confirmed meanwhile. */
		options: { readonly onlyOpen?: boolean } = {},
	) =>
		// Answers how many rows it changed.
		ids.length === 0
			? Effect.succeed(0)
			: dbExecute((db) =>
					db.run(
						PG.update(PrReviewFindings)
							.set(values)
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.in_(...ids),
								options.onlyOpen === true ? $.status.eq("open") : undefined,
							])
							.returning("id"),
					),
				).pipe(Effect.map((rows) => rows.length))

	/**
	 * Read the pull request's threads once and record what people did with the findings: the
	 * 👍 / 👎 on each inline comment, and the open ones a person dismissed. Answers the
	 * findings still open afterwards, the ones it dismissed, and the threads it read. A failed
	 * read changes nothing.
	 */
	const syncThreads = Effect.fn("PrReviewService.syncThreads")(function* (
		orgId: OrgId,
		repo: VcsRepo,
		number: number,
		tracked: ReadonlyArray<TrackedFinding>,
		nowMs: number,

		/** Files changed since the last review; unknown leaves resolved threads to the reviewer. */
		changedPaths: ReadonlySet<string> | undefined,
	) {
		const open = Arr.filter(tracked, (finding) => finding.status === "open")
		const commented = Arr.filter(tracked, (finding) => finding.commentId !== null)
		const upstream = yield* upstreamFor(orgId, repo)
		const noThreads: ReadonlyArray<PullRequestReviewThread> = []
		const noneDismissed: ReadonlyArray<TrackedFinding> = []
		if (commented.length === 0 || Option.isNone(upstream))
			return { open, dismissed: noneDismissed, threads: noThreads }
		const { provider, installation, ref } = upstream.value
		const threads = yield* provider
			.fetchReviewThreads(installation, ref, number)
			.pipe(Effect.orElseSucceed(() => []))
		const reacted = Arr.flatMap(commented, (finding) => {
			const first = threadForFinding(finding, threads)?.comments[0]
			return first === undefined ? [] : [{ finding, first }]
		})
		const up = Arr.reduce(reacted, 0, (sum, { first }) => Num.sum(sum, first.thumbsUp))
		const down = Arr.reduce(reacted, 0, (sum, { first }) => Num.sum(sum, first.thumbsDown))
		yield* Effect.forEach(
			reacted,
			({ finding, first }) =>
				dbExecute((db) =>
					db.run(
						PG.update(PrReviewFindings)
							.set({ reactionsUp: first.thumbsUp, reactionsDown: first.thumbsDown })
							.where(($) => [$.id.eq(finding.id)]),
					),
				),
			{ discard: true },
		)
		const settled = settledFindings(open, threads, changedPaths)
		const dismissed = yield* setFindingStatus(
			orgId,
			Arr.map(settled.dismissed, (finding) => finding.id),
			{ status: "dismissed", updatedAt: nowMs },
			{ onlyOpen: true },
		)
		// No review confirmed these fixes, so they carry no head and never count as unchecked.
		const resolvedByPerson = yield* setFindingStatus(
			orgId,
			Arr.map(settled.resolved, (finding) => finding.id),
			{ status: "resolved", resolvedSha: null, updatedAt: nowMs },
			{ onlyOpen: true },
		)
		yield* Effect.annotateCurrentSpan({
			"maple.pr_review.dismissed": dismissed,
			"maple.pr_review.resolved_by_person": resolvedByPerson,
			"maple.pr_review.reactions_up": up,
			"maple.pr_review.reactions_down": down,
		})
		return {
			open: Arr.filter(
				open,
				(finding) => !settled.dismissed.includes(finding) && !settled.resolved.includes(finding),
			),
			dismissed: settled.dismissed,
			threads,
		}
	})

	/**
	 * What a later push's kickoff says: the last reviewed head, what changed since, and the
	 * findings still open. Threads answered "won't fix" are dismissed, and ones answered "fixed"
	 * or resolved on a file this push left alone are resolved first, so the reviewer never
	 * re-raises them. Provider reads
	 * that fail degrade to less context, never to a failed review.
	 */
	const followUpFor = Effect.fn("PrReviewService.followUpFor")(function* (
		orgId: OrgId,
		repo: VcsRepo,
		number: number,
		headSha: GitCommitSha,
		baseSha: GitCommitSha | undefined,
		nowMs: number,
		config: PrReviewRepositoryConfig,
	) {
		const history = yield* loadReviewHistory(orgId, repo.id, number)
		const previous = Option.getOrUndefined(Arr.findFirst(history, (review) => review.headSha !== headSha))
		if (previous === undefined) return undefined
		const previousSha = previous.headSha
		const tracked = yield* loadTracked(orgId, repo.id, number)
		const upstream = yield* upstreamFor(orgId, repo)
		let changes: PullRequestDelta | undefined
		if (Option.isSome(upstream)) {
			const { provider, installation, ref } = upstream.value
			changes = yield* provider
				.fetchChangesSince(installation, ref, {
					previousHead: previousSha,
					head: headSha,
					base: baseSha,
				})
				.pipe(
					Effect.map((delta): PullRequestDelta | undefined => delta),
					Effect.orElseSucceed(() => undefined),
				)
		}
		// A rewritten history has no trustworthy delta, so resolved threads stay with the reviewer.
		const changedPaths =
			changes?.paths === undefined || changes.rewritten ? undefined : new Set(changes.paths)
		const synced = yield* syncThreads(orgId, repo, number, tracked, nowMs, changedPaths)
		const { open } = synced
		const dismissed = [
			...Arr.filter(tracked, (finding) => finding.status === "dismissed"),
			...synced.dismissed,
		]
		// Every reply a person left, verdict or not, so the reviewer weighs a rebuttal itself.
		const replies = latestReplies([...open, ...dismissed], synced.threads)
		// A defect fixed since the last whole-diff pass, or one still open that this push may
		// fix: this pass re-reads every file, so the fix is checked in the pass that sees it.
		const defectRecheck = uncheckedFixes(history, tracked) > 0 || Arr.some(open, isPrReviewDefectHistory)
		// Only a pass over every file may approve, so a repository that approves reads the whole
		// diff again whenever the pull request's history and Maple's own read of the diff still
		// allow an approval. A warning ever dismissed or held back refuses for good.
		const isIssue = (finding: { readonly severity: PrReviewSeverity }) => finding.severity !== "info"
		const approvalRecheck =
			!defectRecheck &&
			config.autoApprove === true &&
			Option.isSome(upstream) &&
			!Arr.some(dismissed, isIssue) &&
			(yield* loadHeldBack(orgId, repo.id, number)).length === 0 &&
			(yield* upstream.value.provider
				.fetchPullRequestFiles(upstream.value.installation, upstream.value.ref, number)
				.pipe(
					Effect.map(
						({ files, truncated }) =>
							// A file under an ignored path refuses whatever the pass says.
							!Arr.some(files, (file) => pathIgnored(file.path, config.ignorePaths)) &&
							prReviewDiffMayApprove(
								prReviewDiffSignals({
									files,
									truncated,
									isIgnored: () => false,
								}),
							),
					),
					// Unknown reads as no: the push is reviewed as it would be without approval.
					Effect.timeout("15 seconds"),
					Effect.catchCauseFilter(nonInterruptCause, () =>
						Effect.annotateCurrentSpan("maple.pr_review.recheck_listing_failed", true).pipe(
							Effect.as(false),
						),
					),
				))
		yield* Effect.annotateCurrentSpan({
			"maple.pr_review.carried_open": open.length,
			"maple.pr_review.changed_since": changes?.paths?.length ?? -1,
			"maple.pr_review.history_rewritten": changes?.rewritten ?? false,
			"maple.pr_review.recheck": defectRecheck || approvalRecheck,
			"maple.pr_review.recheck_for_approval": approvalRecheck,
			"maple.pr_review.carried_dismissed": dismissed.length,
			"maple.pr_review.carried_replies": replies.size,
			"maple.pr_review.carried_unread": previous.unreviewed.length,
		})
		return renderFollowUp({
			previousSha,
			changes,
			unread: previous.unreviewed,
			open,
			recheck: defectRecheck ? "defect" : approvalRecheck ? "approval" : undefined,
			replies,
			dismissed,
		})
	})

	return { loadTracked, loadReviewHistory, loadHeldBack, setFindingStatus, syncThreads, followUpFor }
}
