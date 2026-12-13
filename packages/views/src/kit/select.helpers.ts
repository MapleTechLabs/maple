import { Number as Num, Effect, Queue, Schema, Stream } from "effect"
import { initPopup, PopupState } from "./overlay/popup-state.helpers"

// Framework-free state, ids and helpers the Effect UI kit reads.

export const listId = (id: string): string => `${id}-list`
export const itemId = (id: string, index: number): string => `${id}-item-${index}`

export const htmlOrNull = (element: Element | null): HTMLElement | null =>
	element instanceof HTMLElement ? element : null

const SCROLL_EDGE_TOLERANCE_PX = 1

/** `handleScrollArrowVisibility`: an arrow per direction the list can still scroll. */
export type ScrollArrows = Readonly<{ up: boolean; down: boolean }>

export const scrollArrowsOf = (scroller: HTMLElement | null): ScrollArrows => {
	if (scroller === null) return { up: false, down: false }
	const max = Num.ReducerMax.combine(0, Num.subtract(scroller.scrollHeight, scroller.clientHeight))
	const top = Num.ReducerMin.combine(Num.ReducerMax.combine(scroller.scrollTop, 0), max)
	return { up: top > SCROLL_EDGE_TOLERANCE_PX, down: Num.subtract(max, top) > SCROLL_EDGE_TOLERANCE_PX }
}

/** The list's scroll events, as arrow visibility; resting on an arrow scrolls an item per 40 ms. */
export const listScrolls = (root: Element, id: string) =>
	Stream.callback<ScrollArrows>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const scroller = htmlOrNull(document.getElementById(listId(id)))
				const timer = { handle: 0 }
				const stop = () => {
					window.clearInterval(timer.handle)
					timer.handle = 0
				}
				const onScroll = () => Queue.offerUnsafe(queue, scrollArrowsOf(scroller))
				const onMouseMove = (event: Event) => {
					const arrow =
						event.target instanceof Element ? event.target.closest("[data-direction]") : null
					if (arrow === null || scroller === null || timer.handle !== 0) return
					const step = arrow.getAttribute("data-direction") === "up" ? -1 : 1
					timer.handle = window.setInterval(() => {
						const item = scroller.querySelector<HTMLElement>("[role=option]")
						const before = scroller.scrollTop
						scroller.scrollTop = Num.sum(before, Num.multiply(step, item?.offsetHeight ?? 32))
						if (scroller.scrollTop === before) stop()
					}, 40)
				}
				const onMouseOut = (event: Event) => {
					const from =
						event.target instanceof Element ? event.target.closest("[data-direction]") : null
					const to =
						event instanceof MouseEvent && event.relatedTarget instanceof Element
							? event.relatedTarget
							: null
					if (from !== null && (to === null || !from.contains(to))) stop()
				}
				scroller?.addEventListener("scroll", onScroll, { passive: true })
				root.addEventListener("mousemove", onMouseMove)
				root.addEventListener("mouseout", onMouseOut)
				return { scroller, onScroll, onMouseMove, onMouseOut, stop }
			}),
			({ scroller, onScroll, onMouseMove, onMouseOut, stop }) =>
				Effect.sync(() => {
					stop()
					scroller?.removeEventListener("scroll", onScroll)
					root.removeEventListener("mousemove", onMouseMove)
					root.removeEventListener("mouseout", onMouseOut)
				}),
		).pipe(Effect.flatMap(() => Effect.never)),
	)

/** `InternalBackdrop`'s cutout: the backdrop catches outside presses everywhere but the trigger. */
export const cutOutTrigger = (backdrop: Element | null, trigger: HTMLElement | null) => {
	if (!(backdrop instanceof HTMLElement) || trigger === null) return
	const { left, top, right, bottom } = trigger.getBoundingClientRect()
	backdrop.style.clipPath = `polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%, ${left}px ${top}px, ${left}px ${bottom}px, ${right}px ${bottom}px, ${right}px ${top}px, ${left}px ${top}px)`
}

export const Model = Schema.Struct({
	...PopupState.fields,
	value: Schema.String,
	highlighted: Schema.NullOr(Schema.Number),
	isAlignedWithTrigger: Schema.Boolean,
	/** `SelectScrollUpArrow` / `SelectScrollDownArrow`: shown while the list can scroll that way. */
	scrollArrows: Schema.Struct({ up: Schema.Boolean, down: Schema.Boolean }),
})
export type Model = typeof Model.Type

export const init = (
	id: string,
	options: Readonly<{ value: string; selectedIndex: number | null; isOpen?: boolean }>,
): Model => ({
	...initPopup(id, { isOpen: options.isOpen ?? false, side: "bottom", align: "start" }),
	value: options.value,
	highlighted: options.isOpen === true ? options.selectedIndex : null,
	isAlignedWithTrigger: true,
	scrollArrows: { up: false, down: false },
})
