import { TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { statusDot } from "./status-dot"
import { typography } from "./typography"

// `StatusLabel`: a state as a tone dot and its word in the tone's ink, for a status in a row or header.

export type StatusLabelOptions<Message = never> = Readonly<{
	tone: Tone
	/** Medium weight, for a state that wants a look now (firing, error). */
	strong?: boolean
	/** `2xs` beside a dense row's other chips. */
	size?: "xs" | "2xs"
	className?: string | undefined
	attributes?: ReadonlyArray<Attribute<Message>>
}>

/** A tone dot, then the label in that tone's ink. */
export const statusLabel = <Message>(
	h: HtmlBuilder<Message>,
	options: StatusLabelOptions<Message>,
	label: string,
): Html =>
	h.span(
		[
			h.Class(
				cn(
					"inline-flex max-w-full items-center gap-1.5 whitespace-nowrap",
					options.size === "2xs" ? "text-2xs" : "text-xs",
					TONE_TEXT[options.tone],
					options.strong === true && "font-medium",
					options.className,
				),
			),
			h.DataAttribute("slot", "status-label"),
			...(options.attributes ?? []),
		],
		[statusDot(h, { tone: options.tone }), typography(h, { truncate: true }, [label])],
	)
