// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { TONE_GLYPH_SIZE, type ToneGlyphOptions } from "../ui/tone-glyph.helpers"
import { Icon } from "./Icon"

// `ToneGlyph` (Effect UI): a glyph on a small tile tinted in one tone, naming a row's kind at a
// glance (a timeline's sessions, events, errors), as `../ui/tone-glyph`.

export type { ToneGlyphOptions } from "../ui/tone-glyph.helpers"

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
