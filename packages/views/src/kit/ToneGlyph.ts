import type { Html } from "effect/ui/html"
import { TONE_SOFT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "./Icon"
import { type IconName } from "./icon.helpers"
// `ToneGlyph` (Effect UI): a glyph on a small tile tinted in one tone, naming a row's kind at a
// glance (a timeline's sessions, events, errors), as `../ui/tone-glyph`.

// `ToneGlyph`: a glyph on a small tile tinted in one tone, naming a row's kind at a glance.

export type ToneGlyphOptions = Readonly<{
	iconName: IconName
	tone: Tone
	/** `sm` is a 20px tile for dense rows, `default` 24px. */
	size?: "sm" | "default"
	className?: string
}>

const TONE_GLYPH_SIZE = {
	sm: { box: "size-5", glyph: 12 },
	default: { box: "size-6", glyph: 14 },
} as const

export const ToneGlyph = <M>(h: Html.H<M>, options: ToneGlyphOptions) => {
	const size = TONE_GLYPH_SIZE[options.size ?? "default"]
	return h.span
		.attrs({
			"aria-hidden": "true",
			class: cn(
				"inline-flex shrink-0 items-center justify-center rounded-md",
				size.box,
				TONE_SOFT[options.tone],
				options.className,
			),
		})
		.children(Icon(h, options.iconName, { size: size.glyph }))
}
