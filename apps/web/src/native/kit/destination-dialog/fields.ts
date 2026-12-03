// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Each provider's connection fields (Effect UI), as `page/alerts/destination/view`'s. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import {
	isIncidentIoAlertSourceId,
	TEAMS_WEBHOOK_URL_PROBLEM_MESSAGES,
	teamsWebhookUrlProblem,
} from "@maple/domain/http"
import { Button } from "@maple/views/kit/Button"
import {
	Field,
	FieldDescription,
	FieldError,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { ListRow } from "@maple/views/kit/ListRow"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import { IDLE } from "./chat"
import {
	type DestinationForm,
	isValidGoogleChatWebhookUrl,
	isValidPagerDutyKey,
	isValidTelegramToken,
	type TextField,
} from "./form"
import { type DestinationDialogModel, DestinationDialogMessage as Msg } from "./messages"

type H = Html.H<Msg>
type Content = View.Content<Msg>

const TELEGRAM_CHAT_TYPE_LABELS = new Map([
	["private", "Direct message"],
	["group", "Group"],
	["supergroup", "Group"],
	["channel", "Channel"],
])

export const idsOf = (name: string, hasDescription = false): FieldIds => {
	const base = {
		control: `destination-${name}`,
		label: `destination-${name}-label`,
		error: `destination-${name}-error`,
	}
	return hasDescription ? { ...base, description: `destination-${name}-description` } : base
}

export const stateOf = (value: string): FieldState => ({ ...IDLE, isFilled: value !== "" })

const MONO = typographyClass({ size: "xs", mono: true })

export type TextInputOptions = Readonly<{
	name: string
	field: TextField
	placeholder: string
	className?: string | undefined
	type?: string | undefined
	hasDescription?: boolean | undefined
}>

/** One of the form's text fields, bound to its key. */
export const TextInput = (h: H, form: DestinationForm, options: TextInputOptions) => {
	const input = FieldInput(h, {
		ids: idsOf(options.name, options.hasDescription),
		state: stateOf(form[options.field]),
		className: options.className,
	})
		.attrs({ value: form[options.field], placeholder: options.placeholder })
		.on("input", ({ value }) => Msg.ChangedField({ field: options.field, value }))
	// A typed field (a secret) is kept out of autofill.
	return options.type === undefined ? input : input.attrs({ type: options.type, autocomplete: "off" })
}

export const FieldBlock = (h: H, children: View.Children<Msg>, state: FieldState = IDLE) =>
	Field(h, { className: "items-stretch gap-1.5", state }).children(children)

const Label = (h: H, ids: FieldIds, value: string, text: string) =>
	FieldLabel(h, { ids, className: "text-xs", state: stateOf(value) }).children(text)

const Description = (h: H, ids: FieldIds, value: string, children: ReadonlyArray<Content | string>) =>
	FieldDescription(h, { ids, className: "text-2xs", state: stateOf(value) }).children(children)

const ErrorLine = (h: H, ids: FieldIds, value: string, text: string) =>
	FieldError(h, { ids, className: "text-2xs", state: stateOf(value) }).children(text)

const external = (link: ReturnType<typeof TextLink<Msg>>) =>
	link.attrs({ target: "_blank", rel: "noreferrer" })

/** A webhook-URL field: label, input, an optional problem line and the where-to-find-it note. */
const WebhookField = (
	h: H,
	form: DestinationForm,
	options: Readonly<{
		name: string
		label: string
		placeholder: string
		problem: string | null
		description: string
	}>,
) => {
	const ids = idsOf(options.name, true)
	return [
		FieldBlock(h, [
			Label(h, ids, form.webhookUrl, options.label),
			TextInput(h, form, {
				name: options.name,
				field: "webhookUrl",
				placeholder: options.placeholder,
				className: MONO,
				hasDescription: true,
			}),
			options.problem !== null && ErrorLine(h, ids, form.webhookUrl, options.problem),
			Description(h, ids, form.webhookUrl, [options.description]),
		]),
	]
}

const PagerDutyFields = (h: H, form: DestinationForm, isEditing: boolean) => {
	const isBadKey = Str.trim(form.integrationKey).length > 0 && !isValidPagerDutyKey(form.integrationKey)
	const ids = idsOf("integration", true)
	return [
		FieldBlock(h, [
			Label(h, ids, form.integrationKey, "Integration key"),
			TextInput(h, form, {
				name: "integration",
				field: "integrationKey",
				placeholder: isEditing
					? "Leave blank to keep current key"
					: "e.g. R0XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
				className: MONO,
				hasDescription: true,
			}),
			isBadKey &&
				ErrorLine(
					h,
					ids,
					form.integrationKey,
					"That isn't a routing key (must be 32 characters). A ~20-character REST API token won't work. Copy the Events API v2 integration key.",
				),
			Description(h, ids, form.integrationKey, [
				"In PagerDuty: open the service → Integrations → add or select an",
				" ",
				external(
					TextLink(h, {
						href: "https://maple.dev/docs/alerting/notification-destinations#pagerduty",
						tone: "muted",
						className: "inline",
					}).children("Events API v2"),
				),
				" ",
				"integration → copy its Integration Key (32 characters). A REST API token won't work.",
			]),
		]),
	]
}

const IncidentIoFields = (h: H, form: DestinationForm, isEditing: boolean) => {
	const sourceIds = idsOf("incident-io-source", true)
	const tokenIds = idsOf("incident-io-token", true)
	const source = form.incidentIoAlertSourceId
	const isBadId = Str.trim(source).length > 0 && !isIncidentIoAlertSourceId(source)
	return [
		FieldBlock(h, [
			Label(h, sourceIds, source, "Alert source config ID"),
			TextInput(h, form, {
				name: "incident-io-source",
				field: "incidentIoAlertSourceId",
				placeholder: "e.g. 01GW2G3V0S59R238FAHPDS1R66",
				className: MONO,
				hasDescription: true,
			}),
			isBadId &&
				ErrorLine(
					h,
					sourceIds,
					source,
					"Paste only the ID, the last part of https://api.incident.io/v2/alert_events/http/<ID>.",
				),
			Description(h, sourceIds, source, [
				"In incident.io, add an HTTP alert source and pick Default. The ID is the last part of its URL, …/alert_events/http/<ID>.",
			]),
		]),
		FieldBlock(h, [
			Label(h, tokenIds, form.incidentIoToken, "Token"),
			TextInput(h, form, {
				name: "incident-io-token",
				field: "incidentIoToken",
				type: "password",
				placeholder: isEditing
					? "Leave blank to keep current token (a new source ID needs its token)"
					: "The alert source's secret token",
				className: MONO,
				hasDescription: true,
			}),
			Description(h, tokenIds, form.incidentIoToken, [
				"Shown with the source's URL. Maple sends it as a Bearer token and never shows it again.",
			]),
		]),
	]
}

const TelegramFields = (h: H, model: DestinationDialogModel, isEditing: boolean) => {
	const { form } = model
	const tokenIds = idsOf("telegram-token", true)
	const chatIds = idsOf("telegram-chat")
	const isTokenReady = isValidTelegramToken(form.telegramBotToken)
	const chats = model.telegramChats
	const detect = Button(
		h,
		{
			variant: "ghost",
			size: "2xs",
			className: "px-2",
			isDisabled: !isTokenReady,
			isLoading: model.isDetectingChats,
		},
		["Detect chats"],
	).on("click", Msg.ClickedDetectChats())
	return [
		FieldBlock(h, [
			Label(h, tokenIds, form.telegramBotToken, "Bot token"),
			TextInput(h, form, {
				name: "telegram-token",
				field: "telegramBotToken",
				placeholder: isEditing ? "Leave blank to keep current token" : "123456789:ABC-DEF...",
				className: MONO,
				type: "password",
				hasDescription: true,
			}),
			Description(h, tokenIds, form.telegramBotToken, [
				"In Telegram: message @BotFather, send",
				" ",
				InlineCode(h).children("/newbot"),
				", then copy the token it replies with.",
			]),
		]),
		h.div.class("space-y-1.5").children(
			Field(h, { className: "items-stretch gap-2", state: IDLE }).children(
				HStack(h, { gap: "2", justify: "between" }).children(
					FieldLabel(h, { ids: chatIds, className: "text-xs", state: IDLE }).children("Chat ID"),
					isTokenReady
						? detect
						: detect.attr("title", "Enter the bot token first. Detection reads the bot's chats."),
				),
				model.telegramError !== null &&
					FieldError(h, { ids: chatIds, className: "text-2xs", state: IDLE }).children(
						model.telegramError,
					),
				chats !== null &&
					chats.length === 0 &&
					Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
						"No recent chats. Add the bot to the group or channel (or send it a message), then detect again. Telegram only keeps the last 24 hours.",
					),
				chats !== null &&
					chats.length > 0 &&
					h.div.class("space-y-1 rounded-md border border-border-subtle p-1").children(
						Arr.map(chats, (chat) =>
							ListRow(h, {
								density: "compact",
								as: "button",
								className: "gap-2 rounded-sm px-2",
								title: chat.title,
								trailing: Typography(h, { size: "3xs", tone: "muted" }).children(
									TELEGRAM_CHAT_TYPE_LABELS.get(chat.type) ?? chat.type,
								),
							})
								.key(chat.id)
								.on("click", Msg.ClickedTelegramChat({ chatId: chat.id })),
						),
					),
			),
			TextInput(h, form, {
				name: "telegram-chat",
				field: "telegramChatId",
				placeholder: "-1001234567890 or @mychannel",
				className: MONO,
			}),
			Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
				"Add the bot to the chat, then hit ",
				h.strong.children("Detect chats"),
				", or enter the id by hand. Maple checks the bot can reach it when you save.",
			),
		),
	]
}

const WebhookFields = (h: H, form: DestinationForm, isEditing: boolean) => [
	FieldBlock(h, [
		Label(h, idsOf("url"), form.url, "Webhook URL"),
		TextInput(h, form, {
			name: "url",
			field: "url",
			placeholder: isEditing ? "Leave blank to keep current URL" : "https://example.com/maple-alerts",
			className: MONO,
		}),
	]),
	FieldBlock(h, [
		Label(h, idsOf("secret"), form.signingSecret, "Signing secret"),
		TextInput(h, form, {
			name: "secret",
			field: "signingSecret",
			placeholder: isEditing ? "Leave blank to keep current secret" : "Optional HMAC secret",
			className: MONO,
		}),
	]),
]

const KEEP_WEBHOOK = "Leave blank to keep current webhook"

/** The fields a provider's connection needs, besides the name; email, Linear and chat are drawn by the caller. */
export const ConnectionFields = (
	h: H,
	model: DestinationDialogModel,
	isEditing: boolean,
): View.Children<Msg> => {
	const { form } = model
	switch (form.type) {
		case "pagerduty":
			return PagerDutyFields(h, form, isEditing)
		case "discord":
			return WebhookField(h, form, {
				name: "discord-webhook",
				label: "Discord webhook URL",
				placeholder: isEditing ? KEEP_WEBHOOK : "https://discord.com/api/webhooks/...",
				problem: null,
				description:
					"In Discord: Channel settings → Integrations → Webhooks → New Webhook, then copy the URL.",
			})
		case "google-chat":
			return WebhookField(h, form, {
				name: "google-chat-webhook",
				label: "Google Chat webhook URL",
				placeholder: isEditing
					? KEEP_WEBHOOK
					: "https://chat.googleapis.com/v1/spaces/.../messages?key=...&token=...",
				problem:
					Str.trim(form.webhookUrl).length > 0 && !isValidGoogleChatWebhookUrl(form.webhookUrl)
						? "That isn't a Google Chat webhook URL. It starts with https://chat.googleapis.com/v1/spaces/ and has a key and a token; a link to the space won't work."
						: null,
				description:
					"In Google Chat: open the space → Apps & integrations → Webhooks → Add webhook, then copy the URL.",
			})
		case "microsoft-teams": {
			const problem =
				Str.trim(form.webhookUrl).length > 0 ? teamsWebhookUrlProblem(form.webhookUrl) : null
			return WebhookField(h, form, {
				name: "teams-webhook",
				label: "Workflows webhook URL",
				placeholder: isEditing
					? KEEP_WEBHOOK
					: "https://….environment.api.powerplatform.com/powerautomate/automations/direct/workflows/…",
				problem: problem === null ? null : TEAMS_WEBHOOK_URL_PROBLEM_MESSAGES[problem],
				description:
					'In Teams: open the channel → ⋯ → Workflows → "Post to a channel when a webhook request is received", then copy the URL. Leave the trigger\'s "Who can trigger the flow" on Anyone.',
			})
		}
		case "incident-io":
			return IncidentIoFields(h, form, isEditing)
		case "telegram":
			return TelegramFields(h, model, isEditing)
		case "webhook":
			return WebhookFields(h, form, isEditing)
		default:
			return []
	}
}
