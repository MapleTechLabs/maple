// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { HEADING_VARIANT, type HeadingVariant } from "./heading.helpers"

// `Heading` (Effect UI): an `h1`-`h4` on the dashboard's heading ramp, as `../ui/heading`.
// `className` is for layout, not type.

export type { HeadingVariant } from "./heading.helpers"

export type HeadingOptions = Readonly<{
	level: 1 | 2 | 3 | 4
	variant: HeadingVariant
	id?: string | undefined
	/** In the prose face, for a heading over a sentence of explanation. */
	prose?: boolean | undefined
	mono?: boolean | undefined
	className?: string | undefined
	/** Tight line height for a dense header bar; `snug` for a card's lead; `7` for a title that wraps over a card. */
	leading?: "tight" | "snug" | "7" | undefined
	/** `muted`: a heading that stands in for missing content (a group with no message). */
	tone?: "muted" | undefined
	/** Takes the surrounding colour (`text-current`): a heading inside a tinted panel. */
	inheritsColor?: boolean | undefined
}>

const element = <M>(h: Html.H<M>, level: HeadingOptions["level"]) => {
	switch (level) {
		case 1:
			return h.h1
		case 2:
			return h.h2
		case 3:
			return h.h3
		case 4:
			return h.h4
	}
}

export const Heading = <M>(h: Html.H<M>, options: HeadingOptions) =>
	element(h, options.level).attrs({
		class: cn(
			HEADING_VARIANT[options.variant],
			options.prose === true && "font-prose",
			options.mono === true && "font-mono",
			options.className,
			options.inheritsColor === true && "text-current",
			options.leading === "tight" && "leading-tight",
			options.leading === "snug" && "leading-snug",
			options.leading === "7" && "leading-7",
			options.tone === "muted" && "text-muted-foreground",
		),
		"data-slot": "heading",
		id: options.id,
	})
