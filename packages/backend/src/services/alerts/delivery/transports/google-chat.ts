import { DateTime, Option, pipe, Schema, Array as Arr, String as Str } from "effect"
import { replaceWith } from "@maple/strings"
import { alertsSignatureOf, buildSummaryLine } from "../../AlertDeliveryDispatch"
import {
	alertAccentColor,
	groupFieldOf,
	eventTypeEmoji,
	formatAlertHeadline,
	formatSeverityLabel,
	severityEmoji,
	truncate,
} from "../../alert-formatting"
import { deliveryIdempotencyKey } from "../idempotency"
import type { HttpTransport, RenderInput, SecretConfigOf } from "../Transport"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

type Config = SecretConfigOf<"google-chat">

/** A card's text budget: well under Google Chat's 32k message cap, so an alert is one message. */
const MAX_TEMPLATED_BODY_CHARS = 2000

/** Card text paragraphs take a small HTML subset, so every dynamic value is escaped first. */
const escapeHtml = (value: string): string =>
	Str.replace(
		/"/g,
		"&quot;",
	)(Str.replace(/>/g, "&gt;")(Str.replace(/</g, "&lt;")(Str.replace(/&/g, "&amp;")(value))))

/**
 * A template's Markdown in card HTML, the same subset Telegram gets: `**b**` and `[t](url)`, with
 * http(s) links only. Escaped first, so only the tags built here reach Google Chat.
 */
const markdownToCardHtml = (markdown: string): string =>
	pipe(
		escapeHtml(markdown),
		Str.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>"),
		replaceWith(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, text = "", url = "") =>
			/^https?:\/\//i.test(url) ? `<a href="${url}">${text}</a>` : match,
		),
		Str.replace(/\n/g, "<br>"),
	)

/** `<users/all>` is Google Chat mention syntax; a rule name or template must never ping a space. */
const neutralizeMentions = (value: string): string => Str.replace(/<(?=users\/)/gi, "<\u200B")(value)

const paragraph = (html: string) => ({ textParagraph: { text: html } })

/**
 * Replies land in the alert's own thread: `dedupeKey` is one per rule and group, so a resolve or
 * renotify sits under the trigger it answers. A space without threads posts it top-level.
 * `requestId` is messages.create's idempotency: a repeated id returns the message it already made.
 */
const deliveryUrl = (webhookUrl: string, requestId: string): string =>
	Option.liftThrowable(() => new URL(webhookUrl))().pipe(
		Option.match({
			onNone: () => webhookUrl,
			onSome: (url) => {
				url.searchParams.set("messageReplyOption", "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD")
				url.searchParams.set("requestId", requestId)
				return url.toString()
			},
		}),
	)

const buildGoogleChatMessage = (input: RenderInput<Config>) => {
	const { context, templated, linkUrl, chatUrl, productName } = input
	const accent = alertAccentColor(context.eventType, context.severity)
	const group = groupFieldOf(context)
	const title = templated?.title ?? `${eventTypeEmoji(context.eventType)} ${formatAlertHeadline(context)}`
	const lead = templated
		? markdownToCardHtml(truncate(templated.body, MAX_TEMPLATED_BODY_CHARS))
		: escapeHtml(buildSummaryLine(context, (value) => value))
	const footer = Arr.join(
		[
			...(context.sparkline ? [escapeHtml(context.sparkline)] : []),
			...(context.incidentId ? [`Incident ${escapeHtml(context.incidentId)}`] : []),
			...(context.sentAtMs != null ? [DateTime.formatIso(DateTime.makeUnsafe(context.sentAtMs))] : []),
		],
		"  \u{00B7}  ",
	)
	const details = templated
		? []
		: [
				{
					decoratedText: {
						topLabel: "Severity",
						text: `${severityEmoji(context.severity)} ${formatSeverityLabel(context.severity)}`,
					},
				},
				...(group == null ? [] : [{ decoratedText: { topLabel: "Group", text: escapeHtml(group) } }]),
			]
	return {
		// Shown in notifications and by clients that cannot draw cards. Not `text`, which Google
		// Chat renders above the card and so repeats the headline.
		fallbackText: neutralizeMentions(truncate(title, 300)),
		cardsV2: [
			{
				cardId: "maple-alert",
				card: {
					header: { title: truncate(title, 200), subtitle: alertsSignatureOf(productName) },
					sections: [
						{
							widgets: [
								paragraph(templated ? lead : `<font color="${accent}"><b>${lead}</b></font>`),
								...details,
								...(context.chartUrl
									? [
											{
												image: {
													imageUrl: context.chartUrl,
													altText: `${context.ruleName} over the alert window`,
												},
											},
										]
									: []),
								{
									buttonList: {
										buttons: [
											{
												text: `Open in ${productName}`,
												onClick: { openLink: { url: linkUrl } },
											},
											{
												text: `✨ Ask ${productName} AI`,
												onClick: { openLink: { url: chatUrl } },
											},
										],
									},
								},
								...(footer.length > 0
									? [paragraph(`<font color="#80868b">${footer}</font>`)]
									: []),
							],
						},
					],
				},
			},
		],
		thread: { threadKey: context.dedupeKey },
	}
}

export const googleChatTransport: HttpTransport<Config> = {
	kind: "http",
	type: "google-chat",
	peerService: "google-chat",
	providerLabel: "Google Chat",
	render: (input: RenderInput<Config>) => ({
		url: deliveryUrl(input.config.webhookUrl, deliveryIdempotencyKey(input.context)),
		headers: { "content-type": "application/json; charset=UTF-8" },
		// User-configured URL, checked at save time; the credential is in the query string, which
		// the span never records, so the path (a space id) is safe to annotate.
		guarded: true,
		sensitivePath: false,
		body: encodeJson(buildGoogleChatMessage(input)),
	}),
	describeStatus: (status) => {
		if (status === 401 || status === 403) {
			return "Google Chat rejected the webhook — it was revoked, or the space no longer allows apps"
		}
		if (status === 404) return "Google Chat webhook no longer exists — create a new one in the space"
		return null
	},
	ack: (input) => ({
		providerMessage: "Delivered to Google Chat",
		providerReference: input.context.dedupeKey,
	}),
}
