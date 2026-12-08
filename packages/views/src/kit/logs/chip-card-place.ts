import { Array } from "effect"

// Where a log attribute chip's hover card goes: under its chip, flipped and shifted into the viewport.

/** Base UI PreviewCard positioning for `side="bottom" align="start"`, offsets 4, collision padding 5. */
const SIDE_OFFSET = 4
const ALIGN_OFFSET = 4
const COLLISION_PADDING = 5

/** Flips side, then alignment, then shifts into the viewport, as Floating UI does for Base UI. */
export const place = (positioner: HTMLElement, popup: HTMLElement, anchor: DOMRect) => {
	const width = popup.offsetWidth
	const height = popup.offsetHeight
	const viewportWidth = document.documentElement.clientWidth
	const viewportHeight = document.documentElement.clientHeight
	const below = anchor.bottom + SIDE_OFFSET
	const isBottom =
		below + height <= viewportHeight - COLLISION_PADDING ||
		anchor.top - SIDE_OFFSET - height < COLLISION_PADDING
	const y = isBottom ? below : anchor.top - SIDE_OFFSET - height
	const start = anchor.left + ALIGN_OFFSET
	const isStart = start + width <= viewportWidth - COLLISION_PADDING
	const aligned = isStart ? start : anchor.right - width - ALIGN_OFFSET
	const x = Math.min(Math.max(aligned, COLLISION_PADDING), viewportWidth - COLLISION_PADDING - width)
	const side = isBottom ? "bottom" : "top"
	const align = isStart ? "start" : "end"
	positioner.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
	positioner.style.setProperty("--anchor-width", `${anchor.width}px`)
	positioner.style.setProperty("--anchor-height", `${anchor.height}px`)
	positioner.style.setProperty(
		"--transform-origin",
		`${isStart ? "0%" : "100%"} ${isBottom ? -SIDE_OFFSET : height + SIDE_OFFSET}px`,
	)
	Array.forEach([positioner, popup], (element) => {
		element.setAttribute("data-side", side)
		element.setAttribute("data-align", align)
	})
}
