/**
 * The delivery entry point: pick the transport for the destination, hand it the
 * shared render input, run it under the uniform wrapper.
 *
 * The `Match` is what makes the registry exhaustive — adding a member to
 * `DestinationSecretConfig` fails to compile here until it has a transport.
 * It also narrows the config to the exact member each transport declares, which
 * is why no transport re-discriminates on `type` and no `any` is needed to hold
 * the transports in one collection.
 */
import type { AlertDeliveryFailure } from "@maple/domain/http"
import { Effect, Match } from "effect"
import { renderTitleBody } from "../AlertDeliveryDispatch"
import { discordTransport } from "./transports/discord"
import { chatTransport } from "./transports/chat"
import { emailTransport } from "./transports/email"
import { googleChatTransport } from "./transports/google-chat"
import { incidentIoTransport } from "./transports/incident-io"
import { linearTransport } from "./transports/linear"
import { microsoftTeamsTransport } from "./transports/microsoft-teams"
import { pagerDutyTransport } from "./transports/pagerduty"
import { telegramTransport } from "./transports/telegram"
import { webhookTransport } from "./transports/webhook"
import type { HttpClient } from "effect/http"
import { runEffectTransport, runHttpTransport, type TransportRuntime } from "./runTransport"
import type { EffectTransportDeps, RenderInput, WithinLease } from "./Transport"
import type { DispatchContext, DispatchResult } from "./context"

export const dispatchDelivery = (
	context: DispatchContext,
	payloadJson: string,
	timeoutMs: number,
	linkUrl: string,
	chatUrl: string,
	/** `sendEmail` (the platform email channel) and `postChatAlert` (a chat connector). */
	deps: EffectTransportDeps,
	/** Bounds each send step: the whole request for one-shot providers, each member for email. */
	withinLease: WithinLease = (effect) => effect,
): Effect.Effect<DispatchResult, AlertDeliveryFailure, HttpClient.HttpClient> => {
	// Only PagerDuty has an acknowledge; the queue never sends one elsewhere, this keeps it so.
	if (context.eventType === "acknowledge" && context.secretConfig.type !== "pagerduty") {
		return Effect.succeed({
			providerMessage: "Skipped: acknowledgements are only sent to PagerDuty",
			providerReference: null,
			responseCode: null,
			skipped: true,
		})
	}
	const runtime: TransportRuntime = { timeoutMs }
	/**
	 * Resolved once here rather than by each provider: the template is a
	 * property of the rule and the destination TYPE, not of the transport's
	 * wire format.
	 */
	const templated = renderTitleBody(context, context.secretConfig.type, linkUrl, chatUrl)
	const productName = deps.brand?.name ?? "Maple"
	const shared = { context, linkUrl, productName, chatUrl, payloadJson, templated }
	const input = <Config>(config: Config): RenderInput<Config> => ({ config, ...shared })
	// Per member: members already emailed stay emailed, the rest are reported as not reached.
	const emailDeps: EffectTransportDeps = {
		...deps,
		sendEmail: (to, subject, html) => withinLease(deps.sendEmail(to, subject, html)),
	}

	return Match.value(context.secretConfig).pipe(
		Match.discriminatorsExhaustive("type")({
			pagerduty: (config) => withinLease(runHttpTransport(pagerDutyTransport, input(config), runtime)),
			webhook: (config) => withinLease(runHttpTransport(webhookTransport, input(config), runtime)),
			discord: (config) => withinLease(runHttpTransport(discordTransport, input(config), runtime)),
			telegram: (config) => withinLease(runHttpTransport(telegramTransport, input(config), runtime)),
			"google-chat": (config) =>
				withinLease(runHttpTransport(googleChatTransport, input(config), runtime)),
			"microsoft-teams": (config) =>
				withinLease(runHttpTransport(microsoftTeamsTransport, input(config), runtime)),
			"incident-io": (config) =>
				withinLease(runHttpTransport(incidentIoTransport, input(config), runtime)),
			email: (config) => runEffectTransport(emailTransport, input(config), emailDeps),
			chat: (config) => withinLease(runEffectTransport(chatTransport, input(config), deps)),
			linear: (config) => withinLease(runEffectTransport(linearTransport, input(config), deps)),
		}),
	)
}
