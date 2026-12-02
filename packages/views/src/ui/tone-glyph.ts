import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { icon } from "./icon"
import { type ToneGlyphOptions, TONE_GLYPH_SIZE } from "./tone-glyph.helpers"
export { type ToneGlyphOptions, TONE_GLYPH_SIZE } from "./tone-glyph.helpers"

/** A glyph on a small tile tinted in one tone, naming a row's kind at a glance (a timeline's sessions, events, errors). */
export const toneGlyph = <M>(h: HtmlBuilder<M>, options: ToneGlyphOptions): Html => {
	const size = TONE_GLYPH_SIZE[options.size ?? "default"]
	return h.span(
		[
			h.AriaHidden(true),
			h.Class(
				cn(
					"inline-flex shrink-0 items-center justify-center rounded-md",
					size.box,
					TONE_SOFT[options.tone],
					options.className,
				),
			),
		],
		[icon(h, options.iconName, { size: size.glyph })],
	)
}
