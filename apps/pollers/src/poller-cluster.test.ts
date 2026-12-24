import { assert, describe, it } from "@effect/vitest"
import { CostSourceId, GcpConnectorId, MigrationId, OrgId, SearchConsoleSiteId } from "@maple/primitives"
import { Clock, Effect, Layer } from "effect"
import { TestRunner } from "effect/cluster"
import { TestClock } from "effect/testing"
import { WorkflowEngine } from "effect/workflow"
import { integrationPollerTargetId } from "@maple/backend-platform/cluster-wake"
import { dispatchPollersClusterTrigger, makePollersClusterLayers } from "./poller-cluster"

const ORG_1 = OrgId.make("org_1")
const ORG_2 = OrgId.make("org_2")
const SITE_1 = SearchConsoleSiteId.make("00000000-0000-4000-8000-000000000001")
const SRC_1 = CostSourceId.make("00000000-0000-4000-8000-000000000002")
const MIGRATION_1 = MigrationId.make("00000000-0000-4000-8000-000000000004")
const CONN_1 = GcpConnectorId.make("00000000-0000-4000-8000-000000000003")

describe("poller-cluster entities", () => {
	it.effect("runs Search Console Poll + Prime on one serialized entity and stops when disabled", () => {
		const calls: Array<{ orgId: OrgId; siteId: SearchConsoleSiteId; mode: "tick" | "prime" }> = []
		const layer = makePollersClusterLayers({
			searchConsole: (orgId, siteId, mode) =>
				Effect.sync(() => {
					calls.push({ orgId, siteId, mode })
					// First poll schedules a follow-up in 30s; second poll stops (disabled).
					return { nextAtMs: calls.length === 1 ? 30_000 : null }
				}),
			costSource: () => Effect.succeed({ nextAtMs: null }),
			migrationImport: () => Effect.succeed({ nextAtMs: null }),
			integration: () => Effect.succeed({ nextAtMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer), Layer.provideMerge(WorkflowEngine.layerMemory))

		return Effect.gen(function* () {
			yield* dispatchPollersClusterTrigger({
				_tag: "SearchConsoleSite",
				orgId: ORG_1,
				siteId: SITE_1,
				dueAt: 0,
			})
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(calls, [{ orgId: ORG_1, siteId: SITE_1, mode: "tick" }])

			yield* TestClock.adjust("35 seconds")
			assert.deepStrictEqual(calls, [
				{ orgId: ORG_1, siteId: SITE_1, mode: "tick" },
				{ orgId: ORG_1, siteId: SITE_1, mode: "tick" },
			])

			// After returning null, advancing further triggers no more polls.
			yield* TestClock.adjust("5 minutes")
			assert.lengthOf(calls, 2)

			// Manual Prime runs on the same entity.
			yield* dispatchPollersClusterTrigger({
				_tag: "SearchConsoleSite",
				orgId: ORG_1,
				siteId: SITE_1,
				prime: true,
			})
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(calls[2], { orgId: ORG_1, siteId: SITE_1, mode: "prime" })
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
			migrationImport: () => Effect.succeed({ nextAtMs: null }),
			integration: () => Effect.succeed({ nextAtMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer), Layer.provideMerge(WorkflowEngine.layerMemory))

		return Effect.gen(function* () {
			// Two identical seeds in the same slot coalesce to one execution.
			yield* dispatchPollersClusterTrigger({
				_tag: "CostSource",
				orgId: ORG_1,
				sourceId: SRC_1,
				dueAt: 0,
			})
			yield* dispatchPollersClusterTrigger({
				_tag: "CostSource",
				orgId: ORG_1,
				sourceId: SRC_1,
				dueAt: 0,
			})
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(calls, [`${ORG_1}:${SRC_1}`])
		}).pipe(Effect.provide(layer))
	})

	it.effect("routes IntegrationPollerEntity by kind + targetId and honors PollNow", () => {
		const calls: Array<string> = []
		const layer = makePollersClusterLayers({
			searchConsole: () => Effect.succeed({ nextAtMs: null }),
			costSource: () => Effect.succeed({ nextAtMs: null }),
			migrationImport: () => Effect.succeed({ nextAtMs: null }),
			integration: (target) =>
				Effect.sync(() => {
					calls.push(`${target.kind}:${integrationPollerTargetId(target)}`)
					return { nextAtMs: null }
				}),
		}).pipe(Layer.provideMerge(TestRunner.layer), Layer.provideMerge(WorkflowEngine.layerMemory))

		return Effect.gen(function* () {
			yield* dispatchPollersClusterTrigger({
				_tag: "IntegrationPoller",
				target: { kind: "gcp_security", orgId: ORG_1, connectorId: CONN_1 },
				dueAt: 0,
			})
			yield* dispatchPollersClusterTrigger({
				_tag: "IntegrationPoller",
				target: { kind: "supabase_logs", orgId: ORG_2 },
				immediate: true,
			})
			yield* TestClock.adjust("1 second")
			assert.sameMembers(calls, [`gcp_security:${CONN_1}`, `supabase_logs:${ORG_2}`])
		}).pipe(Effect.provide(layer))
	})

	it.effect(
		"coalesces reconcile seeds onto active cadence slots and never drops same-slot follow-ups",
		() => {
			const calls: Array<number> = []
			const layer = makePollersClusterLayers({
				searchConsole: () => Effect.succeed({ nextAtMs: null }),
				costSource: () => Effect.succeed({ nextAtMs: null }),
				migrationImport: () => Effect.succeed({ nextAtMs: null }),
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
					target: { kind: "railway_metrics", orgId: ORG_1 },
					dueAt: 0,
				})
				// Reconcile seed 2 minutes into the same 5-minute slot coalesces with the active wake.
				yield* dispatchPollersClusterTrigger({
					_tag: "IntegrationPoller",
					target: { kind: "railway_metrics", orgId: ORG_1 },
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

	it.effect("looks at a migration again right after a turn, and once per time it asks for", () => {
		const calls: Array<number> = []
		const layer = makePollersClusterLayers({
			searchConsole: () => Effect.succeed({ nextAtMs: null }),
			costSource: () => Effect.succeed({ nextAtMs: null }),
			integration: () => Effect.succeed({ nextAtMs: null }),
			migrationImport: () =>
				Effect.map(Clock.currentTimeMillis, (now) => {
					calls.push(now)
					// Every turn before the minute is over asks for the same time.
					return { nextAtMs: now < 60_000 ? 60_000 : null }
				}),
		}).pipe(Layer.provideMerge(TestRunner.layer), Layer.provideMerge(WorkflowEngine.layerMemory))
		const trigger = dispatchPollersClusterTrigger({
			_tag: "MigrationImport",
			orgId: ORG_1,
			migrationId: MIGRATION_1,
		})
		return Effect.gen(function* () {
			yield* trigger
			yield* TestClock.adjust("1 second")
			yield* trigger
			yield* TestClock.adjust("1 second")
			assert.lengthOf(calls, 2)
			yield* TestClock.adjust("5 minutes")
			assert.lengthOf(calls, 3)
		}).pipe(Effect.provide(layer))
	})
})
