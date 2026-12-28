import type { IconName } from "@maple/views/kit/icon.helpers"

/** The ways to reach us, wherever a migration can get stuck. */
export const HELP_LINKS = [
	{ label: "support@maple.dev", href: "mailto:support@maple.dev", icon: "EnvelopeIcon" },
	{ label: "Discord", href: "https://discord.gg/BnXjKuwJqP", icon: "DiscordIcon" },
	{ label: "maple.dev", href: "https://maple.dev", icon: "GlobeIcon" },
] as const satisfies ReadonlyArray<Readonly<{ label: string; href: string; icon: IconName }>>

/** The same in a menu, in the words of the sidebar's support menu. */
export const HELP_ENTRIES = [
	{ label: "Email Support", href: "mailto:support@maple.dev", icon: "EnvelopeIcon" },
	{ label: "Community Discord", href: "https://discord.gg/BnXjKuwJqP", icon: "DiscordIcon" },
] as const satisfies ReadonlyArray<Readonly<{ label: string; href: string; icon: IconName }>>
