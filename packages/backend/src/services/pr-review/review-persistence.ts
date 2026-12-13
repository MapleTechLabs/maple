import {
	type PrReviewId,
	type OrgId,
	PrReviewPersistenceError,
	type PrReviewStatus,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviews } from "@maple/db/tables"
import { Effect, Option } from "effect"
import type { makeDbExecute } from "@maple/backend/platform/db-execute"

/** The states a review's own turn may still move: anything else is settled or superseded. */
export const ACTIVE_STATUSES: ReadonlyArray<PrReviewStatus> = ["queued", "running"]

export const toPersistence = (error: { readonly message: string }) =>
	new PrReviewPersistenceError({ message: error.message })

export type ReviewDbExecute = ReturnType<typeof makeDbExecute<PrReviewPersistenceError>>

export const makeReviewUpdates = (dbExecute: ReviewDbExecute) => {
	const updateWhere = (
		orgId: OrgId,
		reviewId: PrReviewId,
		fromStatuses: ReadonlyArray<PrReviewStatus> | undefined,
		values: PG.UpdateSetOf<typeof PrReviews>,
	) =>
		dbExecute((db) =>
			db.run(
				PG.update(PrReviews)
					.set(values)
					.where(($) => [
						$.orgId.eq(orgId),
						$.id.eq(reviewId),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(fromStatuses), (fromStatuses) =>
								$.status.in_(...fromStatuses),
							),
						),
					])
					.returning("id"),
			),
		).pipe(Effect.map((rows) => rows.length > 0))

	const update = (orgId: OrgId, reviewId: PrReviewId, values: PG.UpdateSetOf<typeof PrReviews>) =>
		updateWhere(orgId, reviewId, undefined, values)

	return { update, updateWhere }
}
