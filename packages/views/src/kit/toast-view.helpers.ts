import { Number as Num, Array } from "effect"
import { type IconName } from "./icon.helpers"
import { LIMIT, type Toast, type ToastType } from "./toast.helpers"

// Framework-free state, ids and helpers the Effect UI kit reads.

// The toast regions, free and anchored, at the bottom right.
export const POSITION = "bottom-right"

export const ICONS = {
	error: "CircleXmarkIcon",
	info: "CircleInfoIcon",
	loading: "LoaderIcon",
	success: "CircleCheckIcon",
	warning: "AlertWarningIcon",
} as const satisfies Record<Exclude<ToastType, "default">, IconName>

/** Base UI's toast metadata: stacking index among live toasts, offset from the heights before it. */
export type Placement = Readonly<{ index: number; visibleIndex: number; offsetY: number; isLimited: boolean }>

export const placements = (toasts: ReadonlyArray<Toast>): ReadonlyArray<Placement> =>
	Array.mapAccum(toasts, { visible: 0, offsetY: 0 }, (state, toast, index) => {
		const isEnding = toast.phase === "Ending"
		const placement = {
			index,
			visibleIndex: isEnding ? -1 : state.visible,
			offsetY: state.offsetY,
			isLimited: !isEnding && state.visible >= LIMIT,
		}
		return [
			{
				visible: isEnding ? state.visible : Num.increment(state.visible),
				offsetY: Num.sum(state.offsetY, toast.height ?? 0),
			},
			placement,
		]
	})[1]

/** The root's CSS variables; `--toast-height` only once the toast has been measured. */
export const rootStyle = (toast: Toast, placement: Placement): Record<string, string> => {
	const style = {
		"--toast-swipe-movement-x": "0px",
		"--toast-swipe-movement-y": "0px",
		"--toast-index": String(toast.phase === "Ending" ? placement.index : placement.visibleIndex),
		"--toast-offset-y": `${placement.offsetY}px`,
	}
	return toast.height === null ? style : { ...style, "--toast-height": `${toast.height}px` }
}
