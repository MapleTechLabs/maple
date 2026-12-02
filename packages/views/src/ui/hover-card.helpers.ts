import { Duration } from "effect"
import { Align, Side } from "./overlay/position"

// The framework-free part of `./hover-card`: what Effect UI code takes from it.

export const OPEN_DELAY = Duration.millis(600)

export type InitOptions = Readonly<{
	isOpen?: boolean
	/** How long the pointer rests on the trigger before the card opens. */
	openDelayMs?: number
	side?: Side
	align?: Align
	sideOffset?: number
	alignOffset?: number
	/** `false` for a readout nobody reaches into, so it never covers the triggers around it. */
	interactive?: boolean
}>
