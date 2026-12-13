import { Number as Num, Array as Arr, Effect, Queue, Stream } from "effect"
import { ROW_PITCH } from "./layout"

// The timeline body's DOM work, shared by the Foldkit Mount and the Effect UI one: its content box
// as it resizes, and the scroll requests a keyboard move or a selection sends it.

const SCROLL_EVENT = "maple:trace-timeline-scroll"

/** The body scroller's content box, rounded. */
export type ScrollerSize = Readonly<{ width: number; height: number }>

/** Asks the body to bring row `index` into view (`rowVirtualizer.scrollToIndex(index, { align: "auto" })`). */
export const requestRowScroll = (index: number): void => {
	window.dispatchEvent(new CustomEvent(SCROLL_EVENT, { detail: index }))
}

/** virtual-core's `align: "auto"` offset for a fixed-pitch row, clamped to the scroll range. */
const autoOffset = (scroller: HTMLElement, index: number): number | null => {
	const size = scroller.clientHeight
	const offset = scroller.scrollTop
	const start = Num.multiply(index, ROW_PITCH)
	const end = Num.sum(start, ROW_PITCH)
	const max = Num.ReducerMax.combine(0, Num.subtract(scroller.scrollHeight, size))
	if (end >= Num.sum(offset, size))
		return Num.ReducerMax.combine(0, Num.ReducerMin.combine(max, Num.subtract(end, size)))
	if (start <= offset) return Num.ReducerMax.combine(0, Num.ReducerMin.combine(max, start))
	return null
}

/** The scroller's size on each change, while it also answers scroll requests. */
export const measureScroller = <A>(
	scroller: HTMLElement,
	report: (size: ScrollerSize) => A,
): Stream.Stream<A> =>
	Stream.callback<A>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const state = { width: -1, height: -1 }
				const apply = (width: number, height: number) => {
					const next = { width: Num.round(width, 0), height: Num.round(height, 0) }
					if (next.width === state.width && next.height === state.height) return
					state.width = next.width
					state.height = next.height
					Queue.offerUnsafe(queue, report(next))
				}
				const rect = scroller.getBoundingClientRect()
				apply(rect.width, rect.height)
				const observer = new ResizeObserver((entries) =>
					Arr.forEach(entries, (entry) => apply(entry.contentRect.width, entry.contentRect.height)),
				)
				observer.observe(scroller)
				const onScrollRequest = (event: Event) => {
					const index = event instanceof CustomEvent ? Number(event.detail) : Number.NaN
					const top = Number.isInteger(index) ? autoOffset(scroller, index) : null
					if (top !== null) scroller.scrollTop = top
				}
				window.addEventListener(SCROLL_EVENT, onScrollRequest)
				return () => {
					window.removeEventListener(SCROLL_EVENT, onScrollRequest)
					observer.disconnect()
				}
			}),
			(cleanup) => Effect.sync(cleanup),
		).pipe(Effect.flatMap(() => Effect.never)),
	)
