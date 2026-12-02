import { Schema } from "effect"
import { initPopup, PopupState } from "./overlay/popup-state.helpers"
import { Align, Side } from "./overlay/position"

// The framework-free part of `./popover`: what Effect UI code takes from it.

export const titleId = (id: string): string => `${id}-title`
export const descriptionId = (id: string): string => `${id}-description`

export const Model = Schema.Struct({
	...PopupState.fields,
	/** `openOnHover`: the delay before a hover opens it, 0 for click only. */
	hoverDelayMs: Schema.Number,
	hoverGeneration: Schema.Number,
	/** A press on the trigger opened it (Base UI's `trigger-press` open reason): `data-pressed`. */
	isPressOpened: Schema.Boolean,
	/** The Positioner's `sideOffset` (4 for `PopoverContent`). */
	sideOffset: Schema.Number,
	/** A bare `PopoverPrimitive.Positioner` + `Popup` (no `PopoverContent`): translate placement. */
	isBare: Schema.Boolean,
	/** Base UI `initialFocus`: the popup itself (default) or its first tabbable element. */
	initialFocus: Schema.Literals(["popup", "first-tabbable"]),
	/** `PopoverContent`'s side and align; `side`/`align` are where it last landed (after a flip). */
	requestedSide: Side,
	requestedAlign: Align,
})
export type Model = typeof Model.Type

export const init = (
	id: string,
	options: Readonly<{
		isOpen?: boolean
		align?: Align
		side?: Side
		hoverDelayMs?: number
		sideOffset?: number
		isBare?: boolean
		initialFocus?: "popup" | "first-tabbable"
	}> = {},
): Model => ({
	...initPopup(id, {
		isOpen: options.isOpen,
		side: options.side ?? "bottom",
		align: options.align ?? "center",
	}),
	hoverDelayMs: options.hoverDelayMs ?? 0,
	hoverGeneration: 0,
	isPressOpened: false,
	sideOffset: options.sideOffset ?? 4,
	isBare: options.isBare ?? false,
	initialFocus: options.initialFocus ?? "popup",
	requestedSide: options.side ?? "bottom",
	requestedAlign: options.align ?? "center",
})
