import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestRunner } from "effect/cluster"
import { TestClock } from "effect/testing"
import { dispatchApiClusterTrigger, makeApiClusterLayers } from "./api-cluster"

describe("api-cluster entities", () => {
	it.effect("coalesces rapid PR pushes and runs only the latest head after the debounce window", () => {
		const reviewed: Array<string> = []
		const layer = makeApiClusterLayers({
			runDeferredReview: (jobJson) =>
				Effect.sync(() => {
					reviewed.push(jobJson)
				}),
			runBackfillJob: () => Effect.succeed({ retryAfterMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: "org_1",
				repositoryId: "repo_1",
				prNumber: 42,
				headSha: "sha_1",
				dueAt: 90_000,
				jobJson: JSON.stringify({ headSha: "sha_1" }),
			})
			yield* TestClock.adjust("30 seconds")
			// Second push supersedes sha_1 before its 90s timer elapses.
			yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: "org_1",
				repositoryId: "repo_1",
				prNumber: 42,
				headSha: "sha_2",
				dueAt: 120_000,
				jobJson: JSON.stringify({ headSha: "sha_2" }),
			})
			// Let SchedulePush(sha_2) run at t=30s before advancing past sha_1's 90s FlushPush.
			yield* TestClock.adjust("1 second")
			yield* TestClock.adjust("65 seconds")
			// sha_1's timer fired at 90s but was skipped because sha_2 superseded it.
			assert.deepStrictEqual(reviewed, [])

			yield* TestClock.adjust("30 seconds")
			assert.deepStrictEqual(reviewed, [JSON.stringify({ headSha: "sha_2" })])
		}).pipe(Effect.provide(layer))
	})

	it.effect("serializes VCS backfill jobs and reschedules after rate-limit retryAfterMs", () => {
		const attempts: Array<string> = []
		const layer = makeApiClusterLayers({
			runDeferredReview: () => Effect.void,
			runBackfillJob: (jobJson) =>
				Effect.sync(() => {
					attempts.push(jobJson)
					return { retryAfterMs: attempts.length === 1 ? 60_000 : null }
				}),
		}).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			const jobJson = JSON.stringify({ kind: "sync-commits", branch: "main" })
			yield* dispatchApiClusterTrigger({
				_tag: "VcsBackfill",
				orgId: "org_1",
				externalInstallationId: "inst_1",
				externalRepoId: "repo_1",
				branch: "main",
				dueAt: 0,
				jobJson,
			})
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(attempts, [jobJson])

			yield* TestClock.adjust("65 seconds")
			assert.deepStrictEqual(attempts, [jobJson, jobJson])

			// Done after second attempt returned null.
			yield* TestClock.adjust("5 minutes")
			assert.lengthOf(attempts, 2)
		}).pipe(Effect.provide(layer))
	})
})
