import { runAfterResponse } from "@maple/backend/platform/after-response"
import { Deferred, Effect, Layer } from "effect"
import { assert, describe, it } from "vitest"
import { AfterTurnLive } from "./after-turn"

describe("AfterTurnLive", () => {
	it("runs deferred work off the caller's path and drains it before the turn closes", async () => {
		const finished: Array<string> = []
		await Effect.runPromise(
			Effect.gen(function* () {
				const gate = yield* Deferred.make<void>()
				yield* Effect.scoped(
					Effect.gen(function* () {
						const context = yield* Layer.build(AfterTurnLive)
						yield* runAfterResponse(
							Deferred.await(gate).pipe(
								Effect.andThen(Effect.sync(() => finished.push("audit"))),
							),
						).pipe(Effect.provideContext(context))
						// The caller went on while the work waits.
						assert.deepStrictEqual(finished, [])
						yield* Deferred.succeed(gate, undefined)
					}),
				)
				// Closing the scope waited for it.
				assert.deepStrictEqual(finished, ["audit"])
			}),
		)
	})
})
