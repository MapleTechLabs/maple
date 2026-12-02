import { cn } from "@maple/ui/lib/utils"
import type { Tone } from "@maple/ui/lib/tone"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { ACCENT_CARD_RULE, ACCENT_CARD_PADDING } from "./accent-card.helpers"
export { ACCENT_CARD_RULE, ACCENT_CARD_PADDING } from "./accent-card.helpers"

/** `AccentCard`: a card-filled box led by a 2px rule in a tone, for a quoted or previewed message. */
export const accentCard = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		tone: Tone
		size?: keyof typeof ACCENT_CARD_PADDING
		className?: string
		attributes?: ReadonlyArray<Attribute<M>>
	}>,
	children: ReadonlyArray<Html | string>,
): Html =>
	h.div(
		[
			...(options.attributes ?? []),
			h.Class(
				cn(
					"flex min-w-0 flex-col gap-2 rounded-md border border-l-2 bg-card",
					ACCENT_CARD_RULE[options.tone],
					ACCENT_CARD_PADDING[options.size ?? "default"],
					options.className,
				),
			),
			h.DataAttribute("slot", "accent-card"),
		],
		children,
	)
