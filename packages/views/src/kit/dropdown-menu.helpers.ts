import { Number as Num, Option } from "effect"
import type { PopupPosition } from "./anchor"

// Framework-free state, ids and helpers the Effect UI kit reads.

/** The positioner's inline style before and after the first measurement (`useAnchorPositioning`). */
export const positionerStyle = (maybePosition: Option.Option<PopupPosition>): Record<string, string> =>
	Option.match(maybePosition, {
		onNone: () => ({
			position: "fixed",
			top: "0px",
			left: "0px",
			"--available-width": "100vw",
			"--available-height": "100dvh",
			opacity: "0",
			// Unmeasured and invisible at the origin: it must not catch the resting pointer either, or
			// Chromium's after-layout mouse events highlight whichever item sits under it.
			"pointer-events": "none",
		}),
		onSome: (position) => ({
			position: "absolute",
			top: "0px",
			left: "0px",
			"--available-width": `${position.availableWidth}px`,
			"--available-height": `${position.availableHeight}px`,
			"--anchor-width": `${position.anchorWidth}px`,
			"--anchor-height": `${position.anchorHeight}px`,
			"--transform-origin": position.transformOrigin,
			transform: `translate(${position.x}px, ${position.y}px)`,
		}),
	})

/** The modal backdrop: covers the page except the trigger, so the trigger keeps its hover state. */
export const backdropStyle = (maybePosition: Option.Option<PopupPosition>): Record<string, string> => {
	const base = { position: "fixed", inset: "0px", "user-select": "none" }
	return Option.match(maybePosition, {
		onNone: () => base,
		onSome: ({ anchor }) => {
			const [left, top, right, bottom] = [
				anchor.x,
				anchor.y,
				Num.sum(anchor.x, anchor.width),
				Num.sum(anchor.y, anchor.height),
			]
			return {
				...base,
				"clip-path": `polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%, ${left}px ${top}px, ${left}px ${bottom}px, ${right}px ${bottom}px, ${right}px ${top}px, ${left}px ${top}px)`,
			}
		},
	})
}
