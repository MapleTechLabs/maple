import { assert, describe, it } from "@effect/vitest"
import { Effect, Ref } from "effect"
import { logOncePerIsolate } from "./log-once"

describe("logOncePerIsolate", () => {
	it.effect("runs the log once per key", () =>
		Effect.gen(function* () {
			const lines = yield* Ref.make<ReadonlyArray<string>>([])
			const log = (line: string) => Ref.update(lines, (all) => [...all, line])
			yield* logOncePerIsolate("log-once-test/a", log("a"))
			yield* logOncePerIsolate("log-once-test/a", log("a again"))
			yield* logOncePerIsolate("log-once-test/b", log("b"))
			assert.deepStrictEqual(yield* Ref.get(lines), ["a", "b"])
		}),
	)
})
