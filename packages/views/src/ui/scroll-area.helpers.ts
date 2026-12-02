import { Array as Arr } from "effect"

// The framework-free part of `./scroll-area`: what Effect UI code takes from it.

/** What Base UI measured for a vertically overflowing viewport (scrolled to the top). */
export type ScrollAreaOverflowY = Readonly<{ endPx: number; thumbHeightPx: number }>

/**
 * Base UI's overflow measurement, written straight onto a mounted viewport: the `--scroll-area-
 * overflow-y-*` variables the fade masks read and the root's `data-has-overflow-y` / edge flags.
 */
export const applyScrollOverflow = (viewport: HTMLElement): void => {
	const root = viewport.parentElement
	const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
	const start = Math.min(Math.max(viewport.scrollTop, 0), max)
	const end = max - start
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
		const track = Math.min(scrollbar.offsetHeight, viewport.clientHeight)
		const thumb = Math.max(MIN_THUMB_SIZE, (track * viewport.clientHeight) / viewport.scrollHeight)
		scrollbar.style.setProperty("--scroll-area-thumb-height", `${thumb}px`)
		const max = viewport.scrollHeight - viewport.clientHeight
		scrollbar.toggleAttribute("data-has-overflow-y", max > 0)
		scrollbar.toggleAttribute("data-overflow-y-start", viewport.scrollTop > 0)
		scrollbar.toggleAttribute("data-overflow-y-end", max - viewport.scrollTop > 0)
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
