import { assert, describe, it } from "@effect/vitest"
import {
	PostMergeWake,
	PostMergeWorkflow,
	postMergeWorkflowLayer,
} from "@maple/backend/services/pr-review/post-merge-workflow"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { WorkflowEngine } from "effect/workflow"
import { matchesRollout, rolloutFor, seedPostMerge } from "./post-merge-cluster"
import { postMergeClusterEnv, preserveEmptyRolloutOverrides } from "./resources/env"

const wake = Schema.decodeSync(PostMergeWake)({
	orgId: "org_rollout",
	reviewId: "6f1d2c3a-4b5e-4f60-8a71-92b3c4d5e6f7",
	commentAttempt: 0,
	mode: "active",
	dueAt: 60_000,
})

describe("post-merge cluster rollout", () => {
	it.effect("distinguishes missing and blank overrides at deployment", () =>
		Effect.gen(function* () {
			const deployFrom = (provider: ConfigProvider.ConfigProvider) =>
				resolveWorkerEnv("pollers", postMergeClusterEnv).pipe(
					Effect.updateService(ConfigProvider.ConfigProvider, preserveEmptyRolloutOverrides),
					Effect.provideService(ConfigProvider.ConfigProvider, provider),
					Effect.flatMap((bindings) =>
						rolloutFor({ MAPLE_ENVIRONMENT: "production", ...bindings }),
					),
				)
			const deploy = (env: Record<string, string>) => deployFrom(ConfigProvider.fromEnv({ env }))
			const dotEnv = ConfigProvider.fromDotEnvContents(
				'MAPLE_POST_MERGE_CLUSTER_ORG=""\nMAPLE_POST_MERGE_CLUSTER_MODE=active',
			)
			assert.isTrue(Option.isNone(yield* deployFrom(dotEnv)))
			assert.isTrue(matchesRollout(yield* deploy({}), wake))
			for (const value of ["", "  "]) {
				assert.isTrue(Option.isNone(yield* deploy({ MAPLE_POST_MERGE_CLUSTER_MODE: value })))
				assert.isTrue(
					Option.isNone(
						yield* deploy({
							MAPLE_POST_MERGE_CLUSTER_ORG: value,
							MAPLE_POST_MERGE_CLUSTER_MODE: "active",
						}),
					),
				)
			}
			const scoped = yield* deploy({
				MAPLE_POST_MERGE_CLUSTER_ORG: " org_rollout ",
				MAPLE_POST_MERGE_CLUSTER_MODE: " active ",
			})
			assert.deepStrictEqual(Option.getOrThrow(scoped), { orgId: wake.orgId })
		}),
	)

	it.effect("defaults production to active and routes each deadline to its own organization", () => {
		const calls: Array<PostMergeWake> = []
		const layer = postMergeWorkflowLayer((input) =>
			Effect.sync(() => {
				calls.push(input)
				return null
			}),
		).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
		return Effect.gen(function* () {
			const rollout = yield* rolloutFor({ MAPLE_ENVIRONMENT: "production" })
			const other = Schema.decodeSync(PostMergeWake)({ ...wake, orgId: "org_other" })
			assert.isFalse(matchesRollout(rollout, { ...wake, mode: "shadow" }))
			yield* seedPostMerge(Option.getOrThrow(rollout), {
				upcoming: (orgId) => {
					assert.isUndefined(orgId)
					return Effect.succeed([wake, other])
				},
			})
			yield* TestClock.adjust("1 minute")
			assert.sameDeepMembers(calls, [wake, other])
			for (const call of calls) assert.isTrue(matchesRollout(rollout, call))
		}).pipe(Effect.provide(layer))
	})

	it.effect("stops pending alarms on rollback and fails closed on invalid overrides", () =>
		Effect.gen(function* () {
			const production = { MAPLE_ENVIRONMENT: "production" }
			for (const overrides of [
				{ MAPLE_POST_MERGE_CLUSTER_MODE: "off" },
				{ MAPLE_POST_MERGE_CLUSTER_MODE: "typo" },
				{ MAPLE_POST_MERGE_CLUSTER_MODE: "shadow" },
				{ MAPLE_POST_MERGE_CLUSTER_ORG: " " },
			]) {
				const rollout = yield* rolloutFor({ ...production, ...overrides })
				assert.isTrue(Option.isNone(rollout))
				assert.isFalse(matchesRollout(rollout, wake))
			}
			const scoped = yield* rolloutFor({ ...production, MAPLE_POST_MERGE_CLUSTER_ORG: "org_other" })
			assert.isFalse(matchesRollout(scoped, wake))
		}),
	)

	it.effect("requires an explicit organization and mode outside production", () =>
		Effect.gen(function* () {
			const env = { MAPLE_POST_MERGE_CLUSTER_ORG: wake.orgId, MAPLE_POST_MERGE_CLUSTER_MODE: "active" }
			const enabled = yield* rolloutFor(env)
			assert.isTrue(matchesRollout(enabled, wake))
			assert.isFalse(matchesRollout(enabled, { ...wake, mode: "shadow" }))
			const other = yield* rolloutFor({ ...env, MAPLE_POST_MERGE_CLUSTER_ORG: "org_other" })
			assert.isFalse(matchesRollout(other, wake))
			const unset = yield* rolloutFor({})
			const preview = yield* rolloutFor({
				MAPLE_ENVIRONMENT: "pr-123",
				MAPLE_POST_MERGE_CLUSTER_MODE: "active",
			})
			assert.isTrue(Option.isNone(preview))
			const invalid = yield* rolloutFor({ ...env, MAPLE_POST_MERGE_CLUSTER_MODE: "true" })
			assert.isTrue(Option.isNone(unset))
			assert.isTrue(Option.isNone(invalid))
		}),
	)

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
			const seed = seedPostMerge(
				{ orgId: wake.orgId },
				{
					upcoming: () => Effect.succeed([wake]),
				},
			)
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
