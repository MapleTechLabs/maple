/** The review thread a reply sits on: which finding it is about, and what was said there before. */
import type {
	OrgId,
	PrReviewReplyCommand,
	PullRequestCommentJob,
	PullRequestReviewThread,
	VcsRepositoryId,
} from "@maple/domain/http"
import { PrReviewFindings, PrReviewReplies } from "@maple/db/tables"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Effect, Number as Num, String as Str } from "effect"
import { threadForFinding, type TrackedFinding } from "./findings"
import type { ReviewDbExecute } from "./review-persistence"

/** How much of a thread's earlier talk is quoted: the finding, then the latest replies. */
const THREAD_COMMENTS = 8
const THREAD_COMMENT_CHARS = 1_500

export interface ThreadComment {
	readonly author: string
	readonly body: string
}

/** What was said before `commentId`: the first comment and the latest few, clipped, markers removed. */
const threadBefore = (
	comments: PullRequestReviewThread["comments"],
	commentId: string,
): ReadonlyArray<ThreadComment> => {
	const earlier = Arr.takeWhile(comments, (comment) => comment.commentId !== commentId)
	const kept =
		earlier.length > THREAD_COMMENTS
			? [...earlier.slice(0, 1), ...earlier.slice(Num.subtract(1, THREAD_COMMENTS))]
			: earlier
	return Arr.map(kept, ({ author, body }) => {
		const text = Str.trim(Str.replace(/<!--[\s\S]*?-->/g, "")(body))
		return {
			author,
			body: text.length > THREAD_COMMENT_CHARS ? `${Str.slice(0, THREAD_COMMENT_CHARS)(text)}…` : text,
		}
	})
}

export const makeReplyThread = (dbExecute: ReviewDbExecute) => ({
	/** The finding a review thread is about: its first comment is the one the review posted. */
	findingOnThread: (repositoryId: VcsRepositoryId, job: PullRequestCommentJob) =>
		job.threadRootId === undefined
			? Effect.undefined
			: dbExecute((db) =>
					db.run(
						PG.from(PrReviewFindings)
							.select()
							.where(($) => [
								$.repositoryId.eq(repositoryId),
								$.number.eq(job.number),
								$.commentId.eq(job.threadRootId ?? ""),
							])
							.limit(1),
					),
				).pipe(Effect.map((rows) => rows[0])),

	/** How many answers Maple has started in the thread; a review asked for there posts none. */
	answersInThread: (orgId: OrgId, repositoryId: VcsRepositoryId, job: PullRequestCommentJob) =>
		dbExecute((db) =>
			db.run(
				PG.from(PrReviewReplies)
					.select(() => ({ total: PG.count() }))
					.where(($) => [
						$.orgId.eq(orgId),
						$.repositoryId.eq(repositoryId),
						$.number.eq(job.number),
						$.threadRootId.eq(job.threadRootId ?? ""),
						$.command.in_("ask", "fix"),
					]),
			),
		).pipe(Effect.map((rows) => rows[0]?.total ?? 0)),

	/**
	 * What the finding's thread said before this comment; nothing when it cannot be read. A `fix` can
	 * push, so it hears only Maple and the person who asked, whose access was checked.
	 */
	earlierInThread: <E2, R>(
		read: Effect.Effect<ReadonlyArray<PullRequestReviewThread>, E2, R>,
		finding: TrackedFinding | undefined,
		ask: {
			readonly commentId: string
			readonly authorLogin: string
			readonly command: PrReviewReplyCommand
		},
	): Effect.Effect<ReadonlyArray<ThreadComment>, never, R> =>
		finding === undefined
			? Effect.succeed([])
			: read.pipe(
					Effect.map((threads) => {
						const thread = threadForFinding(finding, threads)
						const read = thread?.comments ?? []
						// A truncated thread is missing its newest replies, so only the finding is quoted.
						const comments = thread?.commentsTruncated === true ? read.slice(0, 1) : read
						const heard = [comments[0]?.author, ask.authorLogin]
						return threadBefore(
							ask.command === "fix"
								? Arr.filter(comments, (comment) => heard.includes(comment.author))
								: comments,
							ask.commentId,
						)
					}),
					Effect.tapCause((cause) =>
						Effect.logWarning("[PrReply] could not read the thread").pipe(
							Effect.annotateLogs({ commentId: ask.commentId, cause: summarizeCause(cause) }),
						),
					),
					Effect.orElseSucceed((): ReadonlyArray<ThreadComment> => []),
				),
})
