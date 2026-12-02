import { Array, Effect, Option, Queue, Stream } from "effect"
import { tabbables } from "./overlay/portal"
import { popupId } from "./overlay/popup-state.helpers"

// The framework-free part of `./navigation-menu`: what Effect UI code takes from it.

export const triggerIdOf = (id: string, value: string): string => `${id}-trigger-${value}`
export const viewportId = (id: string): string => `${id}-viewport`
export const rootId = (id: string): string => `${id}-root`
export const guardId = (id: string, place: "before" | "after" | "popup-start" | "popup-end"): string =>
	`${id}-guard-${place}`

/**
 * Base UI sizes the positioner to the popup's fractional box (`--positioner-width/height`). The
 * popup is measured at its content's own size, untransformed: a shrink-to-fit positioner near the
 * viewport edge, or a popup still scaled by its enter transition, would lock in a smaller box.
 */
export const sizePositioner = (positioner: HTMLElement, popup: HTMLElement): void => {
	positioner.style.removeProperty("--positioner-width")
	positioner.style.removeProperty("--positioner-height")
	positioner.style.setProperty("width", "max-content")
	const style = getComputedStyle(popup)
	const width = style.width
	const height = style.height
	positioner.style.removeProperty("width")
	positioner.style.setProperty("--positioner-width", width)
	positioner.style.setProperty("--positioner-height", height)
}

const isFollowing = (anchor: Node, node: Node): boolean =>
	(anchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

/**
 * Base UI's focus guards around the portaled popup: Tab from the open trigger enters it, Shift+Tab
 * from the item after enters at its last link; leaving it goes back to the trigger or on past it.
 */
export const focusGuards = (id: string, value: string): Stream.Stream<void> =>
	Stream.callback<void>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onFocusIn = (event: FocusEvent) => {
					const guard = event.target
					const popup = document.getElementById(popupId(id))
					if (!(guard instanceof HTMLElement) || popup === null) return
					const inside = tabbables(popup)
					const focus = (target: Option.Option<HTMLElement>) =>
						Option.map(target, (element) => element.focus({ preventScroll: true }))
					if (guard.id === guardId(id, "before")) focus(Array.head(inside))
					else if (guard.id === guardId(id, "after")) focus(Array.last(inside))
					else if (guard.id === guardId(id, "popup-start"))
						focus(Option.fromNullishOr(document.getElementById(triggerIdOf(id, value))))
					else if (guard.id === guardId(id, "popup-end")) {
						const after = document.getElementById(guardId(id, "after"))
						const trigger = Option.fromNullishOr(document.getElementById(triggerIdOf(id, value)))
						// Nothing focusable after the menu: back to the trigger rather than the body.
						focus(
							Option.orElse(
								Array.findFirst(
									tabbables(document.body),
									(element) =>
										after !== null &&
										!popup.contains(element) &&
										isFollowing(after, element),
								),
								() => trigger,
							),
						)
						Queue.offerUnsafe(queue, undefined)
					}
				}
				document.addEventListener("focusin", onFocusIn)
				return onFocusIn
			}),
			(onFocusIn) => Effect.sync(() => document.removeEventListener("focusin", onFocusIn)),
		).pipe(Effect.andThen(Effect.never)),
	)
