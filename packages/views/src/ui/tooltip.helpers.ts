import { Duration } from "effect"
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
