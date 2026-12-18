import { PostMergeWorkflow } from "@maple/backend/services/pr-review/post-merge-workflow"
import type { PrReviewPostMergeServiceApi } from "@maple/backend/services/pr-review/PrReviewPostMergeService"
import { Cause, Effect } from "effect"

/** Seeds any waiting post-merge reviews into `PostMergeWorkflow` idempotently. */
export const seedPostMerge = (service: Pick<PrReviewPostMergeServiceApi, "upcoming">) =>
	service.upcoming(undefined).pipe(
		Effect.flatMap((rows) =>
			Effect.forEach(
				rows,
				(row) =>
					PostMergeWorkflow.execute({ ...row, mode: "active" }, { discard: true }).pipe(
						Effect.timeout("5 seconds"),
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logWarning("[PrReviewPostMerge] workflow start failed").pipe(
										Effect.annotateLogs({ reviewId: row.reviewId, mode: "active" }),
									),
						),
					),
				{ concurrency: 2, discard: true },
			),
		),
		Effect.catchTag("@maple/backend/lib/DatabaseError", () =>
			Effect.logWarning("[PrReviewPostMerge] could not read upcoming reviews"),
		),
	)
