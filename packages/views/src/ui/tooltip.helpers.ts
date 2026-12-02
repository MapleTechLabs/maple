import { Duration, Schema } from "effect"
import { initPopup, PopupState, triggerId } from "./overlay/popup-state.helpers"
import { Align, Side } from "./overlay/position"

// The framework-free part of `./tooltip`: what Effect UI code takes from it.

export const OPEN_DELAY = Duration.millis(600)

export type InitOptions = Readonly<{
	isOpen?: boolean
	side?: Side
	align?: Align
	sideOffset?: number
	openDelayMs?: number
}>

export const Model = Schema.Struct({
	...PopupState.fields,
	hoverGeneration: Schema.Number,
	triggerId: Schema.String,
	requestedSide: Side,
	requestedAlign: Align,
	sideOffset: Schema.Number,
	/** The provider's `delay` (`TooltipProvider delay={250}`); Base UI's default is 600. */
	openDelayMs: Schema.Number,
	/** A press on a trigger is under way: the focus it brings is not keyboard focus. */
	isPressingTrigger: Schema.Boolean,
})
export type Model = typeof Model.Type

export const init = (id: string, options: InitOptions = {}): Model => {
	const side = options.side ?? "top"
	const align = options.align ?? "center"
	return {
		...initPopup(id, { isOpen: options.isOpen, side, align }),
		hoverGeneration: 0,
		isPressingTrigger: false,
		triggerId: triggerId(id),
		requestedSide: side,
		requestedAlign: align,
		sideOffset: options.sideOffset ?? 4,
		openDelayMs: options.openDelayMs ?? Duration.toMillis(OPEN_DELAY),
	}
}
