import { type IconName } from "./icon.helpers"

// The framework-free part of `./error-count-pill`: what Effect UI code takes from it.

// `ErrorCountPill`: a failure count as a toned pill, led by a dot or its kind's glyph.

export type ErrorCountPillBaseOptions = Readonly<{
	count: number
	/** The singular noun after the count ("error", the default); `null` draws the count alone. */
	noun?: string | null
	/** `warn` for failures that may have recovered (a tool call), `crit` otherwise. */
	tone?: "crit" | "warn"
	/** A glyph naming the failure's kind, in place of the dot. */
	iconName?: IconName
	/** Fixed-width count and noun, so a column of pills lines up. */
	isAligned?: boolean
	size?: "xs" | "default"
	className?: string
}>
