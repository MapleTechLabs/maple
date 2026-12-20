import { expect, it } from "@effect/vitest"
import { DataSourceRateLimitedError, ExternalDataSourceId } from "@maple/domain/data-sources"
import { Effect, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { DataSourceCallBudget } from "./DataSourceDrivers"
import { makeSourceCaller } from "./source-caller"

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
