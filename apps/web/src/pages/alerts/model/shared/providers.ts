import { type ChatConnectorManifest, chatConnectorManifests } from "@maple/chat-platform/manifests"
import type { AlertDestinationType } from "@maple/domain/http"
import { type IconName } from "@maple/views/kit/icon.helpers"
import { PROVIDERS as REGISTRY } from "../../../../kit/providers"
import { Array as Arr, Struct } from "effect"

const BRANDFETCH_CLIENT_ID = "1id0IQ-4i8Z46-n-DfQ"

const INK_ON_DARK_ACCENT = "#FFFFFF"

const INK_ON_BRIGHT_ACCENT = "#1E1B17"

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
			accent: "#06AC38",
			accentBg: "rgba(6,172,56,0.16)",
			accentText: "light-dark(#056B2A, #06AC38)",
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
			accent: "#F59E0B",
			accentBg: "rgba(245,158,11,0.16)",
			accentText: "light-dark(#8F5A00, #F59E0B)",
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
			accentBg: "rgba(94,106,213,0.18)",
			accentText: "light-dark(#4651B8, #A9B0F0)",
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
			accent: "#5865F2",
			accentBg: "rgba(88,101,242,0.18)",
			accentText: "light-dark(#404EED, #C7CDFF)",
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
			accent: "#26A5E4",
			accentBg: "rgba(38,165,228,0.16)",
			accentText: "light-dark(#0B6E9E, #26A5E4)",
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
			accent: "#00AC47",
			accentBg: "rgba(0,172,71,0.16)",
			accentText: "light-dark(#00762F, #34C26B)",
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
			accent: "#5B5FC7",
			accentBg: "rgba(91,95,199,0.18)",
			accentText: "light-dark(#464EB8, #A6A9F0)",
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
			accent: "#F25533",
			accentBg: "rgba(242,85,51,0.16)",
			accentText: "light-dark(#B23315, #F7805F)",
			accentOn: INK_ON_DARK_ACCENT,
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
			accent: "#E8872A",
			accentBg: "rgba(232,135,42,0.16)",
			accentText: "light-dark(#9A4E10, #E8872A)",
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
			accent: "light-dark(#3F3A33, #D8D2C8)",
			accentBg: "color-mix(in srgb, currentColor 10%, transparent)",
			accentOn: `light-dark(${INK_ON_DARK_ACCENT}, ${INK_ON_BRIGHT_ACCENT})`,
			fallbackIcon: "ChatBubbleIcon",
		},
	],
])

const WEBHOOK = PROVIDERS.get("webhook")

const CHAT = PROVIDERS.get("chat")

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
							accent: manifest.accent,
							accentBg: `color-mix(in srgb, ${manifest.accent} 18%, transparent)`,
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
