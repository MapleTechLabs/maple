// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Array as Arr, Effect, type Scope, Stream } from "effect"
import type { AnchoredEvent } from "../ui/overlay/anchored"
import type { Align, Side } from "../ui/overlay/position"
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
		return Effect.forEach(
			running,
			(animation) =>
				Effect.promise(() =>
					animation.finished.then(
						() => true,
						() => false,
					),
				),
			{ concurrency: "unbounded" },
		).pipe(
			Effect.flatMap((results) =>
				Arr.every(results, (finished) => finished) || !element.isConnected
					? Effect.void
					: Effect.andThen(nextFrame, settled(element)),
			),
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

/** What a hover popup's Mount reports: where it landed, and its transition. */
export type AnchoredMountEvent = PresenceEvent | Readonly<{ _tag: "Placed"; side: Side; align: Align }>

/** Placement and the transition only from an anchored popup: no outside presses, no mount marker. */
export const placementEvents = (events: Stream.Stream<AnchoredEvent>): Stream.Stream<AnchoredMountEvent> =>
	events.pipe(
		Stream.filter(
			(event): event is Extract<AnchoredEvent, { _tag: "Placed" }> => event._tag === "Placed",
		),
		Stream.map((event): AnchoredMountEvent => ({
			_tag: "Placed",
			side: event.placed.side,
			align: event.placed.align,
		})),
	)

/** The popover UA styles undone: a 0x0 fixed box at the viewport's corner that clips nothing. */
const LIFTED_STYLE: ReadonlyArray<readonly [string, string]> = [
	["position", "fixed"],
	["inset", "0px auto auto 0px"],
	["width", "0px"],
	["height", "0px"],
	["margin", "0px"],
	["padding", "0px"],
	["border", "0px"],
	["overflow", "visible"],
	["background", "transparent"],
	["color", "inherit"],
]

/**
 * The portal lifted above the page in place: Effect UI hears events on its mount's container and
 * removes a node from the parent it drew it in, so the portal cannot move to `<body>` as Foldkit's
 * does. A manual popover in the top layer escapes clipping and stacking the same way; its fixed
 * children still cover the viewport and an absolute positioner is placed from the viewport's corner.
 */
export const liftToTopLayer = (root: Element): Effect.Effect<void, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.sync(() => {
			if (!(root instanceof HTMLElement) || typeof root.showPopover !== "function") return undefined
			const style = root.getAttribute("style")
			root.setAttribute("popover", "manual")
			Arr.forEach(LIFTED_STYLE, ([name, value]) => root.style.setProperty(name, value))
			const show = () => {
				if (root.isConnected && !root.matches(":popover-open")) root.showPopover()
			}
			// A re-insert by the renderer (a keyed move) hides a showing popover: show it again.
			const onToggle = (event: Event) => {
				if ("newState" in event && event.newState === "closed") queueMicrotask(show)
			}
			root.addEventListener("toggle", onToggle)
			show()
			return { root, style, onToggle }
		}),
		(lifted) =>
			Effect.sync(() => {
				if (lifted === undefined) return
				const { root, style, onToggle } = lifted
				root.removeEventListener("toggle", onToggle)
				if (root.matches(":popover-open")) root.hidePopover()
				root.removeAttribute("popover")
				if (style === null) root.removeAttribute("style")
				else root.setAttribute("style", style)
			}),
	).pipe(Effect.asVoid)
