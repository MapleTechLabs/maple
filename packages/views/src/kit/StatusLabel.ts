import type { Html } from "effect/ui/html"
import { TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { StatusDot } from "./StatusDot"
import { Typography } from "./Typography"
// `StatusLabel` (Effect UI): a state as a tone dot and its word in the tone's ink, as
// `../ui/status-label` draws it.

// `StatusLabel`: a state as a tone dot and its word in the tone's ink, for a status in a row or header.

type StatusLabelBaseOptions = Readonly<{
	tone: Tone
	/** Medium weight, for a state that wants a look now (firing, error). */
	strong?: boolean
	/** `2xs` beside a dense row's other chips. */
	size?: "xs" | "2xs"
	className?: string | undefined
}>

export type StatusLabelOptions = StatusLabelBaseOptions

/** A tone dot, then the label in that tone's ink. */
export const StatusLabel = <M>(h: Html.H<M>, options: StatusLabelOptions, label: string) =>
	h.span
		.attrs({
			class: cn(
				"inline-flex max-w-full items-center gap-1.5 whitespace-nowrap",
				options.size === "2xs" ? "text-2xs" : "text-xs",
				TONE_TEXT[options.tone],
				options.strong === true && "font-medium",
				options.className,
			),
			"data-slot": "status-label",
		})
		.children(StatusDot(h, { tone: options.tone }), Typography(h, { truncate: true }).children(label))
