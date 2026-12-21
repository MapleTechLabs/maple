import { assert, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Database, DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { IntegrationRetention, runIntegrationRetention } from "./IntegrationRetention"

it.effect("continues after each failed sweep without overlapping executions on the cron connection", () => {
	const calls: string[] = []
	const database = Layer.succeed(Database, {
		execute: () =>
			Effect.gen(function* () {
				calls.push("start")
				yield* Effect.yieldNow
				calls.push("end")
				return yield* new DatabaseError({ message: "sweep failed", cause: new Error("offline") })
			}),
	})
	return Effect.gen(function* () {
		yield* runIntegrationRetention
		assert.deepStrictEqual(calls, ["start", "end", "start", "end", "start", "end"])
	}).pipe(Effect.provide(IntegrationRetention.layer.pipe(Layer.provide(database))))
})
