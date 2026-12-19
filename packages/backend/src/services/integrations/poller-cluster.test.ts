import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestRunner } from "effect/cluster"
import { TestClock } from "effect/testing"
import { WorkflowEngine } from "effect/workflow"
import { dispatchPollersClusterTrigger, makePollersClusterLayers } from "./poller-cluster"

describe("poller-cluster entities", () => {
	it.effect("runs Search Console Poll + Prime on one serialized entity and stops when disabled", () => {
		const calls: Array<{ orgId: string; siteId: string; mode: "tick" | "prime" }> = []
		const layer = makePollersClusterLayers({
			searchConsole: (orgId, siteId, mode) =>
				Effect.sync(() => {
					calls.push({ orgId, siteId, mode })
					// First poll schedules a follow-up in 30s; second poll stops (disabled).
					return { nextAtMs: calls.length === 1 ? 30_000 : null }
				}),
			costSource: () => Effect.succeed({ nextAtMs: null }),
			integration: () => Effect.succeed({ nextAtMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer), Layer.provideMerge(WorkflowEngine.layerMemory))

		return Effect.gen(function* () {
			yield* dispatchPollersClusterTrigger({
				_tag: "SearchConsoleSite",
				orgId: "org_1",
				siteId: "site_1",
				dueAt: 0,
			})
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(calls, [{ orgId: "org_1", siteId: "site_1", mode: "tick" }])

			yield* TestClock.adjust("35 seconds")
			assert.deepStrictEqual(calls, [
				{ orgId: "org_1", siteId: "site_1", mode: "tick" },
				{ orgId: "org_1", siteId: "site_1", mode: "tick" },
			])

			// After returning null, advancing further triggers no more polls.
			yield* TestClock.adjust("5 minutes")
			assert.lengthOf(calls, 2)

			// Manual Prime runs on the same entity.
			yield* dispatchPollersClusterTrigger({
				_tag: "SearchConsoleSite",
				orgId: "org_1",
				siteId: "site_1",
				prime: true,
			})
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(calls[2], { orgId: "org_1", siteId: "site_1", mode: "prime" })
		}).pipe(Effect.provide(layer))
	})

	it.effect("steps CostSourceEntity and deduplicates repeated seeds in the same slot", () => {
		const calls: Array<string> = []
		const layer = makePollersClusterLayers({
			searchConsole: () => Effect.succeed({ nextAtMs: null }),
			costSource: (orgId, sourceId) =>
				Effect.sync(() => {
					calls.push(`${orgId}:${sourceId}`)
					return { nextAtMs: null }
				}),
			integration: () => Effect.succeed({ nextAtMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer), Layer.provideMerge(WorkflowEngine.layerMemory))

		return Effect.gen(function* () {
			// Two identical seeds in the same slot coalesce to one execution.
			yield* dispatchPollersClusterTrigger({
				_tag: "CostSource",
				orgId: "org_1",
				sourceId: "src_1",
				dueAt: 0,
			})
			yield* dispatchPollersClusterTrigger({
				_tag: "CostSource",
				orgId: "org_1",
				sourceId: "src_1",
				dueAt: 0,
			})
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(calls, ["org_1:src_1"])
		}).pipe(Effect.provide(layer))
	})

	it.effect("routes IntegrationPollerEntity by kind + targetId and honors PollNow", () => {
		const calls: Array<string> = []
		const layer = makePollersClusterLayers({
			searchConsole: () => Effect.succeed({ nextAtMs: null }),
			costSource: () => Effect.succeed({ nextAtMs: null }),
			integration: ({ kind, targetId }) =>
				Effect.sync(() => {
					calls.push(`${kind}:${targetId}`)
					return { nextAtMs: null }
				}),
		}).pipe(Layer.provideMerge(TestRunner.layer), Layer.provideMerge(WorkflowEngine.layerMemory))

		return Effect.gen(function* () {
			yield* dispatchPollersClusterTrigger({
				_tag: "IntegrationPoller",
				kind: "gcp_security",
				targetId: "conn_1",
				orgId: "org_1",
				dueAt: 0,
			})
			yield* dispatchPollersClusterTrigger({
				_tag: "IntegrationPoller",
				kind: "supabase_logs",
				targetId: "org_2",
				orgId: "org_2",
				immediate: true,
			})
			yield* TestClock.adjust("1 second")
			assert.sameMembers(calls, ["gcp_security:conn_1", "supabase_logs:org_2"])
		}).pipe(Effect.provide(layer))
	})

	it.effect(
		"coalesces reconcile seeds onto active cadence slots and never drops same-slot follow-ups",
		() => {
			const calls: Array<number> = []
			const layer = makePollersClusterLayers({
				searchConsole: () => Effect.succeed({ nextAtMs: null }),
				costSource: () => Effect.succeed({ nextAtMs: null }),
				integration: () =>
					Effect.sync(() => {
						calls.push(calls.length)
						// First call returns a short 15s retry inside the same 5-minute bucket;
						// nextDistinctWake must bump it to the next 5-minute slot instead of dropping it.
						return { nextAtMs: calls.length === 1 ? 15_000 : null }
					}),
			}).pipe(Layer.provideMerge(TestRunner.layer), Layer.provideMerge(WorkflowEngine.layerMemory))

			return Effect.gen(function* () {
				yield* dispatchPollersClusterTrigger({
					_tag: "IntegrationPoller",
					kind: "railway_metrics",
					targetId: "org_1",
					orgId: "org_1",
					dueAt: 0,
				})
				// Reconcile seed 2 minutes into the same 5-minute slot coalesces with the active wake.
				yield* dispatchPollersClusterTrigger({
					_tag: "IntegrationPoller",
					kind: "railway_metrics",
					targetId: "org_1",
					orgId: "org_1",
					dueAt: 120_000,
				})
				yield* TestClock.adjust("1 second")
				assert.lengthOf(calls, 1)

				// Follow-up bumped past the running 5-minute slot still fires cleanly.
				yield* TestClock.adjust("5 minutes")
				assert.lengthOf(calls, 2)
			}).pipe(Effect.provide(layer))
		},
	)
})
