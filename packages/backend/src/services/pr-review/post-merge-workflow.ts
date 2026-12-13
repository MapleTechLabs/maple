import { PrReviewId } from "@maple/domain/http/pr-review"
import { OrgId } from "@maple/primitives"
import { Clock, Effect, Number as Num, Schema } from "effect"
import { Activity, DurableClock, Workflow } from "effect/workflow"

// A review id identifies a head. Asking for a new review on that same head bumps
// commentAttempt, so an old timer must never advance its replacement.
export const PostMergeWake = Schema.Struct({
	orgId: OrgId,
	reviewId: PrReviewId,
	commentAttempt: Schema.Int,
	dueAt: Schema.Int,
	mode: Schema.Literals(["shadow", "active"]),
})
export type PostMergeWake = typeof PostMergeWake.Type

export const PostMergeWorkflow = Workflow.make("PrReviewPostMerge", {
	payload: PostMergeWake,
	// A repeated scan can see a later deadline for the same running workflow.
	idempotencyKey: ({ orgId, reviewId, commentAttempt, mode }) =>
		`${orgId}:${reviewId}:${commentAttempt}:${mode}`,
})

/** Persist deadlines only. Each new observation gets its own activity and a fresh invocation scope. */
export const postMergeWorkflowLayer = (advance: (wake: PostMergeWake) => Effect.Effect<number | null>) =>
	PostMergeWorkflow.toLayer((input) =>
		Effect.gen(function* () {
			let dueAt = input.dueAt
			let done = false
			yield* Effect.whileLoop({
				while: () => !done,
				body: () =>
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis
						if (dueAt > now) {
							yield* DurableClock.sleep({
								name: `due-${dueAt}`,
								duration: Num.subtract(dueAt, now),
								inMemoryThreshold: 0,
							})
						}
						const wake = { ...input, dueAt }
						return yield* Activity.make({
							name: `observe-${dueAt}`,
							success: Schema.NullOr(Schema.Int),
							execute: advance(wake),
						})
					}),
				step: (next) => {
					// Never replay a completed observation in a tight loop.
					if (next === null || next <= dueAt) done = true
					else dueAt = next
				},
			})
		}),
	)
