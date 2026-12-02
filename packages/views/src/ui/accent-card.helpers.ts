import type { Tone } from "@maple/ui/lib/tone"

// The framework-free part of `./accent-card`: what Effect UI code takes from it.

// A card-filled box with a 2px leading rule in a tone: a quoted message, or a post as it will read.

export const ACCENT_CARD_RULE = {
	crit: "border-l-severity-error",
	warn: "border-l-severity-warn",
	ok: "border-l-severity-info",
	info: "border-l-severity-info",
	done: "border-l-severity-debug",
	live: "border-l-primary",
	neutral: "border-l-border",
} as const satisfies Record<Tone, string>

export const ACCENT_CARD_PADDING = { default: "p-4", sm: "px-3 py-2.5" } as const
