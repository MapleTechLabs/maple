import { Effect, Queue, Schema, Stream } from "effect"
import { Align, Side } from "./position"

// The framework-free part of `./popup-state`: what Effect UI code takes from it.

export const popupId = (id: string): string => `${id}-popup`
export const triggerId = (id: string): string => `${id}-trigger`
export const portalId = (id: string): string => `${id}-portal`

/**
 * Escape on a hover-opened popup's trigger stops there while the trigger is marked
 * `data-popup-open`, so an enclosing dialog stays open (`containEscape` for the trigger).
 */
export const containTriggerEscape = (triggerElementId: string): Stream.Stream<never> =>
	Stream.callback<never>(() =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const trigger = document.getElementById(triggerElementId)
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.key === "Escape" && trigger?.hasAttribute("data-popup-open") === true) {
						event.stopPropagation()
					}
				}
				trigger?.addEventListener("keydown", onKeyDown)
				return { trigger, onKeyDown }
			}),
			({ trigger, onKeyDown }) => Effect.sync(() => trigger?.removeEventListener("keydown", onKeyDown)),
		).pipe(Effect.andThen(Effect.never)),
	)

/**
 * Escape anywhere in `document`, for a hover popup's life: Base UI dismisses a tooltip from the
 * document, so one the pointer opened closes too, not only one whose trigger holds focus.
 */
export const documentEscapes = (document: Document): Stream.Stream<void> =>
	Stream.callback<void>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.key === "Escape") Queue.offerUnsafe(queue, undefined)
				}
				document.addEventListener("keydown", onKeyDown)
				return onKeyDown
			}),
			(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown)),
		).pipe(Effect.andThen(Effect.never)),
	)

/** A popup's enter/leave transition phase, as its view reads it (`data-starting-style`, `data-ending-style`). */
export const TransitionState = Schema.Literals([
	"Idle",
	"EnterStart",
	"EnterAnimating",
	"LeaveStart",
	"LeaveAnimating",
])
export type TransitionState = typeof TransitionState.Type

/** A popup's transition state; `transitionGeneration` drops a stale end-of-transition. */
export const AnimationState = Schema.Struct({
	id: Schema.String,
	isShowing: Schema.Boolean,
	transitionState: TransitionState,
	transitionGeneration: Schema.Number,
})
export type AnimationState = typeof AnimationState.Type

export const initAnimation = (config: Readonly<{ id: string; isShowing?: boolean }>): AnimationState => ({
	id: config.id,
	isShowing: config.isShowing ?? false,
	transitionState: "Idle",
	transitionGeneration: 0,
})

/**
 * Open state shared by every anchored popup's Model: open flag, transition state and the side and
 * alignment the positioner rendered on (after any flip).
 */
export const PopupState = Schema.Struct({
	id: Schema.String,
	isOpen: Schema.Boolean,
	animation: AnimationState,
	side: Side,
	align: Align,
})
export type PopupState = typeof PopupState.Type

export const initPopup = (
	id: string,
	options: Readonly<{ isOpen?: boolean | undefined; side: Side; align: Align }>,
): PopupState => ({
	id,
	isOpen: options.isOpen ?? false,
	animation: initAnimation({ id: popupId(id), isShowing: options.isOpen ?? false }),
	side: options.side,
	align: options.align,
})
