import { Array as Arr, Effect, Fiber, Option, Stream } from "effect"
import { describe, expect, test } from "vitest"
import { eventsFilterMap, eventsFilterMapPreventDefault } from "./dom-events"

const ping = (target: EventTarget, name: string) => {
	const event = new Event(name, { cancelable: true })
	target.dispatchEvent(event)
	return event
}

/** Runs `stream` for two kept events while `act` dispatches on `target`; the kept values. */
const collect = <A>(stream: Stream.Stream<A>, act: () => void) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const fiber = yield* Effect.forkScoped(Stream.runCollect(Stream.take(stream, 2)))
				yield* Effect.yieldNow
				act()
				return yield* Fiber.join(fiber)
			}),
		),
	)

describe("DOM event streams", () => {
	test("keeps the dispatches the mapper keeps, in order, and leaves the others alone", async () => {
		const target = new EventTarget()
		const seen: Array<boolean> = []
		const values = await collect(
			eventsFilterMap({
				target,
				type: "ping",
				filterMapEvent: (event) => (event.cancelable ? Option.some(event.type) : Option.none()),
			}),
			() => {
				target.dispatchEvent(new Event("ping"))
				seen.push(ping(target, "ping").defaultPrevented)
				ping(target, "other")
				ping(target, "ping")
			},
		)
		expect(values).toEqual(["ping", "ping"])
		expect(seen).toEqual([false])
	})

	test("the preventing variant cancels only the kept dispatches", async () => {
		const target = new EventTarget()
		let count = 0
		const prevented: Array<boolean> = []
		await collect(
			eventsFilterMapPreventDefault({
				target: () => target,
				type: "ping",
				filterMapEvent: () => (++count % 2 === 0 ? Option.some(count) : Option.none()),
			}),
			() => {
				for (const _ of [1, 2, 3, 4]) prevented.push(ping(target, "ping").defaultPrevented)
			},
		)
		expect(prevented).toEqual([false, true, false, true])
	})

	test("the listener goes when the stream's scope closes", async () => {
		const target = new EventTarget()
		let calls = 0
		await collect(
			eventsFilterMap({
				target,
				type: "ping",
				filterMapEvent: () => {
					calls++
					return Option.some(calls)
				},
			}),
			() => {
				ping(target, "ping")
				ping(target, "ping")
			},
		)
		ping(target, "ping")
		expect(calls).toBe(2)
	})

	test("a cancel in the mapper is seen by the code that dispatched", async () => {
		const target = new EventTarget()
		const results: Array<boolean> = []
		await collect(
			eventsFilterMap({
				target,
				type: "click",
				filterMapEvent: (event) => {
					event.preventDefault()
					return Option.some(event.type)
				},
			}),
			() => {
				results.push(target.dispatchEvent(new Event("click", { cancelable: true })))
				results.push(target.dispatchEvent(new Event("click", { cancelable: true })))
			},
		)
		expect(results).toEqual([false, false])
	})

	test("the same cancel in a stage after Stream.fromEventListener comes after the dispatch", async () => {
		const target = new EventTarget()
		const results: Array<boolean> = []
		const events: Array<Event> = []
		await collect(
			Stream.fromEventListener<Event>(target, "click").pipe(
				Stream.map((event) => {
					// oxlint-disable-next-line maple/no-late-event-cancel -- the late form this test proves wrong
					event.preventDefault()
					return event.type
				}),
			),
			() => {
				const event = new Event("click", { cancelable: true })
				events.push(event, new Event("click", { cancelable: true }))
				results.push(target.dispatchEvent(event))
				results.push(event.defaultPrevented)
				target.dispatchEvent(events[1] ?? event)
			},
		)
		// The dispatch reported "not cancelled"; the cancel landed later, once the consumer ran.
		expect(results).toEqual([true, false])
		expect(Arr.map(events, (event) => event.defaultPrevented)).toEqual([true, true])
	})

	test("a capture-phase stopImmediatePropagation keeps the event from later listeners", async () => {
		const target = new EventTarget()
		const heard: Array<string> = []
		await collect(
			eventsFilterMap({
				target,
				type: "click",
				options: { capture: true },
				filterMapEvent: (event) => {
					event.stopImmediatePropagation()
					return Option.some(event.type)
				},
			}),
			() => {
				target.addEventListener("click", () => heard.push("after"))
				ping(target, "click")
				ping(target, "click")
			},
		)
		expect(heard).toEqual([])
	})
})
