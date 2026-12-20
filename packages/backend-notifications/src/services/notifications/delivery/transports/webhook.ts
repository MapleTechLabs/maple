import { createHmac } from "node:crypto"
import { deliveryIdempotencyKey } from "../idempotency"
import type { HttpTransport, RenderInput, SecretConfigOf } from "../Transport"

type Config = SecretConfigOf<"webhook">

/**
 * The customer's own endpoint. Unlike every other provider this ships the
 * canonical wire payload verbatim — the body is a published contract, and the
 * signature is computed over exactly the bytes sent, so consumers can verify it
 * by re-HMACing the raw request body. `idempotency-key` is the same on every attempt of one
 * delivery, including a second worker's resend after a stalled success write, so a receiver that
 * dedupes on it shows the alert once.
 */
export const webhookTransport: HttpTransport<Config> = {
	kind: "http",
	type: "webhook",
	peerService: "webhook",
	providerLabel: "Webhook",
	render: (input: RenderInput<Config>) => ({
		url: input.config.url,
		headers: {
			"content-type": "application/json",
			"x-maple-event-type": input.context.eventType,
			"x-maple-delivery-key": input.context.deliveryKey,
			"idempotency-key": deliveryIdempotencyKey(input.context),
			...(input.config.signingSecret
				? {
						"x-maple-signature": createHmac("sha256", input.config.signingSecret)
							.update(input.payloadJson)
							.digest("hex"),
					}
				: undefined),
		},
		body: input.payloadJson,
		// Customer-supplied host: this is exactly what the SSRF guard is for.
		guarded: true,
		// A tenant URL can carry the receiver's own token in its path (Slack-style
		// `/services/T/B/token`, Zapier hooks), so the path stays off spans.
		sensitivePath: true,
	}),
	ack: (input) => ({
		providerMessage: "Delivered to webhook",
		providerReference: input.context.dedupeKey,
	}),
}
