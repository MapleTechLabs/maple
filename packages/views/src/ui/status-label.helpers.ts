import { type Tone } from "@maple/ui/lib/tone"

// The framework-free part of `./status-label`: what Effect UI code takes from it.

// `StatusLabel`: a state as a tone dot and its word in the tone's ink, for a status in a row or header.

export type StatusLabelBaseOptions = Readonly<{
	tone: Tone
	/** Medium weight, for a state that wants a look now (firing, error). */
	strong?: boolean
	/** `2xs` beside a dense row's other chips. */
	size?: "xs" | "2xs"
	className?: string | undefined
}>
