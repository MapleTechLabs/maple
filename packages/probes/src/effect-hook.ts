import { Clock, Effect, Fiber } from "effect"
import { hooks, type SpanReader } from "./runtime.ts"

// Effect's tracer is fiber-local. Never fall back to an ambient HTTP span.
export const effectSpan: SpanReader = (expectedName) => {
	const fiber = Fiber.getCurrent()
	const span = fiber?.cache.span
	if (
		!fiber?.cache.tracerEnabled ||
		span?._tag !== "Span" ||
		!span.sampled ||
		(expectedName !== undefined && span.name !== expectedName) ||
		span.status._tag !== "Started"
	)
		return
	const clock = fiber.getRef(Clock.Clock)
	return {
		addEvent(name, attributes) {
			if (span.status._tag === "Started") span.event(name, clock.currentTimeNanosUnsafe(), attributes)
		},
	}
}

// Effect.fn passes the suspended body and the original arguments to its
// pipeline. Read the slot on each execution, including retries of a saved Effect.
export function captureEffect(slot: number, offsets: readonly number[]) {
	return <A, E, R>(body: Effect.Effect<A, E, R>, ...args: readonly unknown[]) =>
		Effect.suspend(() => {
			const end = hooks[slot]?.(...offsets.map((offset) => args[offset]))
			return end ? Effect.ensuring(body, Effect.sync(end)) : body
		})
}
