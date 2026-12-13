import { Number as Num, Array as Arr } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

/** What Base UI measured for a vertically overflowing viewport (scrolled to the top). */
export type ScrollAreaOverflowY = Readonly<{ endPx: number; thumbHeightPx: number }>

/**
 * Base UI's overflow measurement, written straight onto a mounted viewport: the `--scroll-area-
 * overflow-y-*` variables the fade masks read and the root's `data-has-overflow-y` / edge flags.
 */
export const applyScrollOverflow = (viewport: HTMLElement): void => {
	const root = viewport.parentElement
	const max = Num.ReducerMax.combine(0, Num.subtract(viewport.scrollHeight, viewport.clientHeight))
	const start = Num.ReducerMin.combine(Num.ReducerMax.combine(viewport.scrollTop, 0), max)
	const end = Num.subtract(max, start)
	viewport.style.setProperty("--scroll-area-overflow-y-start", `${start}px`)
	viewport.style.setProperty("--scroll-area-overflow-y-end", `${end}px`)
	for (const element of [viewport, root]) {
		element?.toggleAttribute("data-has-overflow-y", max > 0)
		element?.toggleAttribute("data-overflow-y-start", start > 0)
		element?.toggleAttribute("data-overflow-y-end", end > 0)
	}
}

/** Base UI's `MIN_THUMB_SIZE`. */
const MIN_THUMB_SIZE = 16

/**
 * For a viewport rendered with `hasMeasuredScrollbar`: the thumb height Base UI computes and the
 * root's `data-hovering` while the pointer is over it, written onto the mounted elements.
 */
export const trackScrollbar = (viewport: HTMLElement): (() => void) => {
	const root = viewport.parentElement
	const scrollbar = root?.querySelector<HTMLElement>(':scope > [data-slot="scroll-area-scrollbar"]') ?? null
	const measure = () => {
		if (scrollbar === null || viewport.scrollHeight === 0) return
		const track = Num.ReducerMin.combine(scrollbar.offsetHeight, viewport.clientHeight)
		const thumb = Num.ReducerMax.combine(
			MIN_THUMB_SIZE,
			Num.divideUnsafe(Num.multiply(track, viewport.clientHeight), viewport.scrollHeight),
		)
		scrollbar.style.setProperty("--scroll-area-thumb-height", `${thumb}px`)
		const max = Num.subtract(viewport.scrollHeight, viewport.clientHeight)
		scrollbar.toggleAttribute("data-has-overflow-y", max > 0)
		scrollbar.toggleAttribute("data-overflow-y-start", viewport.scrollTop > 0)
		scrollbar.toggleAttribute("data-overflow-y-end", Num.subtract(max, viewport.scrollTop) > 0)
	}
	const hover = (event: PointerEvent) => {
		const isOver = event.target instanceof Node && root?.contains(event.target) === true
		const targets = [root, scrollbar]
		Arr.forEach(targets, (element) => element?.toggleAttribute("data-hovering", isOver))
	}
	const leave = () => {
		Arr.forEach([root, scrollbar], (element) => element?.removeAttribute("data-hovering"))
	}
	measure()
	const observer = new ResizeObserver(measure)
	observer.observe(viewport)
	viewport.addEventListener("scroll", measure, { passive: true })
	root?.addEventListener("pointerenter", hover)
	root?.addEventListener("pointermove", hover)
	root?.addEventListener("pointerleave", leave)
	return () => {
		observer.disconnect()
		viewport.removeEventListener("scroll", measure)
		root?.removeEventListener("pointerenter", hover)
		root?.removeEventListener("pointermove", hover)
		root?.removeEventListener("pointerleave", leave)
	}
}
