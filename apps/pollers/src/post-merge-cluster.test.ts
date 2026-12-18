import { assert, describe, it } from "@effect/vitest"
import {
	PostMergeWake,
	PostMergeWorkflow,
	postMergeWorkflowLayer,
} from "@maple/backend/services/pr-review/post-merge-workflow"
import { Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { WorkflowEngine } from "effect/workflow"
import { seedPostMerge } from "./post-merge-cluster"

const wake = Schema.decodeSync(PostMergeWake)({
	orgId: "org_rollout",
	reviewId: "6f1d2c3a-4b5e-4f60-8a71-92b3c4d5e6f7",
	commentAttempt: 0,
	mode: "active",
	dueAt: 60_000,
})

describe("post-merge cluster workflow", () => {
	it.effect("seeds upcoming reviews across all organizations and runs each at its deadline", () => {
		const calls: Array<PostMergeWake> = []
		const layer = postMergeWorkflowLayer((input) =>
			Effect.sync(() => {
				calls.push(input)
				return null
			}),
		).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
		return Effect.gen(function* () {
			const other = Schema.decodeSync(PostMergeWake)({ ...wake, orgId: "org_other" })
			yield* seedPostMerge({
				upcoming: (orgId) => {
					assert.isUndefined(orgId)
					return Effect.succeed([wake, other])
				},
			})
			yield* TestClock.adjust("1 minute")
			assert.sameDeepMembers(calls, [wake, other])
		}).pipe(Effect.provide(layer))
	})

	it.effect("retries a transient failure once per deadline and bounds persistent failures", () => {
		const calls: Array<number> = []
		const layer = postMergeWorkflowLayer((input) =>
			Effect.sync(() => {
				calls.push(input.dueAt)
				return calls.length === 2 ? 180_000 : ("retry" as const)
			}),
		).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
		return Effect.gen(function* () {
			yield* PostMergeWorkflow.execute(wake, { discard: true })
			yield* TestClock.adjust("119 seconds")
			assert.deepStrictEqual(calls, [60_000])
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(calls, [60_000, 60_000])
			yield* TestClock.adjust("5 minutes")
			yield* PostMergeWorkflow.execute(wake)
			assert.deepStrictEqual(calls, [60_000, 60_000, 180_000, 180_000])
		}).pipe(Effect.provide(layer))
	})

	it.effect("deduplicates starts, sleeps until each deadline, and separates re-reviews", () => {
		const calls: Array<PostMergeWake> = []
		const layer = postMergeWorkflowLayer((input) =>
			Effect.sync(() => {
				calls.push(input)
				return input.dueAt === 60_000 ? 120_000 : null
			}),
		).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
		return Effect.gen(function* () {
			// Old journals still decode, but must never trigger the active callback.
			yield* PostMergeWorkflow.execute({ ...wake, mode: "shadow" })
			assert.deepStrictEqual(calls, [])
			const seed = seedPostMerge({
				upcoming: () => Effect.succeed([wake]),
			})
			yield* seed
			yield* seed
			yield* TestClock.adjust("59 seconds")
			assert.deepStrictEqual(calls, [])
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(calls, [wake])
			yield* seed
			yield* TestClock.adjust("1 minute")
			assert.deepStrictEqual(calls, [wake, { ...wake, dueAt: 120_000 }])
			yield* PostMergeWorkflow.execute({ ...wake, dueAt: 120_000 })
			assert.lengthOf(calls, 2)
			yield* PostMergeWorkflow.execute({ ...wake, dueAt: 120_000, commentAttempt: 1 })
			assert.lengthOf(calls, 3)
		}).pipe(Effect.provide(layer))
	})
})
