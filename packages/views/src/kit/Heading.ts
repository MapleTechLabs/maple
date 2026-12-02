// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { HEADING_VARIANT, type HeadingVariant } from "../ui/heading"

// `Heading` (Effect UI): an `h1`-`h4` on the dashboard's heading ramp, as `../ui/heading`.
// `className` is for layout, not type.

export type { HeadingVariant } from "../ui/heading"

export type HeadingOptions = Readonly<{
	level: 1 | 2 | 3 | 4
	variant: HeadingVariant
	id?: string | undefined
	/** In the prose face, for a heading over a sentence of explanation. */
	prose?: boolean | undefined
	className?: string | undefined
	/** Tight line height, for a heading in a dense header bar. */
	leading?: "tight" | undefined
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
			options.className,
			options.leading === "tight" && "leading-tight",
		),
		"data-slot": "heading",
		id: options.id,
	})
