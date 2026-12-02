import { Effect, Option, Queue, Stream } from "effect"

// DOM event streams: a listener added when the stream's scope opens and removed when it closes.
// The mapper runs inside the browser's dispatch, so a `preventDefault()` there takes effect.

/** The event a `type` on `T` dispatches, from lib.dom's maps; `Event` for anything else. */
export type EventOf<T, K extends string> = T extends Document
	? K extends keyof DocumentEventMap
		? DocumentEventMap[K]
		: Event
	: T extends Window
		? K extends keyof WindowEventMap
			? WindowEventMap[K]
			: Event
		: T extends HTMLElement
			? K extends keyof HTMLElementEventMap
				? HTMLElementEventMap[K]
				: Event
			: Event

export type EventFilterMap<T extends EventTarget, K extends string, A> = Readonly<{
	/** A function resolves the target when the stream starts, not when it is built. */
	target: T | (() => T)
	type: K
	filterMapEvent: (event: EventOf<T, K>) => Option.Option<A>
	options?: AddEventListenerOptions
}>

type Listen<A> = Readonly<{
	target: EventTarget | (() => EventTarget)
	type: string
	filterMapEvent: (event: Event) => Option.Option<A>
	options?: AddEventListenerOptions
}>

const listen = <A>(config: Listen<A>): Stream.Stream<A> =>
	Stream.callback<A>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const target = typeof config.target === "function" ? config.target() : config.target
				const handleEvent = (event: Event) => {
					const output = config.filterMapEvent(event)
					if (Option.isSome(output)) Queue.offerUnsafe(queue, output.value)
				}
				target.addEventListener(config.type, handleEvent, config.options)
				return { target, handleEvent }
			}),
			({ target, handleEvent }) =>
				Effect.sync(() => target.removeEventListener(config.type, handleEvent, config.options)),
		).pipe(Effect.flatMap(() => Effect.never)),
	)

/** The dispatches of an event the mapper keeps (`Option.some`), mapped. */
export function eventsFilterMap<T extends EventTarget, K extends string, A>(
	config: EventFilterMap<T, K, A>,
): Stream.Stream<A>
export function eventsFilterMap<A>(config: Listen<A>): Stream.Stream<A> {
	return listen(config)
}

/** As `eventsFilterMap`, and every kept dispatch is `preventDefault()`ed (a non-passive listener). */
export function eventsFilterMapPreventDefault<T extends EventTarget, K extends string, A>(
	config: EventFilterMap<T, K, A>,
): Stream.Stream<A>
export function eventsFilterMapPreventDefault<A>(config: Listen<A>): Stream.Stream<A> {
	return listen({
		...config,
		options: { ...config.options, passive: false },
		filterMapEvent: (event) => {
			const output = config.filterMapEvent(event)
			if (Option.isSome(output)) event.preventDefault()
			return output
		},
	})
}
