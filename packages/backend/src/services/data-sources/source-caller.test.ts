import { expect, it } from "@effect/vitest"
import { DataSourceRateLimitedError, ExternalDataSourceId } from "@maple/domain/data-sources"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { DataSourceCallBudget } from "./DataSourceDrivers"
import { MAX_COOLDOWN_SECONDS, makeSourceCaller } from "./source-caller"

it.effect("a later response cannot shorten a source's wait or block an unrelated source", () =>
	Effect.gen(function* () {
		const call = makeSourceCaller(yield* HttpClient.HttpClient, yield* DataSourceCallBudget)
		const source = {
			id: Schema.decodeSync(ExternalDataSourceId)("20000000-0000-4000-8000-000000000001"),
			config: { _tag: "clerk", instance: "development" },
		} as const
		const other = {
			...source,
			id: Schema.decodeSync(ExternalDataSourceId)("20000000-0000-4000-8000-000000000002"),
		}
		// Both calls already spent their budget before either response arrived.
		const respond = (seconds: number) =>
			call(source, () =>
				Effect.fail(new DataSourceRateLimitedError({ message: "429", retryAfterSeconds: seconds })),
			)
		yield* Effect.flip(respond(30))
		yield* TestClock.adjust("1 second")
		yield* Effect.flip(respond(2))
		yield* TestClock.adjust("3 seconds")
		yield* call(other, (context) => context.spend(1))
		const check = call(source, (context) => context.spend(1))
		expect(yield* Effect.flip(check)).toMatchObject({ limitedBy: "maple", retryAfterSeconds: 26 })
		yield* TestClock.adjust("26 seconds")
		yield* check
	}).pipe(Effect.provide(Layer.merge(DataSourceCallBudget.unlimited, FetchHttpClient.layer))),
)

it.effect(
	"clamps upstream Retry-After to MAX_COOLDOWN_SECONDS and ignores non-positive or non-finite values",
	() =>
		Effect.gen(function* () {
			const call = makeSourceCaller(yield* HttpClient.HttpClient, yield* DataSourceCallBudget)
			const source = {
				id: Schema.decodeSync(ExternalDataSourceId)("20000000-0000-4000-8000-000000000003"),
				config: { _tag: "clerk", instance: "development" },
			} as const
			const failWith = (retryAfterSeconds: number) =>
				Effect.flip(
					call(source, () =>
						Effect.fail(new DataSourceRateLimitedError({ message: "429", retryAfterSeconds })),
					),
				)
			const probe = call(source, (context) => context.spend(1))

			// Invalid / non-positive values do not install a cooldown.
			for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
				yield* failWith(bad)
				yield* probe
			}

			// Huge upstream Retry-After is capped at MAX_COOLDOWN_SECONDS.
			yield* failWith(86_400)
			expect(yield* Effect.flip(probe)).toMatchObject({
				limitedBy: "maple",
				retryAfterSeconds: MAX_COOLDOWN_SECONDS,
			})
			yield* TestClock.adjust(`${MAX_COOLDOWN_SECONDS} seconds`)
			yield* probe
		}).pipe(Effect.provide(Layer.merge(DataSourceCallBudget.unlimited, FetchHttpClient.layer))),
)

it.effect("clearCooldown lifts the wait for one source without affecting another", () =>
	Effect.gen(function* () {
		const call = makeSourceCaller(yield* HttpClient.HttpClient, yield* DataSourceCallBudget)
		const sourceA = {
			id: Schema.decodeSync(ExternalDataSourceId)("20000000-0000-4000-8000-000000000004"),
			config: { _tag: "clerk", instance: "development" },
		} as const
		const sourceB = {
			...sourceA,
			id: Schema.decodeSync(ExternalDataSourceId)("20000000-0000-4000-8000-000000000005"),
		}
		const rateLimit = (source: typeof sourceA) =>
			Effect.flip(
				call(source, () =>
					Effect.fail(new DataSourceRateLimitedError({ message: "429", retryAfterSeconds: 120 })),
				),
			)

		yield* rateLimit(sourceA)
		yield* rateLimit(sourceB)
		call.clearCooldown(sourceA.id)

		// sourceA can run immediately; sourceB remains in cooldown.
		yield* call(sourceA, (context) => context.spend(1))
		expect(yield* Effect.flip(call(sourceB, (context) => context.spend(1)))).toMatchObject({
			limitedBy: "maple",
			retryAfterSeconds: 120,
		})
	}).pipe(Effect.provide(Layer.merge(DataSourceCallBudget.unlimited, FetchHttpClient.layer))),
)

it.effect("clearCooldown prevents an in-flight 429 from reinstating the cooldown", () =>
	Effect.gen(function* () {
		const call = makeSourceCaller(yield* HttpClient.HttpClient, yield* DataSourceCallBudget)
		const source = {
			id: Schema.decodeSync(ExternalDataSourceId)("20000000-0000-4000-8000-000000000006"),
			config: { _tag: "clerk", instance: "development" },
		} as const
		const started = yield* Deferred.make<void>()
		const release = yield* Deferred.make<void>()

		// Start an old-connection call and pause it mid-flight before it returns 429.
		const inflight = yield* Effect.forkChild(
			Effect.flip(
				call(source, (context) =>
					context.spend(1).pipe(
						Effect.andThen(Deferred.succeed(started, undefined)),
						Effect.andThen(Deferred.await(release)),
						Effect.andThen(
							Effect.fail(
								new DataSourceRateLimitedError({
									message: "429",
									retryAfterSeconds: 120,
								}),
							),
						),
					),
				),
			),
		)
		yield* Deferred.await(started)

		// Source is reconnected/cleared while the old request is still in flight.
		call.clearCooldown(source.id)

		// The stale in-flight call finishes with 429; it must NOT reinstate the cooldown.
		yield* Deferred.succeed(release, undefined)
		yield* Fiber.join(inflight)

		// A fresh call on the replacement connection proceeds immediately.
		yield* call(source, (context) => context.spend(1))

		// A new 429 started after clearCooldown still installs a cooldown normally.
		yield* Effect.flip(
			call(source, () =>
				Effect.fail(new DataSourceRateLimitedError({ message: "429", retryAfterSeconds: 45 })),
			),
		)
		expect(yield* Effect.flip(call(source, (context) => context.spend(1)))).toMatchObject({
			limitedBy: "maple",
			retryAfterSeconds: 45,
		})
	}).pipe(Effect.provide(Layer.merge(DataSourceCallBudget.unlimited, FetchHttpClient.layer))),
)
