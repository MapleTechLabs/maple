/**
 * DOM event streams whose decision runs inside the browser's dispatch.
 *
 * `Stream.fromEventListener` only queues each event: every stage after it (`map`, `filterMap`,
 * `tap`, ...) runs once the dispatch has finished, so `preventDefault()`, `stopPropagation()` and
 * a `defaultPrevented` read there are too late (the link already navigated, the browser's Save
 * dialog already opened). `domEvents` runs `pick` synchronously in the listener instead: it may
 * cancel the event, and it returns the message to emit, if any.
 */
import { Effect, Option, Queue, Stream } from "effect"

/** A target whose listener receives `E`; `window`, `document`, any element or `EventTarget`. */
export interface DomEventTarget<E> {
	addEventListener(type: string, listener: (event: E) => void, options?: DomEventOptions): void
	removeEventListener(type: string, listener: (event: E) => void, options?: DomEventOptions): void
}

export interface DomEventOptions {
	readonly capture?: boolean
	/** A passive listener cannot cancel: `preventDefault()` in `pick` is then ignored. */
	readonly passive?: boolean
}

/**
 * The events of `type` on `target()` that `pick` keeps. `target` is read on subscribe, so a
 * module that declares the stream needs no DOM. `pick` runs during the dispatch: cancel the event
 * there, never in a later stage.
 */
export const domEvents = <E, A>(
	target: () => DomEventTarget<E>,
	type: string,
	pick: (event: E) => Option.Option<A>,
	options?: DomEventOptions,
): Stream.Stream<A> =>
	Stream.suspend(() => {
		const source = target()
		return Stream.callback<A>((queue) => {
			const listener = (event: E) => {
				const picked = pick(event)
				if (Option.isSome(picked)) Queue.offerUnsafe(queue, picked.value)
			}
			return Effect.acquireRelease(
				Effect.sync(() => source.addEventListener(type, listener, options)),
				() => Effect.sync(() => source.removeEventListener(type, listener, options)),
			)
		})
	})

/** Runs `effect` on each event during its dispatch and emits nothing, such as an unload prompt. */
export const domEffects = <E>(
	target: () => DomEventTarget<E>,
	type: string,
	effect: (event: E) => void,
	options?: DomEventOptions,
): Stream.Stream<never> =>
	domEvents<E, never>(
		target,
		type,
		(event) => {
			effect(event)
			return Option.none()
		},
		options,
	)
