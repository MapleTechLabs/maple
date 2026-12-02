import { Effect, Queue, Stream } from "effect"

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
