import { Number as Num, Array } from "effect"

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
	const below = Num.sum(anchor.bottom, SIDE_OFFSET)
	const isBottom =
		Num.sum(below, height) <= Num.subtract(viewportHeight, COLLISION_PADDING) ||
		Num.subtract(Num.subtract(anchor.top, SIDE_OFFSET), height) < COLLISION_PADDING
	const y = isBottom ? below : Num.subtract(Num.subtract(anchor.top, SIDE_OFFSET), height)
	const start = Num.sum(anchor.left, ALIGN_OFFSET)
	const isStart = Num.sum(start, width) <= Num.subtract(viewportWidth, COLLISION_PADDING)
	const aligned = isStart ? start : Num.subtract(Num.subtract(anchor.right, width), ALIGN_OFFSET)
	const x = Num.ReducerMin.combine(
		Num.ReducerMax.combine(aligned, COLLISION_PADDING),
		Num.subtract(Num.subtract(viewportWidth, COLLISION_PADDING), width),
	)
	const side = isBottom ? "bottom" : "top"
	const align = isStart ? "start" : "end"
	positioner.style.transform = `translate(${Num.round(x, 0)}px, ${Num.round(y, 0)}px)`
	positioner.style.setProperty("--anchor-width", `${anchor.width}px`)
	positioner.style.setProperty("--anchor-height", `${anchor.height}px`)
	positioner.style.setProperty(
		"--transform-origin",
		`${isStart ? "0%" : "100%"} ${isBottom ? -SIDE_OFFSET : Num.sum(height, SIDE_OFFSET)}px`,
	)
	Array.forEach([positioner, popup], (element) => {
		element.setAttribute("data-side", side)
		element.setAttribute("data-align", align)
	})
}
