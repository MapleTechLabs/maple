// `domEvents` decides inside the dispatch: a cancel there is seen by the code that dispatched,
// while the same cancel in a stage after `Stream.fromEventListener` lands after the dispatch ends.
import { Deferred, Effect, Fiber, Option, Queue, Stream } from "effect"
import { describe, expect, it } from "vitest"
import { domEffects, domEvents } from "./dom-events"

/** An `EventTarget` that resolves `ready` once a listener is attached and counts the attached ones. */
class WatchedTarget extends EventTarget {
	listeners = 0
	constructor(readonly ready: Deferred.Deferred<void>) {
		super()
	}
	override addEventListener(...args: Parameters<EventTarget["addEventListener"]>) {
		super.addEventListener(...args)
		this.listeners += 1
		Deferred.doneUnsafe(this.ready, Effect.void)
	}
	override removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>) {
		super.removeEventListener(...args)
		this.listeners -= 1
	}
}

const cancelable = (type: string) => new Event(type, { cancelable: true, bubbles: true })

/** Subscribes `make(target)`, waits for its listener, then runs `body` with what it emitted so far. */
const withSubscribed = <A, B>(
	make: (target: WatchedTarget) => Stream.Stream<A>,
	body: (target: WatchedTarget, emitted: Queue.Queue<A>) => Effect.Effect<B>,
) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const ready = yield* Deferred.make<void>()
				const target = new WatchedTarget(ready)
				const emitted = yield* Queue.unbounded<A>()
				const fiber = yield* Effect.forkScoped(
					Stream.runForEach(make(target), (value) => Queue.offer(emitted, value)),
				)
				yield* Deferred.await(ready)
				const result = yield* body(target, emitted)
				yield* Fiber.interrupt(fiber)
				return { result, target }
			}),
		),
	)

describe("domEvents", () => {
	it("a preventDefault in pick is seen by the dispatcher", async () => {
		const { result } = await withSubscribed(
			(target) =>
				domEvents(
					() => target,
					"click",
					(event: Event) => {
						event.preventDefault()
						return Option.some("picked")
					},
				),
			(target, emitted) =>
				Effect.gen(function* () {
					const event = cancelable("click")
					const notCancelled = target.dispatchEvent(event)
					return {
						notCancelled,
						defaultPrevented: event.defaultPrevented,
						first: yield* Queue.take(emitted),
					}
				}),
		)
		expect(result).toEqual({ notCancelled: false, defaultPrevented: true, first: "picked" })
	})

	it("the same cancel in a stage after fromEventListener comes after the dispatch", async () => {
		const { result } = await withSubscribed(
			(target) =>
				Stream.fromEventListener<Event>(target, "click").pipe(
					Stream.map((event) => {
						event.preventDefault()
						return "late"
					}),
				),
			(target, emitted) =>
				Effect.gen(function* () {
					const event = cancelable("click")
					const notCancelled = target.dispatchEvent(event)
					const afterDispatch = event.defaultPrevented
					return { notCancelled, afterDispatch, first: yield* Queue.take(emitted) }
				}),
		)
		expect(result).toEqual({ notCancelled: true, afterDispatch: false, first: "late" })
	})

	it("emits only what pick keeps, and leaves the rest uncancelled", async () => {
		const { result } = await withSubscribed(
			(target) =>
				domEvents(
					() => target,
					"keydown",
					(event: Event) => {
						if (event.type !== "keydown" || !event.cancelable) return Option.none()
						event.preventDefault()
						return Option.some(event.cancelable)
					},
				),
			(target, emitted) =>
				Effect.gen(function* () {
					const plain = new Event("keydown")
					target.dispatchEvent(plain)
					const kept = cancelable("keydown")
					const keptResult = target.dispatchEvent(kept)
					const first = yield* Queue.take(emitted)
					yield* Effect.yieldNow
					return { keptResult, all: [first, ...(yield* Queue.clear(emitted))] }
				}),
		)
		expect(result).toEqual({ keptResult: false, all: [true] })
	})

	it("stopPropagation in a capture pick keeps the event from the target's own listener", async () => {
		const { result } = await withSubscribed(
			(target) =>
				domEvents(
					() => target,
					"click",
					(event: Event) => {
						event.stopImmediatePropagation()
						return Option.some("captured")
					},
					{ capture: true },
				),
			(target) =>
				Effect.sync(() => {
					const heard: Array<string> = []
					target.addEventListener("click", () => heard.push("bubble"))
					target.dispatchEvent(cancelable("click"))
					return heard
				}),
		)
		expect(result).toEqual([])
	})

	it("removes its listener when the stream ends", async () => {
		const { target } = await withSubscribed(
			(target) =>
				domEffects(
					() => target,
					"beforeunload",
					(event: Event) => event.preventDefault(),
				),
			(target) => Effect.sync(() => target.dispatchEvent(cancelable("beforeunload"))),
		)
		expect(target.listeners).toBe(0)
	})

	it("domEffects cancels during the dispatch and emits nothing", async () => {
		const { result } = await withSubscribed(
			(target) =>
				domEffects(
					() => target,
					"beforeunload",
					(event: Event) => event.preventDefault(),
				),
			(target, emitted) =>
				Effect.gen(function* () {
					const notCancelled = target.dispatchEvent(cancelable("beforeunload"))
					yield* Effect.yieldNow
					return { notCancelled, all: yield* Queue.clear(emitted) }
				}),
		)
		expect(result).toEqual({ notCancelled: false, all: [] })
	})
})
