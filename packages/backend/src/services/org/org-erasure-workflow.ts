/**
 * Effect Cluster Workflow for draining a deleted organization's external data
 * (chat session DOs, R2 replay blobs, source maps, and ranked warehouse delete jobs).
 */
import { Clock, Effect, Number as Num, Schema } from "effect"
import { Activity, DurableClock, Workflow } from "effect/workflow"

export const OrgErasurePayload = Schema.Struct({
	orgId: Schema.String,
})
export type OrgErasurePayload = typeof OrgErasurePayload.Type

export const OrgErasureWorkflow = Workflow.make("OrgErasure", {
	payload: OrgErasurePayload,
	idempotencyKey: ({ orgId }) => orgId,
})

const StepNext = Schema.NullOr(Schema.Int)

export const makeOrgErasureWorkflowLayer = (
	runStep: (orgId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	OrgErasureWorkflow.toLayer(({ orgId }) =>
		Effect.gen(function* () {
			let step = 0
			let dueAt: number | null = 0
			// High cap accommodates large R2 prefixes and multi-table warehouse delete queues.
			const MAX_STEPS = 500
			yield* Effect.whileLoop({
				while: () => dueAt !== null && step < MAX_STEPS,
				body: () =>
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis
						if (dueAt !== null && dueAt > now) {
							yield* DurableClock.sleep({
								name: `wait-${step}-${dueAt}`,
								duration: Num.subtract(dueAt, now),
								inMemoryThreshold: 0,
							})
						}
						return yield* Activity.make({
							name: `erase-${step}`,
							success: StepNext,
							execute: runStep(orgId).pipe(Effect.map(({ nextAtMs }) => nextAtMs)),
						})
					}),
				step: (nextAtMs) => {
					step = Num.increment(step)
					dueAt = nextAtMs
				},
			})
		}),
	)
