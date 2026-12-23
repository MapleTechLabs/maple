import { Schema } from "effect"
import { buildDiscordEmbeds, buildDiscordEmbedsFromTemplate } from "../../AlertDeliveryDispatch"
import { formatAlertHeadline, formatEventTypeLabel, hasSignalHeadline } from "../../alert-formatting"
import type { HttpTransport, RenderInput, SecretConfigOf } from "../Transport"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

type Config = SecretConfigOf<"discord">

// No idempotency: Discord webhook executes take no dedup key. In the alert delivery worker the send
// ledger stops a resend after a stalled success write, unless the ledger write was lost.
export const discordTransport: HttpTransport<Config> = {
	kind: "http",
	type: "discord",
	peerService: "discord",
	providerLabel: "Discord",
	render: (input: RenderInput<Config>) => {
		const { context, templated, linkUrl, productName } = input
		const embeds = templated
			? buildDiscordEmbedsFromTemplate(templated.title, templated.body, context, linkUrl, productName)
			: buildDiscordEmbeds(context, linkUrl, productName)
		return {
			url: input.config.webhookUrl,
			headers: { "content-type": "application/json" },
			// User-configured URL, and the webhook token lives IN the path — so it
			// is both SSRF-guarded and excluded from the span's url attributes.
			guarded: true,
			sensitivePath: true,
			body: encodeJson({
				username: `${productName} Alerts`,
				content:
					templated?.title ??
					context.card?.title ??
					(hasSignalHeadline(context.signalType)
						? `**${formatAlertHeadline(context)}**`
						: `**${context.ruleName}**: ${formatEventTypeLabel(context.eventType)}`),
				embeds,
			}),
		}
	},
	ack: (input) => ({
		providerMessage: "Delivered to Discord",
		// Discord's plain webhook POST returns 204 with an empty body, so there is
		// no message id to quote back. The dedupe key is the same correlation
		// handle every other provider reports.
		providerReference: input.context.dedupeKey,
	}),
}
