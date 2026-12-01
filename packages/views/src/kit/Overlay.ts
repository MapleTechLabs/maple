// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Array as Arr, Effect, Stream } from "effect"
import { SR_ONLY_STYLE } from "../ui/overlay/transition"
import { styleText } from "./style-text"

// What every overlay of the kit shares (Effect UI): Base UI's transition attributes, the focus
// guards, and the enter and exit waits an overlay's Mount runs on its popup.

/**
 * Where an overlay is in its transition. `open` is what was asked for, `isShowing` what has
 * painted: open and not yet shown is the entry frame, shown and no longer open is the exit.
 */
export type Presence = Readonly<{ open: boolean; isShowing: boolean }>

/** Drawn while open or while its exit transition runs. */
export const isMounted = ({ open, isShowing }: Presence): boolean => open || isShowing

/** Base UI's `data-open` / `data-closed`, `data-starting-style` and `data-ending-style`. */
export const stateAttrs = ({ open, isShowing }: Presence): Readonly<Record<string, string | undefined>> => ({
	"data-open": open ? "" : undefined,
	"data-closed": open ? undefined : "",
	"data-starting-style": open && !isShowing ? "" : undefined,
	"data-ending-style": !open && isShowing ? "" : undefined,
})

/** Base UI's `FocusGuard`: a visually hidden tabbable span that wraps focus at a popup's edges. */
export const FocusGuard = <M>(h: Html.H<M>, type: "inside" | "outside" | undefined) =>
	h.span.attrs({
		"aria-hidden": "true",
		"data-base-ui-focus-guard": "",
		"data-type": type,
		style: styleText(SR_ONLY_STYLE),
		tabindex: "0",
	})

/** What an overlay's Mount reports about its transition. */
export type PresenceEvent = Readonly<{ _tag: "Entered" }> | Readonly<{ _tag: "Exited" }>

const entered = (): PresenceEvent => ({ _tag: "Entered" })
const exited = (): PresenceEvent => ({ _tag: "Exited" })

const nextFrame: Effect.Effect<void> = Effect.callback<void>((resume) => {
	const handle = requestAnimationFrame(() => resume(Effect.void))
	return Effect.sync(() => cancelAnimationFrame(handle))
})

/** Two frames: the entry frame's `data-starting-style` paints before it is lifted. */
const paint = Effect.andThen(nextFrame, nextFrame)

const isFinite = (animation: Animation): boolean => {
	const end = animation.effect?.getComputedTiming().endTime
	return typeof end === "number" && Number.isFinite(end)
}

/** The popup's running transitions and animations end (a cancelled one is looked for again). */
const settled = (element: Element): Effect.Effect<void> =>
	Effect.suspend(() => {
		const running =
			element.isConnected && typeof element.getAnimations === "function"
				? Arr.filter(element.getAnimations({ subtree: true }), isFinite)
				: []
		if (running.length === 0) return Effect.void
		return Effect.flatMap(
			Effect.promise(() =>
				Promise.all(Arr.map(running, (animation) => animation.finished)).then(
					() => true,
					() => false,
				),
			),
			(finished) =>
				finished || !element.isConnected ? Effect.void : Effect.andThen(nextFrame, settled(element)),
		)
	})

/**
 * Each change of `open` the Mount sees: opening waits for the entry frame to paint, closing for
 * the popup's exit transition. A newer change drops the wait of the one before.
 */
export const presenceEvents = <A extends Readonly<{ open: boolean }>>(
	popup: Element,
	changes: Stream.Stream<A>,
): Stream.Stream<PresenceEvent> =>
	changes.pipe(
		Stream.map(({ open }) => open),
		Stream.changes,
		Stream.switchMap((open) =>
			Stream.fromEffect(open ? Effect.map(paint, entered) : Effect.map(settled(popup), exited)),
		),
	)
