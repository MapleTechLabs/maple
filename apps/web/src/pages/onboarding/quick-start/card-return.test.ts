import { assert, it } from "@effect/vitest"
import { Array as Arr, Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import { cardReturnTicks } from "./messages"

it.effect("reads the customer every two seconds after a checkout, and gives up once after a minute", () =>
	Effect.gen(function* () {
		const seen: Array<string> = []
		const fiber = yield* cardReturnTicks.pipe(
			Stream.runForEach((message) => Effect.sync(() => seen.push(message._tag))),
			Effect.forkChild,
		)
		yield* TestClock.adjust("59 seconds")
		assert.isAtLeast(seen.length, 29)
		assert.notInclude(seen, "ElapsedCardWait")

		yield* TestClock.adjust("2 seconds")
		yield* Fiber.join(fiber)
		assert.lengthOf(
			Arr.filter(seen, (tag) => tag === "ElapsedCardWait"),
			1,
		)
		assert.strictEqual(seen.at(-1), "ElapsedCardWait")
	}),
)
