import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Fiber, Ref } from "effect"
import { TestClock } from "effect/testing"
import { makeWarehouseExecutor } from "./executor"
import { WarehouseDriverError } from "./driver-error"
import type { WarehouseExecutorDeps } from "./ports"
import { tenant, tinybirdConfig, compiled, untaggedCompiled } from "./executor-test-support"
import { retryRead } from "./retry-policy"
import { mapWarehouseError } from "./errors"

describe("transient read retries", () => {
	const attemptsUntilFailure = (message: string) =>
		Effect.gen(function* () {
			let attempts = 0
			const error = mapWarehouseError(
				"test",
				new WarehouseDriverError({ status: 429, reason: "server", message }),
			)
			const read = Effect.suspend(() => {
				attempts++
				return Effect.fail(error)
			})
			const fiber = yield* Effect.forkChild(Effect.flip(retryRead(read, "test", 1000)))
			yield* TestClock.adjust("1 second")
			assert.strictEqual(yield* Fiber.join(fiber), error)
			return attempts
		})
	it.effect("does not retry a 429 that names a plan limit", () =>
		Effect.gen(function* () {
			const daily = yield* attemptsUntilFailure(
				"HTTP status 429: Organization daily request limit exceeded (1000/day)",
			)
			assert.strictEqual(daily, 1)
		}),
	)

	it.effect("still retries a 429 that is a plain rate limit", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* attemptsUntilFailure("HTTP status 429: Too many requests"), 3)
			assert.strictEqual(yield* attemptsUntilFailure("HTTP status 429: vCPU usage limit exceeded"), 3)
			assert.strictEqual(yield* attemptsUntilFailure("HTTP status 429: vCPU quota exceeded"), 3)
		}),
	)
})

const makeHangingDeps = (counter = { count: 0 }): WarehouseExecutorDeps => ({
	createClient: () =>
		Effect.succeed({
			sql: () =>
				Effect.suspend(() => {
					counter.count += 1
					return Effect.never
				}),
			insert: () => Effect.void,
		}),
	resolveRoute: () =>
		Effect.succeed({
			source: "managed" as const,
			config: tinybirdConfig,
			clientCacheKey: "read:managed",
		}),
})

describe("makeWarehouseExecutor client timeout", () => {
	it.effect("bounds a hung managed query at the profile budget and fails non-transiently", () =>
		Effect.gen(function* () {
			const executor = makeWarehouseExecutor(makeHangingDeps())
			const outcome = yield* Ref.make("pending")
			// discovery profile ⇒ 5s server budget + 5s buffer = 10s client budget.
			yield* Effect.forkChild(
				executor.compiledQuery(tenant, compiled, { profile: "discovery", context: "test" }).pipe(
					Effect.matchEffect({
						onFailure: (error) => Ref.set(outcome, error._tag),
						onSuccess: () => Ref.set(outcome, "success"),
					}),
				),
			)
			// Before the budget: still pending (not cut off early).
			yield* TestClock.adjust(Duration.seconds(9))
			assert.strictEqual(yield* Ref.get(outcome), "pending")
			// Past the budget: the timeout fires as a non-transient WarehouseQueryError
			// (so it is NOT fed back into the retry loop).
			yield* TestClock.adjust(Duration.seconds(2))
			assert.strictEqual(yield* Ref.get(outcome), "@maple/http/errors/WarehouseQueryError")
		}),
	)

	it.effect("attempts a timed-out query exactly once — the timeout is not retried", () =>
		Effect.gen(function* () {
			const counter = { count: 0 }
			const executor = makeWarehouseExecutor(makeHangingDeps(counter))
			const outcome = yield* Ref.make("pending")
			yield* Effect.forkChild(
				executor.compiledQuery(tenant, compiled, { profile: "discovery", context: "test" }).pipe(
					Effect.matchEffect({
						onFailure: (error) => Ref.set(outcome, error._tag),
						onSuccess: () => Ref.set(outcome, "success"),
					}),
				),
			)
			// Advance past the 10s discovery budget AND past the transient-retry backoff
			// window (100ms → 200ms). A transient error would drive a second `sql` call;
			// the non-transient timeout must not — so exactly one attempt is made.
			yield* TestClock.adjust(Duration.seconds(11))
			assert.strictEqual(yield* Ref.get(outcome), "@maple/http/errors/WarehouseQueryError")
			assert.strictEqual(counter.count, 1)
		}),
	)

	it.effect("does NOT client-timeout an explicitly unbounded query", () =>
		Effect.gen(function* () {
			const executor = makeWarehouseExecutor(makeHangingDeps())
			const outcome = yield* Ref.make("pending")
			yield* Effect.forkChild(
				executor.compiledQuery(tenant, compiled, { profile: "unbounded", context: "test" }).pipe(
					Effect.matchEffect({
						onFailure: (error) => Ref.set(outcome, error._tag),
						onSuccess: () => Ref.set(outcome, "success"),
					}),
				),
			)
			// Well past the 30s hard cap: `unbounded` opts out of the client timeout,
			// so the query is never cut off (it only rides the ambient Worker limit).
			yield* TestClock.adjust(Duration.seconds(60))
			assert.strictEqual(yield* Ref.get(outcome), "pending")
		}),
	)

	it.effect("lets a healthy retry keep its full per-attempt budget within the schedule deadline", () =>
		Effect.gen(function* () {
			let attempts = 0
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Effect.suspend(() => {
								attempts += 1
								// Attempt 1 takes 6s and fails transiently; attempt 2 takes 6s and succeeds.
								// With discovery's 10s attempt budget, the full retry deadline is 31s (3×10s + 1s),
								// so the healthy retry is never cut short at 11s.
								return Effect.sleep(Duration.seconds(6)).pipe(
									Effect.andThen(
										attempts === 1
											? Effect.fail(
													new WarehouseDriverError({
														reason: "server",
														status: 503,
														message: "upstream overloaded",
													}),
												)
											: Effect.succeed({ data: [{ c: 1 }] }),
									),
								)
							}),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "managed" as const,
						config: tinybirdConfig,
						clientCacheKey: "read:managed",
					}),
			})
			const outcome = yield* Ref.make("pending")
			yield* Effect.forkChild(
				executor
					.compiledQuery(tenant, untaggedCompiled, { profile: "discovery", context: "test" })
					.pipe(
						Effect.matchEffect({
							onFailure: (error) => Ref.set(outcome, error._tag),
							onSuccess: () => Ref.set(outcome, "success"),
						}),
					),
			)
			// At 10s: attempt 1 failed at 6s, retry backoff finished at 6.1s, attempt 2 is mid-flight.
			yield* TestClock.adjust(Duration.seconds(10))
			assert.strictEqual(yield* Ref.get(outcome), "pending")
			assert.strictEqual(attempts, 2)
			// At 13s: attempt 2 completes cleanly instead of being aborted early.
			yield* TestClock.adjust(Duration.seconds(3))
			assert.strictEqual(yield* Ref.get(outcome), "success")
			assert.strictEqual(attempts, 2)
		}),
	)
})
