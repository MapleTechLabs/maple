// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { ACCENT_CARD_PADDING, ACCENT_CARD_RULE } from "../ui/accent-card.helpers"

// `AccentCard` (Effect UI): a card-filled box led by a 2px rule in a tone, for a quoted or
// previewed message, as `../ui/accent-card`.

export type AccentCardOptions = Readonly<{
	tone: Tone
	size?: keyof typeof ACCENT_CARD_PADDING | undefined
	className?: string | undefined
}>

export const AccentCard = <M>(h: Html.H<M>, options: AccentCardOptions) =>
	h.div.attrs({
		class: cn(
			"flex min-w-0 flex-col gap-2 rounded-md border border-l-2 bg-card",
			ACCENT_CARD_RULE[options.tone],
			ACCENT_CARD_PADDING[options.size ?? "default"],
			options.className,
		),
		"data-slot": "accent-card",
	})
