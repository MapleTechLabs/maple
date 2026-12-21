import {
	AlertDeliveryAuthError,
	AlertDeliveryError,
	type AlertDeliveryFailure,
	AlertDeliveryRejectedError,
	AlertDeliveryTargetMissingError,
	AlertDestinationDecryptionError,
	AlertDestinationStoredConfigInvalidError,
	AlertValidationError,
	type AlertRuleId,
	type OrgId,
} from "@maple/domain/http"
import { Array as Arr, Context, Effect, Layer, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import { Env, type EnvApi } from "@maple/backend-platform/Env"
import { secretKeyringFromEnv, type SecretKeyring } from "@maple/backend-platform/SecretBox"
import { EmailService, type EmailServiceApi } from "@maple/backend-platform/EmailService"
import {
	emailBrandOf,
	OrgProductService,
	type OrgLinks,
	type OrgProductServiceApi,
} from "@maple/backend-core/org/OrgProductService"
import { ChatAlertPoster, type ChatAlertPosterApi } from "./ChatAlertPoster"
import { LinearIssueTracker } from "./LinearIssueTracker"
import {
	makeAlertNotificationPayload,
	type AlertDispatchContext,
	type AlertNotificationPayload,
} from "./AlertNotificationPayload"
import { dispatchDelivery as dispatchDeliveryImpl } from "./delivery/dispatch"
import { buildAlertDigestEmailContent } from "./alert-email"
import type { ChatDigestItem } from "./delivery/chat-digest"
import { emailMembers } from "./delivery/transports/email"
import type {
	DispatchContext as DeliveryDispatchContext,
	DispatchDestination,
	DispatchResult,
} from "./delivery/context"
import type { LinearDeliveryPort, WithinLease } from "./delivery/Transport"
import {
	hydrateDestinationRow,
	type DestinationPublicConfig,
	type DestinationSecretConfig,
	type StoredDestinationConfig,
} from "./AlertDestinationHydration"
import { AlertRuntime, type AlertRuntimeApi } from "./AlertRuntime"

export type { AlertDeliveryPayloadContext, AlertDispatchContext } from "./AlertNotificationPayload"

/** The destination columns delivery reads; any stored row shape satisfies it. */
export type DeliverableDestination = DispatchDestination & StoredDestinationConfig

export interface HydratedDeliverableDestination {
	readonly row: DeliverableDestination
	readonly publicConfig: DestinationPublicConfig
	readonly secretConfig: DestinationSecretConfig
}

export interface AlertDestinationDeliveryApi {
	readonly hydrateDestination: (
		row: DeliverableDestination,
	) => Effect.Effect<
		HydratedDeliverableDestination,
		AlertDestinationStoredConfigInvalidError | AlertDestinationDecryptionError
	>
	readonly composeLinkUrl: AlertNotificationPayload["composeLinkUrl"]
	readonly dispatchDelivery: (
		context: AlertDispatchContext,
		payloadJson: string,
		withinLease?: WithinLease,
	) => Effect.Effect<DispatchResult, AlertDeliveryFailure>
	/**
	 * Dispatches a non-rule notification (error issue, escalation, overdue finding) whose rebased
	 * `linkUrl` is also its `chatUrl` and is embedded in its custom JSON payload.
	 */
	readonly dispatchNotification: <E>(
		context: DeliveryDispatchContext,
		linkUrl: string,
		encodePayload: (linkUrl: string) => Effect.Effect<string, E>,
		withinLease?: WithinLease,
	) => Effect.Effect<DispatchResult, AlertDeliveryFailure | E>
	readonly dispatchEmailDigest: (
		destination: { readonly orgId: OrgId },
		members: ReadonlyArray<{ readonly email: string }>,
		ruleId: AlertRuleId,
		ruleName: string,
		isRuleDeleted: boolean,
		items: Arr.NonEmptyReadonlyArray<ChatDigestItem>,
		withinLease?: WithinLease,
	) => Effect.Effect<DispatchResult, AlertDeliveryFailure>
	readonly buildPayload: AlertNotificationPayload["buildPayload"]
	readonly sendImmediateNotification: (
		destinationRow: DeliverableDestination,
		context: Omit<AlertDispatchContext, "destination" | "publicConfig" | "secretConfig">,
	) => Effect.Effect<
		DispatchResult,
		AlertDeliveryFailure | AlertDestinationStoredConfigInvalidError | AlertDestinationDecryptionError
	>
	/** Returns a view bound to `runtime` so caller-supplied `AlertRuntime` overrides take effect. */
	readonly withRuntime: (runtime: AlertRuntimeApi) => AlertDestinationDeliveryApi
}

export const alertDestinationKeyringFromEnv = (
	env: EnvApi,
): Effect.Effect<SecretKeyring, AlertValidationError> =>
	secretKeyringFromEnv(env, (message) => new AlertValidationError({ message, details: [] }))

/** The destination's provider refused the delivery, as opposed to Maple failing to send it. */
export const isAlertDeliveryFailure = (error: unknown): error is AlertDeliveryFailure =>
	Schema.is(AlertDeliveryError)(error) ||
	Schema.is(AlertDeliveryAuthError)(error) ||
	Schema.is(AlertDeliveryTargetMissingError)(error) ||
	Schema.is(AlertDeliveryRejectedError)(error)

/** An email destination's send; permanent rejections stop retrying while transient errors stay retryable. */
export const emailDeliverySender =
	(email: EmailServiceApi, fromName?: string) => (to: string, subject: string, html: string) =>
		email
			.send(
				to,
				subject,
				html,
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(fromName), (name) => ({ fromName: name })),
				),
			)
			.pipe(
				Effect.mapError((error) =>
					error.permanent === true
						? new AlertDeliveryRejectedError({ message: error.message, destinationType: "email" })
						: new AlertDeliveryError({ message: error.message, destinationType: "email" }),
				),
			)

export const makeAlertDestinationDelivery = (options: {
	readonly keyring: SecretKeyring
	readonly appBaseUrl: string
	readonly runtime: AlertRuntimeApi
	readonly httpClient: HttpClient.HttpClient
	readonly email: EmailServiceApi
	readonly postChatAlert: ChatAlertPosterApi["post"]
	readonly linear: LinearDeliveryPort
	/** Moves an org's links onto its product's dashboard and names its emails after it. */
	readonly orgProduct: OrgProductServiceApi
}): AlertDestinationDeliveryApi => {
	const { orgLinks, composeLinkUrl, composeRuleUrl, buildPayload } = makeAlertNotificationPayload({
		appBaseUrl: options.appBaseUrl,
		orgProduct: options.orgProduct,
	})

	const hydrateDestination = Effect.fn("AlertDestinationDelivery.hydrateDestination")(function* (
		row: DeliverableDestination,
	) {
		const { publicConfig, secretConfig } = yield* hydrateDestinationRow(row, options.keyring, {
			onPublicConfigInvalid: (cause) =>
				new AlertDestinationStoredConfigInvalidError({
					message: "Stored destination config is invalid",
					destinationId: row.id,
					component: "public_config",
					cause,
				}),
			onDecryptFailure: () =>
				new AlertDestinationDecryptionError({
					message: "Failed to decrypt destination secret",
					destinationId: row.id,
				}),
			onSecretConfigInvalid: (cause) =>
				new AlertDestinationStoredConfigInvalidError({
					message: "Stored destination secret is invalid",
					destinationId: row.id,
					component: "secret_config",
					cause,
				}),
		})
		return { row, publicConfig, secretConfig } as const
	})

	const dispatchWithLinks = (
		context: DeliveryDispatchContext,
		payloadJson: string,
		links: Pick<OrgLinks, "name" | "fromName" | "emailMarkUrl">,
		linkUrl: string,
		chatUrl: string,
		withinLease?: WithinLease,
	): Effect.Effect<DispatchResult, AlertDeliveryFailure> => {
		const timeoutMs = options.runtime.deliveryTimeoutMs()
		return dispatchDeliveryImpl(
			context,
			payloadJson,
			timeoutMs,
			linkUrl,
			chatUrl,
			{
				sendEmail: emailDeliverySender(options.email, links.fromName),
				brand: emailBrandOf(links),
				postChatAlert: (post) => options.postChatAlert({ ...post, timeoutMs }),
				linear: options.linear,
			},
			withinLease,
		).pipe(Effect.provideService(HttpClient.HttpClient, options.httpClient))
	}

	const dispatchDelivery: AlertDestinationDeliveryApi["dispatchDelivery"] = (
		context,
		payloadJson,
		withinLease,
	) =>
		Effect.flatMap(orgLinks(context.destination.orgId), (links) => {
			const linkUrl = links.rebase(context.linkUrl)
			const chatUrl = context.isRuleDeleted === true ? linkUrl : composeRuleUrl(context, links.baseUrl)
			return dispatchWithLinks(context, payloadJson, links, linkUrl, chatUrl, withinLease)
		})

	const dispatchNotification: AlertDestinationDeliveryApi["dispatchNotification"] = (
		context,
		rawLinkUrl,
		encodePayload,
		withinLease,
	) =>
		Effect.gen(function* () {
			const links = yield* orgLinks(context.destination.orgId)
			const linkUrl = links.rebase(rawLinkUrl)
			const payloadJson = yield* encodePayload(linkUrl)
			return yield* dispatchWithLinks(context, payloadJson, links, linkUrl, linkUrl, withinLease)
		})

	/**
	 * One digest email for a burst of `ruleId`'s alerts to an email destination, sent to each of
	 * its members like a single alert, each send bounded by `withinLease`. A deleted rule's digest
	 * links to the alerts list, as its single all-clears do.
	 */
	const dispatchEmailDigest: AlertDestinationDeliveryApi["dispatchEmailDigest"] = (
		destination,
		members,
		ruleId,
		ruleName,
		isRuleDeleted,
		items,
		withinLease = (effect) => effect,
	) =>
		Effect.gen(function* () {
			const links = yield* orgLinks(destination.orgId)
			const ruleUrl = isRuleDeleted
				? links.rebase(composeLinkUrl(null))
				: composeRuleUrl({ ruleId, eventType: "trigger" }, links.baseUrl)
			const { subject, html } = yield* buildAlertDigestEmailContent(
				ruleName,
				items,
				ruleUrl,
				emailBrandOf(links),
			)
			const send = emailDeliverySender(options.email, links.fromName)
			return yield* emailMembers(members, subject, html, (to, s, h) => withinLease(send(to, s, h)))
		})

	const sendImmediateNotification = Effect.fn("AlertDestinationDelivery.sendImmediateNotification")(
		function* (
			destinationRow: DeliverableDestination,
			context: Omit<AlertDispatchContext, "destination" | "publicConfig" | "secretConfig">,
		) {
			const hydrated = yield* hydrateDestination(destinationRow)
			const fullContext: AlertDispatchContext = {
				destination: hydrated.row,
				publicConfig: hydrated.publicConfig,
				secretConfig: hydrated.secretConfig,
				...context,
			}
			const payload = yield* buildPayload(fullContext, destinationRow.orgId)
			const payloadJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
				payload,
			).pipe(
				Effect.mapError(
					(cause) =>
						new AlertDeliveryError({
							message: `Unable to encode the delivery payload for rule ${context.ruleId}`,
							cause,
						}),
				),
			)
			return yield* dispatchDelivery(fullContext, payloadJson)
		},
	)

	const withRuntime = (runtime: AlertRuntimeApi): AlertDestinationDeliveryApi =>
		runtime === options.runtime ? api : makeAlertDestinationDelivery({ ...options, runtime })

	const api: AlertDestinationDeliveryApi = {
		hydrateDestination,
		composeLinkUrl,
		dispatchDelivery,
		dispatchNotification,
		dispatchEmailDigest,
		buildPayload,
		sendImmediateNotification,
		withRuntime,
	}

	return api
}

const make = Effect.gen(function* () {
	const env = yield* Env
	const runtime = yield* AlertRuntime
	const httpClient = yield* HttpClient.HttpClient
	const email = yield* EmailService
	const chatAlertPoster = yield* ChatAlertPoster
	const linear = yield* LinearIssueTracker
	const orgProduct = yield* OrgProductService
	const keyring = yield* alertDestinationKeyringFromEnv(env)
	return makeAlertDestinationDelivery({
		keyring,
		appBaseUrl: env.MAPLE_APP_BASE_URL,
		runtime,
		httpClient,
		email,
		postChatAlert: chatAlertPoster.post,
		linear,
		orgProduct,
	})
})

export class AlertDestinationDelivery extends Context.Service<
	AlertDestinationDelivery,
	AlertDestinationDeliveryApi
>()("@maple/backend/services/alerts/AlertDestinationDelivery", { make }) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				ChatAlertPoster.layer,
				EmailService.layer,
				LinearIssueTracker.layer,
				OrgProductService.layer,
			),
		),
	)
}
