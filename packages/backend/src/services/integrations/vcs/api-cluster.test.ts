import { assert, describe, it } from "@effect/vitest"
import { GitCommitSha, VcsRepositoryId } from "@maple/domain/vcs"
import { OrgId } from "@maple/primitives"
import { Array as Arr, Effect, Layer, Number as Num } from "effect"
import { TestRunner } from "effect/cluster"
import { TestClock } from "effect/testing"
import { dispatchApiClusterTrigger, makeApiClusterLayers } from "./api-cluster"

const ORG_1 = OrgId.make("org_1")
const REPO_1 = VcsRepositoryId.make("00000000-0000-4000-8000-000000000010")
const SHA_1 = GitCommitSha.make("1111111111111111111111111111111111111111")
const SHA_2 = GitCommitSha.make("2222222222222222222222222222222222222222")
const SHA_RETRY = GitCommitSha.make("3333333333333333333333333333333333333333")

describe("api-cluster entities", () => {
	it.effect("coalesces rapid PR pushes and runs only the latest head after the debounce window", () => {
		const reviewed: Array<string> = []
		const layer = makeApiClusterLayers({
			runDeferredReview: (_orgId, jobJson) =>
				Effect.sync(() => {
					reviewed.push(jobJson)
					return { retryAfterMs: null }
				}),
			runBackfillJob: () => Effect.succeed({ retryAfterMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			const first = yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: ORG_1,
				repositoryId: REPO_1,
				prNumber: 42,
				headSha: SHA_1,
				dueAt: 90_000,
				jobJson: JSON.stringify({ headSha: SHA_1 }),
			})
			assert.strictEqual(first, true)
			yield* TestClock.adjust("30 seconds")
			// Second push supersedes sha_1 before its 90s timer elapses.
			const second = yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: ORG_1,
				repositoryId: REPO_1,
				prNumber: 42,
				headSha: SHA_2,
				dueAt: 120_000,
				jobJson: JSON.stringify({ headSha: SHA_2 }),
			})
			assert.strictEqual(second, true)
			// Let SchedulePush(sha_2) run at t=30s before advancing past sha_1's 90s FlushPush.
			yield* TestClock.adjust("1 second")
			yield* TestClock.adjust("65 seconds")
			// sha_1's timer fired at 90s but was skipped because sha_2 superseded it.
			assert.deepStrictEqual(reviewed, [])

			yield* TestClock.adjust("30 seconds")
			assert.deepStrictEqual(reviewed, [JSON.stringify({ headSha: SHA_2 })])
		}).pipe(Effect.provide(layer))
	})

	it.effect("isolates debounce state across concurrent PRs sharing one layer", () => {
		const reviewed: Array<string> = []
		const layer = makeApiClusterLayers({
			runDeferredReview: (_orgId, jobJson) =>
				Effect.sync(() => {
					reviewed.push(jobJson)
					return { retryAfterMs: null }
				}),
			runBackfillJob: () => Effect.succeed({ retryAfterMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: ORG_1,
				repositoryId: REPO_1,
				prNumber: 101,
				headSha: SHA_1,
				dueAt: 90_000,
				jobJson: JSON.stringify({ pr: 101, headSha: SHA_1 }),
			})
			yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: ORG_1,
				repositoryId: REPO_1,
				prNumber: 102,
				headSha: SHA_2,
				dueAt: 90_000,
				jobJson: JSON.stringify({ pr: 102, headSha: SHA_2 }),
			})
			yield* TestClock.adjust("95 seconds")
			assert.sameMembers(reviewed, [
				JSON.stringify({ pr: 101, headSha: SHA_1 }),
				JSON.stringify({ pr: 102, headSha: SHA_2 }),
			])
		}).pipe(Effect.provide(layer))
	})

	it.effect("retries a failed deferred PR review when runDeferredReview returns retryAfterMs", () => {
		const attempts: Array<string> = []
		const layer = makeApiClusterLayers({
			runDeferredReview: (_orgId, jobJson) =>
				Effect.sync(() => {
					attempts.push(jobJson)
					return { retryAfterMs: attempts.length === 1 ? 60_000 : null }
				}),
			runBackfillJob: () => Effect.succeed({ retryAfterMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			const jobJson = JSON.stringify({ headSha: SHA_RETRY })
			yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: ORG_1,
				repositoryId: REPO_1,
				prNumber: 77,
				headSha: SHA_RETRY,
				dueAt: 90_000,
				jobJson,
			})
			yield* TestClock.adjust("95 seconds")
			assert.deepStrictEqual(attempts, [jobJson])

			yield* TestClock.adjust("65 seconds")
			assert.deepStrictEqual(attempts, [jobJson, jobJson])

			yield* TestClock.adjust("5 minutes")
			assert.lengthOf(attempts, 2)
		}).pipe(Effect.provide(layer))
	})

	it.effect("cancels a pending debounced review on PR close without leaking state", () => {
		const reviewed: Array<string> = []
		const layer = makeApiClusterLayers({
			runDeferredReview: (_orgId, jobJson) =>
				Effect.sync(() => {
					reviewed.push(jobJson)
					return { retryAfterMs: null }
				}),
			runBackfillJob: () => Effect.succeed({ retryAfterMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: ORG_1,
				repositoryId: REPO_1,
				prNumber: 88,
				headSha: SHA_1,
				dueAt: 90_000,
				jobJson: JSON.stringify({ headSha: SHA_1 }),
			})
			yield* TestClock.adjust("10 seconds")
			yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushCancel",
				orgId: ORG_1,
				repositoryId: REPO_1,
				prNumber: 88,
			})
			yield* TestClock.adjust("1 second")
			yield* TestClock.adjust("95 seconds")
			assert.deepStrictEqual(reviewed, [])
		}).pipe(Effect.provide(layer))
	})

	it.effect("settles a deferred review when max retries are exhausted", () => {
		let attempts = 0
		const settled: Array<string> = []
		const layer = makeApiClusterLayers({
			runDeferredReview: () =>
				Effect.sync(() => {
					attempts = Num.increment(attempts)
					return { retryAfterMs: 60_000 }
				}),
			onDeferredReviewExhausted: (input) =>
				Effect.sync(() => {
					settled.push(`${input.prNumber}:${input.headSha}`)
				}),
			runBackfillJob: () => Effect.succeed({ retryAfterMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			yield* dispatchApiClusterTrigger({
				_tag: "PrReviewPushDebounce",
				orgId: ORG_1,
				repositoryId: REPO_1,
				prNumber: 99,
				headSha: SHA_RETRY,
				dueAt: 90_000,
				jobJson: JSON.stringify({ headSha: SHA_RETRY }),
			})
			yield* TestClock.adjust("95 seconds")
			for (let i = 0; i < 8; i = Num.increment(i)) {
				yield* TestClock.adjust("65 seconds")
			}
			// 1 initial attempt + 5 retries = 6 total, then calls onDeferredReviewExhausted once.
			assert.strictEqual(attempts, 6)
			assert.deepStrictEqual(settled, [`99:${SHA_RETRY}`])
		}).pipe(Effect.provide(layer))
	})

	it.effect(
		"serializes VCS backfill jobs, reschedules rate-limits, and keeps distinct jobs in the same slot",
		() => {
			const attempts: Array<string> = []
			const layer = makeApiClusterLayers({
				runDeferredReview: () => Effect.succeed({ retryAfterMs: null }),
				runBackfillJob: (jobJson) =>
					Effect.sync(() => {
						attempts.push(jobJson)
						const seenCount = Arr.filter(attempts, (entry) => entry === jobJson).length
						return { retryAfterMs: seenCount === 1 ? 60_000 : null }
					}),
			}).pipe(Layer.provideMerge(TestRunner.layer))

			return Effect.gen(function* () {
				const jobA = JSON.stringify({ kind: "sync-commits", branch: "main", page: 1 })
				const jobB = JSON.stringify({ kind: "sync-prs", branch: "main", page: 1 })
				// Both jobs share repo + branch + the exact same 10s slot; distinct hashes must prevent coalescing.
				yield* dispatchApiClusterTrigger({
					_tag: "VcsBackfill",
					provider: "github",
					orgId: ORG_1,
					externalInstallationId: "inst_1",
					externalRepoId: "repo_1",
					branch: "main",
					dueAt: 0,
					jobJson: jobA,
				})
				yield* dispatchApiClusterTrigger({
					_tag: "VcsBackfill",
					provider: "github",
					orgId: ORG_1,
					externalInstallationId: "inst_1",
					externalRepoId: "repo_1",
					branch: "main",
					dueAt: 0,
					jobJson: jobB,
				})
				yield* TestClock.adjust("1 second")
				assert.deepStrictEqual(attempts, [jobA, jobB])

				// Both reschedule into the same 10s window ~60s later and both must run their retry.
				yield* TestClock.adjust("65 seconds")
				assert.deepStrictEqual(attempts, [jobA, jobB, jobA, jobB])

				yield* TestClock.adjust("5 minutes")
				assert.lengthOf(attempts, 4)
			}).pipe(Effect.provide(layer))
		},
	)

	it.effect(
		"caps permanently failing VCS backfill jobs after max error retries and records exhaustion",
		() => {
			let attempts = 0
			const exhausted: Array<string> = []
			const layer = makeApiClusterLayers({
				runDeferredReview: () => Effect.succeed({ retryAfterMs: null }),
				runBackfillJob: () =>
					Effect.sync(() => {
						attempts = Num.increment(attempts)
						return { retryAfterMs: 60_000, retryReason: "error" as const }
					}),
				onBackfillExhausted: (jobJson) =>
					Effect.sync(() => {
						exhausted.push(jobJson)
					}),
			}).pipe(Layer.provideMerge(TestRunner.layer))

			return Effect.gen(function* () {
				const payload = JSON.stringify({ kind: "sync-commits", broken: true })
				yield* dispatchApiClusterTrigger({
					_tag: "VcsBackfill",
					provider: "github",
					orgId: ORG_1,
					externalInstallationId: "inst_1",
					externalRepoId: "repo_err",
					branch: "main",
					dueAt: 0,
					jobJson: payload,
				})
				yield* TestClock.adjust("1 second")
				for (let i = 0; i < 15; i = Num.increment(i)) {
					yield* TestClock.adjust("65 seconds")
				}
				// 1 initial attempt + 10 retries = 11 total, then stops and records terminal exhaustion.
				assert.strictEqual(attempts, 11)
				assert.deepStrictEqual(exhausted, [payload])
			}).pipe(Effect.provide(layer))
		},
	)
})
