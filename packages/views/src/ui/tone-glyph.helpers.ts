import { type Tone } from "@maple/ui/lib/tone"
import { type IconName } from "./icon.helpers"

// The framework-free part of `./tone-glyph`: what Effect UI code takes from it.

// `ToneGlyph`: a glyph on a small tile tinted in one tone, naming a row's kind at a glance.

export type ToneGlyphOptions = Readonly<{
	iconName: IconName
	tone: Tone
	/** `sm` is a 20px tile for dense rows, `default` 24px. */
	size?: "sm" | "default"
	className?: string
}>

export const TONE_GLYPH_SIZE = {
	sm: { box: "size-5", glyph: 12 },
	default: { box: "size-6", glyph: 14 },
} as const
