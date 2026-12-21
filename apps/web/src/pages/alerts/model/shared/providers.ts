import { type ChatConnectorManifest, chatConnectorManifests } from "@maple/chat-platform/manifests"
import type { AlertDestinationType } from "@maple/domain/http"
import { type IconName } from "@maple/views/kit/icon.helpers"
import { PROVIDERS as REGISTRY } from "../../../../kit/providers"
import { Array as Arr, Struct } from "effect"

const BRANDFETCH_CLIENT_ID = "1id0IQ-4i8Z46-n-DfQ"

const INK_ON_DARK_ACCENT = "var(--brand-on-dark)"

const INK_ON_BRIGHT_ACCENT = "var(--brand-on-bright)"

export const brandfetchUrl = (domain: string, size = 64): string =>
	`https://cdn.brandfetch.io/${domain}/w/${size}/h/${size}/theme/dark/icon.jpeg?c=${BRANDFETCH_CLIENT_ID}`

export interface DestinationProvider {
	readonly type: AlertDestinationType
	readonly label: string
	readonly description: string
	readonly accent: string
	readonly accentBg: string
	readonly accentOn: string
	readonly accentText?: string
	readonly brandfetchDomain?: string
	readonly monogram?: Readonly<{ letter: string; gradient: readonly [string, string] }>
	readonly fallbackIcon?: IconName
	/** A chat connector's manifest mark, drawn where `fallbackIcon` would be. */
	readonly fallbackGlyph?: ChatConnectorManifest["icon"]
	readonly docsUrl?: string
	readonly docsLabel?: string
}

export const PROVIDERS = new Map<AlertDestinationType, DestinationProvider>([
	[
		"pagerduty",
		{
			type: "pagerduty",
			label: "PagerDuty",
			description: "Trigger incidents with a PagerDuty Events API v2 integration key.",
			accent: "var(--brand-pagerduty)",
			accentBg: "color-mix(in srgb, var(--brand-pagerduty) 16%, transparent)",
			accentText: "var(--brand-pagerduty-text)",
			accentOn: INK_ON_BRIGHT_ACCENT,
			brandfetchDomain: "pagerduty.com",
			docsUrl: "https://maple.dev/docs/alerting/notification-destinations#pagerduty",
			docsLabel: "PagerDuty setup guide",
		},
	],
	[
		"webhook",
		{
			type: "webhook",
			label: "Webhook",
			description: "POST a signed JSON payload to any HTTP endpoint you control.",
			accent: "var(--brand-webhook)",
			accentBg: "color-mix(in srgb, var(--brand-webhook) 16%, transparent)",
			accentText: "var(--brand-webhook-text)",
			accentOn: INK_ON_BRIGHT_ACCENT,
			fallbackIcon: "CodeIcon",
		},
	],
	[
		"linear",
		{
			type: "linear",
			label: "Linear",
			description: "Open one Linear issue per alert rule in a team, and comment on it as it changes.",
			accent: REGISTRY.linear.accent,
			accentBg: "color-mix(in srgb, var(--brand-linear) 18%, transparent)",
			accentText: "var(--brand-linear-text)",
			accentOn: INK_ON_DARK_ACCENT,
			fallbackIcon: "LinearIcon",
		},
	],
	[
		"discord",
		{
			type: "discord",
			label: "Discord",
			description: "Post alerts to a Discord channel via incoming webhook.",
			accent: "var(--brand-discord)",
			accentBg: "color-mix(in srgb, var(--brand-discord) 18%, transparent)",
			accentText: "var(--brand-discord-text)",
			accentOn: INK_ON_DARK_ACCENT,
			fallbackIcon: "DiscordIcon",
			docsUrl: "https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks",
			docsLabel: "Discord webhook docs",
		},
	],
	[
		"telegram",
		{
			type: "telegram",
			label: "Telegram",
			description: "Send alerts to a Telegram chat, group, or channel via a bot you create.",
			accent: "var(--brand-telegram)",
			accentBg: "color-mix(in srgb, var(--brand-telegram) 16%, transparent)",
			accentText: "var(--brand-telegram-text)",
			accentOn: INK_ON_BRIGHT_ACCENT,
			fallbackIcon: "TelegramIcon",
			docsUrl: "https://maple.dev/docs/alerting/notification-destinations#telegram",
			docsLabel: "Telegram setup guide",
		},
	],
	[
		"google-chat",
		{
			type: "google-chat",
			label: "Google Chat",
			description: "Post alerts to a Google Chat space via incoming webhook.",
			accent: "var(--brand-google-chat)",
			accentBg: "color-mix(in srgb, var(--brand-google-chat) 16%, transparent)",
			accentText: "var(--brand-google-chat-text)",
			accentOn: INK_ON_BRIGHT_ACCENT,
			fallbackIcon: "GoogleChatIcon",
			docsUrl: "https://maple.dev/docs/alerting/notification-destinations#google-chat",
			docsLabel: "Google Chat setup guide",
		},
	],
	[
		"microsoft-teams",
		{
			type: "microsoft-teams",
			label: "Microsoft Teams",
			description: "Post alert cards to a Teams channel through a Workflows webhook.",
			accent: "var(--brand-microsoft-teams)",
			accentBg: "color-mix(in srgb, var(--brand-microsoft-teams) 18%, transparent)",
			accentText: "var(--brand-microsoft-teams-text)",
			accentOn: INK_ON_DARK_ACCENT,
			fallbackIcon: "MicrosoftTeamsIcon",
			docsUrl:
				"https://support.microsoft.com/en-us/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498",
			docsLabel: "Teams Workflows webhook docs",
		},
	],
	[
		"incident-io",
		{
			type: "incident-io",
			label: "incident.io",
			description: "Raise and resolve alerts on an incident.io HTTP alert source.",
			accent: "var(--brand-incident-io)",
			accentBg: "color-mix(in srgb, var(--brand-incident-io) 16%, transparent)",
			accentText: "var(--brand-incident-io-text)",
			accentOn: INK_ON_BRIGHT_ACCENT,
			fallbackIcon: "IncidentIoIcon",
			docsUrl: "https://docs.incident.io/alerts/getting-started",
			docsLabel: "incident.io alert sources",
		},
	],
	[
		"email",
		{
			type: "email",
			label: "Email",
			description: "Send alert notifications to one or more email addresses.",
			accent: "var(--brand-email)",
			accentBg: "color-mix(in srgb, var(--brand-email) 16%, transparent)",
			accentText: "var(--brand-email-text)",
			accentOn: INK_ON_BRIGHT_ACCENT,
			fallbackIcon: "EnvelopeIcon",
		},
	],
	[
		"chat",
		{
			type: "chat",
			label: "Chat",
			description: "Post alerts to a channel in a chat workspace linked to Maple.",
			accent: "var(--brand-chat)",
			accentBg: "color-mix(in srgb, currentColor 10%, transparent)",
			accentOn: `light-dark(${INK_ON_DARK_ACCENT}, ${INK_ON_BRIGHT_ACCENT})`,
			fallbackIcon: "ChatBubbleIcon",
		},
	],
])

const WEBHOOK = PROVIDERS.get("webhook")

const CHAT = PROVIDERS.get("chat")

const CHAT_CONNECTOR_ACCENT_ON = new Map<string, string>([
	["slack", INK_ON_DARK_ACCENT],
	["hazel", INK_ON_BRIGHT_ACCENT],
])

/** A `chat` destination drawn as its connector (name, accent and mark). */
const CHAT_PROVIDERS: ReadonlyMap<string, DestinationProvider> = new Map(
	Arr.flatMap(chatConnectorManifests, (manifest) =>
		CHAT === undefined
			? []
			: [
					[
						manifest.id,
						{
							...Struct.omit(CHAT, ["fallbackIcon"]),
							label: manifest.name,
							accent: `var(--brand-${manifest.id}, currentColor)`,
							accentBg: `color-mix(in srgb, var(--brand-${manifest.id}, currentColor) 18%, transparent)`,
							accentOn: CHAT_CONNECTOR_ACCENT_ON.get(manifest.id) ?? CHAT.accentOn,
							fallbackGlyph: manifest.icon,
						},
					] as const,
				],
	),
)

/** A `chat` destination's connector, else the type's provider. */
export const destinationProvider = (
	type: AlertDestinationType,
	chatConnector?: string,
): DestinationProvider =>
	(type === "chat" && chatConnector !== undefined ? CHAT_PROVIDERS.get(chatConnector) : undefined) ??
	providerOf(type)

export const providerOf = (type: AlertDestinationType): DestinationProvider =>
	PROVIDERS.get(type) ??
	WEBHOOK ?? {
		type,
		label: type,
		description: "",
		accent: "currentColor",
		accentBg: "transparent",
		accentOn: "",
	}

/** The provider tiles, in the order people reach for them. */
export const DESTINATION_TYPES: ReadonlyArray<AlertDestinationType> = [
	"pagerduty",
	"incident-io",
	"microsoft-teams",
	"email",
	"webhook",
	"telegram",
	"google-chat",
	"linear",
]

export const destinationTypesFor = (isDiscordLinked: boolean): ReadonlyArray<AlertDestinationType> =>
	isDiscordLinked ? [...DESTINATION_TYPES, "discord"] : ["discord", ...DESTINATION_TYPES]
