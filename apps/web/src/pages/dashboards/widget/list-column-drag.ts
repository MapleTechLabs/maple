// A pointer drag that starts on a list column row's grip lifts the row and follows the pointer; each
// sibling centre it crosses is a move, sent live.
import { Number as Num, Array as Arr } from "effect"

export const ROW_ATTRIBUTE = "list-column-row"
export const GRIP_ATTRIBUTE = "list-column-grip"

const LIFTED = { transform: "scale(1.02)", boxShadow: "0 4px 14px rgba(0,0,0,0.12)", zIndex: "50" }
const RESTING = { transform: "", boxShadow: "", zIndex: "", position: "" }

const rowsOf = (container: Element): ReadonlyArray<HTMLElement> =>
	Arr.filter(
		[...container.children],
		(child): child is HTMLElement =>
			child instanceof HTMLElement && child.hasAttribute(`data-${ROW_ATTRIBUTE}`),
	)

const centreOf = (row: HTMLElement): number => {
	const bounds = row.getBoundingClientRect()
	return Num.sum(bounds.top, Num.divideUnsafe(bounds.height, 2))
}

/** The slot a row dragged from `from` lands in: one past every other row whose centre it passed. */
export const targetIndex = (centres: ReadonlyArray<number>, from: number, centre: number): number =>
	Arr.filter(centres, (other, index) => index !== from && other < centre).length

export const startListColumnDrag = (
	container: Element,
	event: PointerEvent,
	emit: (index: number, delta: number) => void,
): void => {
	const grip = event.target instanceof Element ? event.target.closest(`[data-${GRIP_ATTRIBUTE}]`) : null
	const row = grip?.closest(`[data-${ROW_ATTRIBUTE}]`)
	if (!(row instanceof HTMLElement)) return
	const rows = rowsOf(container)
	const from = rows.indexOf(row)
	if (from === -1) return
	event.preventDefault()
	const centres = Arr.map(rows, centreOf)
	const startY = event.clientY
	const drag = { at: from }
	Object.assign(row.style, LIFTED, { position: "relative" })
	// Every slot crossed is its own move; the lifted look follows the column.
	const onMove = (move: PointerEvent) => {
		const centre = Num.subtract(Num.sum(centres[from] ?? 0, move.clientY), startY)
		const target = targetIndex(centres, from, centre)
		if (target !== drag.at) emit(drag.at, Num.subtract(target, drag.at))
		drag.at = target
		Arr.forEach(rowsOf(container), (other, index) =>
			index === target
				? Object.assign(other.style, LIFTED, {
						position: "relative",
						transform: `translateY(${Num.subtract(centre, centres[target] ?? 0)}px) scale(1.02)`,
					})
				: Object.assign(other.style, RESTING),
		)
	}
	const onEnd = () => {
		window.removeEventListener("pointermove", onMove)
		window.removeEventListener("pointerup", onEnd)
		window.removeEventListener("pointercancel", onEnd)
		Arr.forEach(rowsOf(container), (other) => Object.assign(other.style, RESTING))
	}
	window.addEventListener("pointermove", onMove)
	window.addEventListener("pointerup", onEnd)
	window.addEventListener("pointercancel", onEnd)
}
