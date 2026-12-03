import { type Tone } from "@maple/ui/lib/tone"

// Framework-free state, ids and helpers the Effect UI kit reads.

// `StatusLabel`: a state as a tone dot and its word in the tone's ink, for a status in a row or header.

export type StatusLabelBaseOptions = Readonly<{
	tone: Tone
	/** Medium weight, for a state that wants a look now (firing, error). */
	strong?: boolean
	/** `2xs` beside a dense row's other chips. */
	size?: "xs" | "2xs"
	className?: string | undefined
}>
