/**
 * Intent preload, TanStack's `defaultPreload: "intent"`: a link hovered or focused for
 * `PRELOAD_DELAY_MS` (touched: at once) runs its route's page preload. The reads go through the
 * `ReadCache`, so the page that opens joins or reuses them; unused ones are released after a hold.
 */
import { Array as Arr, Duration, Effect, Option, Result, Schema, Stream, Struct } from "effect"
import { ReadCache } from "../../data/read-cache"
import type { Resources } from "../../platform/resources"
import type { NativePreload } from "../queries/define"

/** TanStack's `defaultPreloadDelay`. */
export const PRELOAD_DELAY_MS = 50
/** An unused preload is released after this. */
export const PRELOAD_HOLD_MS = 30_000

/** Links under the pointer or focus, by href, with the version their delay timer carries. */
export const PreloadState = Schema.Struct({
	intents: Schema.Record(Schema.String, Schema.Number),
	version: Schema.Number,
})
export type PreloadState = typeof PreloadState.Type

export const initPreload = (): PreloadState => ({ intents: {}, version: 0 })

/** One timer per link; a second hover or focus of the same link waits on it. */
export const intended = (model: PreloadState, href: string): Option.Option<PreloadState> =>
	model.intents[href] !== undefined
		? Option.none()
		: Option.some({
				version: model.version + 1,
				intents: { ...model.intents, [href]: model.version + 1 },
			})

/** Cancels the timer on mouse leave or blur. */
export const ended = (model: PreloadState, href: string): PreloadState =>
	model.intents[href] === undefined ? model : { ...model, intents: Struct.omit(model.intents, [href]) }

/** The delay elapsed: `Some` when the link is still intended (its timer was not cancelled). */
export const elapsed = (model: PreloadState, href: string, version: number): Option.Option<PreloadState> =>
	model.intents[href] === version ? Option.some(ended(model, href)) : Option.none()

/** Runs a route's preloads, holds their reads, then releases what nothing read in the meantime. */
export const runPreloads = (preloads: ReadonlyArray<NativePreload<Resources>>) =>
	Effect.gen(function* () {
		yield* Effect.forEach(preloads, (preload) => preload.run, { concurrency: "unbounded", discard: true })
		yield* Effect.sleep(Duration.millis(PRELOAD_HOLD_MS))
		yield* (yield* ReadCache).release(Arr.map(preloads, (preload) => preload.key))
	})

export type LinkIntent =
	| { readonly _tag: "Intended"; readonly href: string; readonly isImmediate: boolean }
	| { readonly _tag: "Ended"; readonly href: string }

/** A link a router `<Link>` would preload: same origin, same tab, not a download. */
const internalLink = (target: EventTarget | null): Option.Option<HTMLAnchorElement> =>
	target instanceof Element
		? Option.filter(
				Option.fromNullishOr(target.closest("a")),
				(link) =>
					link.href !== "" &&
					(link.target === "" || link.target === "_self") &&
					!link.hasAttribute("download") &&
					new URL(link.href).origin === window.location.origin,
			)
		: Option.none()

const isInside = (link: Element, node: EventTarget | null) => node instanceof Node && link.contains(node)

const intent = (href: string, isImmediate: boolean): LinkIntent => ({ _tag: "Intended", href, isImmediate })
const end = (href: string): LinkIntent => ({ _tag: "Ended", href })

type Position = Readonly<{ x: number; y: number }>
type PointerSample = Readonly<{ x: number; y: number; href: string | null }>

/**
 * `onMouseEnter` needs a pointer that moved onto the link: one appearing under a resting pointer
 * (an overlay unmounting) gets a `mouseover` at the last position, which does not count.
 */
export const isPointerEntry = (last: Option.Option<Position>, x: number, y: number): boolean =>
	!Option.exists(last, (position) => position.x === x && position.y === y)

const fromDocument = <E extends Event>(type: string, f: (event: E) => Option.Option<LinkIntent>) =>
	Stream.filterMap(
		Stream.suspend(() => Stream.fromEventListener<E>(document, type)),
		(event) => Result.fromOption(f(event), () => undefined),
	)

const pointerEntries: Stream.Stream<LinkIntent> = Stream.merge(
	Stream.map(
		Stream.suspend(() => Stream.fromEventListener<MouseEvent>(document, "mousemove")),
		(event): PointerSample => ({ x: event.clientX, y: event.clientY, href: null }),
	),
	Stream.filterMap(
		Stream.suspend(() => Stream.fromEventListener<MouseEvent>(document, "mouseover")),
		(event) =>
			Result.fromOption(
				Option.map(
					Option.filter(internalLink(event.target), (link) => !isInside(link, event.relatedTarget)),
					(link): PointerSample => ({ x: event.clientX, y: event.clientY, href: link.href }),
				),
				() => undefined,
			),
	),
).pipe(
	Stream.mapAccum(
		() => Option.none<Position>(),
		(last, sample): readonly [Option.Option<Position>, ReadonlyArray<LinkIntent>] => [
			Option.some({ x: sample.x, y: sample.y }),
			sample.href !== null && isPointerEntry(last, sample.x, sample.y)
				? [intent(sample.href, false)]
				: [],
		],
	),
)

/** `onMouseEnter`/`onFocus` start a link's timer, `onMouseLeave`/`onBlur` cancel it, `onTouchStart` preloads now. */
export const linkIntents: Stream.Stream<LinkIntent> = Stream.mergeAll(
	[
		pointerEntries,
		fromDocument<MouseEvent>("mouseout", (event) =>
			Option.map(
				Option.filter(internalLink(event.target), (link) => !isInside(link, event.relatedTarget)),
				(link) => end(link.href),
			),
		),
		fromDocument<FocusEvent>("focusin", (event) =>
			Option.map(internalLink(event.target), (link) => intent(link.href, false)),
		),
		fromDocument<FocusEvent>("focusout", (event) =>
			Option.map(internalLink(event.target), (link) => end(link.href)),
		),
		fromDocument<TouchEvent>("touchstart", (event) =>
			Option.map(internalLink(event.target), (link) => intent(link.href, true)),
		),
	],
	{ concurrency: "unbounded" },
)
