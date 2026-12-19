import type { Html } from "effect/ui/html"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
// `AccentCard` (Effect UI): a card-filled box led by a 2px rule in a tone, for a quoted or
// previewed message, as `../ui/accent-card`.

// A card-filled box with a 2px leading rule in a tone: a quoted message, or a post as it will read.

const ACCENT_CARD_RULE = {
	crit: "border-l-severity-error",
	warn: "border-l-severity-warn",
	ok: "border-l-severity-info",
	info: "border-l-severity-info",
	done: "border-l-severity-debug",
	live: "border-l-primary",
	neutral: "border-l-border",
} as const satisfies Record<Tone, string>

const ACCENT_CARD_PADDING = { default: "p-4", sm: "px-3 py-2.5" } as const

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
