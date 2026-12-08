import { describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import { expect } from "vitest"
import { grace } from "./connect-window"

describe("connect popup grace", () => {
	it.effect("Cloudflare keeps polling every 3 s after its popup closes, until its 15 s grace ends", () =>
		Effect.gen(function* () {
			const fiber = yield* Stream.runCollect(
				Stream.takeUntil(
					grace({ provider: "cloudflare", attempt: 1 }),
					(event) => event._tag === "GraceEnded",
				),
			).pipe(Effect.forkChild)
			yield* TestClock.adjust("16 seconds")
			const events = yield* Fiber.join(fiber)
			expect(Arr.map(events, (event) => event._tag)).toEqual([
				// At 3, 6, 9 and 12 s; the grace ends at 15 s, ahead of that tick.
				"Polled",
				"Polled",
				"Polled",
				"Polled",
				"GraceEnded",
			])
		}),
	)

	it.effect("a provider that does not poll only waits out its grace", () =>
		Effect.gen(function* () {
			const fiber = yield* Stream.runCollect(
				Stream.takeUntil(
					grace({ provider: "github", attempt: 1 }),
					(event) => event._tag === "GraceEnded",
				),
			).pipe(Effect.forkChild)
			yield* TestClock.adjust("11 seconds")
			expect(Arr.map(yield* Fiber.join(fiber), (event) => event._tag)).toEqual(["GraceEnded"])
		}),
	)
})
