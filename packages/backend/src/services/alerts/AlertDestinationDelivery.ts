import {
	AlertDeliveryAuthError,
	AlertDeliveryError,
	type AlertDeliveryFailure,
	AlertDeliveryRejectedError,
	AlertDeliveryTargetMissingError,
	AlertDestinationDecryptionError,
	AlertDestinationStoredConfigInvalidError,
	AlertValidationError,
	type AlertNotificationTemplate,
	type AlertIncidentId,
	type AlertRuleId,
} from "@maple/domain/http"
import { projectAlertLifecycleEvent } from "@maple/alerting-core"
import { Effect, Result, Schema } from "effect"
import { HttpClient } from "effect/http"
import type { EnvApi } from "@maple/backend/platform/Env"
import { secretKeyringFromEnv, type SecretKeyring } from "@maple/backend/platform/SecretBox"
import type { EmailServiceApi } from "@maple/backend/platform/EmailService"
import type { ChatAlertPosterApi } from "./ChatAlertPoster"
import { buildAlertRuleUrl, type DispatchContext as DeliveryDispatchContext } from "./AlertDeliveryDispatch"
import { dispatchDelivery as dispatchDeliveryImpl } from "./delivery/dispatch"
import type { DispatchDestination, DispatchResult } from "./delivery/context"
import type { LinearDeliveryPort, WithinLease } from "./delivery/Transport"
import { hydrateDestinationRow, type StoredDestinationConfig } from "./AlertDestinationHydration"

/** The destination columns delivery reads; any stored row shape satisfies it. */
type DeliverableDestination = DispatchDestination & StoredDestinationConfig
import type { AlertRuntimeApi } from "./AlertRuntime"

export type AlertDispatchContext = Omit<
	DeliveryDispatchContext,
	"ruleId" | "incidentId" | "incidentStatus" | "sentAtMs"
> & {
	readonly ruleId: AlertRuleId
	readonly incidentId: AlertIncidentId | null
	readonly incidentStatus: DeliveryDispatchContext["incidentStatus"]
	readonly linkUrl: string
	/** The rule is gone (deleted while this was queued): no link may point at it. */
	readonly isRuleDeleted?: boolean
	readonly sentAtMs: number
}

export type AlertDeliveryPayloadContext = Omit<
	AlertDispatchContext,
	"deliveryKey" | "destination" | "publicConfig" | "secretConfig"
>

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

/** An email destination's send; a provider failure becomes the delivery error the queue retries. */
export const emailDeliverySender = (email: EmailServiceApi) => (to: string, subject: string, html: string) =>
	email
		.send(to, subject, html)
		.pipe(
			Effect.mapError(
				(error) => new AlertDeliveryError({ message: error.message, destinationType: "email" }),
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
}) => {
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

	/** The incident's own page when there is one, else the service (or the alerts list). */
	const composeLinkUrl = (serviceLinkName: string | null, incidentId: string | null = null) =>
		incidentId !== null
			? `${options.appBaseUrl}/alerts/incidents/${encodeURIComponent(incidentId)}`
			: serviceLinkName
				? `${options.appBaseUrl}/services/${encodeURIComponent(serviceLinkName)}`
				: `${options.appBaseUrl}/alerts`

	const composeRuleUrl = (context: Pick<AlertDispatchContext, "ruleId" | "eventType">): string =>
		buildAlertRuleUrl(options.appBaseUrl, context)

	const sendEmail = emailDeliverySender(options.email)

	const dispatchDelivery = (
		context: AlertDispatchContext,
		payloadJson: string,
		withinLease?: WithinLease,
	): Effect.Effect<DispatchResult, AlertDeliveryFailure> =>
		dispatchDeliveryImpl(
			context,
			payloadJson,
			options.runtime.deliveryTimeoutMs(),
			context.linkUrl,
			context.isRuleDeleted === true ? context.linkUrl : composeRuleUrl(context),
			{ sendEmail, postChatAlert: options.postChatAlert, linear: options.linear },
			withinLease,
		).pipe(Effect.provideService(HttpClient.HttpClient, options.httpClient))

	const buildPayloadValue = (context: AlertDeliveryPayloadContext, tenantId: string) =>
		Result.gen(function* () {
			const event = yield* projectAlertLifecycleEvent({
				tenantId,
				ruleId: context.ruleId,
				ruleName: context.ruleName,
				incidentId: context.incidentId,
				eventType: context.eventType,
				incidentStatus: context.incidentStatus,
				groupKey: context.groupKey,
				signalType: context.signalType,
				severity: context.severity,
				comparator: context.comparator,
				threshold: context.threshold,
				thresholdUpper: context.thresholdUpper,
				windowMinutes: context.windowMinutes,
				value: context.value,
				sampleCount: context.sampleCount,
				occurredAtMs: context.sentAtMs,
			})
			return {
				event,
				eventType: context.eventType,
				incidentId: context.incidentId,
				incidentStatus: context.incidentStatus,
				dedupeKey: context.dedupeKey,
				rule: {
					id: context.ruleId,
					name: context.ruleName,
					signalType: context.signalType,
					severity: context.severity,
					groupKey: context.groupKey,
					...(context.groupLabel == null ? undefined : { groupLabel: context.groupLabel }),
					comparator: context.comparator,
					threshold: context.threshold,
					thresholdUpper: context.thresholdUpper,
					windowMinutes: context.windowMinutes,
					...(context.ruleSeverities === undefined
						? undefined
						: { severities: context.ruleSeverities }),
				},
				peakSeverity: context.incidentPeakSeverity ?? null,
				observed: {
					value: context.value,
					sampleCount: context.sampleCount,
					...(context.detail == null ? undefined : { detail: context.detail }),
				},
				template: context.template ?? null,
				// Snapshotted at queue time, not re-derived at delivery: a retry an
				// hour later must show what the alert saw, not what has happened since.
				chart:
					context.sparkline || context.chartUrl
						? {
								...(context.sparkline ? { sparkline: context.sparkline } : undefined),
								...(context.chartUrl ? { url: context.chartUrl } : undefined),
							}
						: null,
				linkUrl: context.linkUrl,
				chatUrl: composeRuleUrl(context),
				sentAt: new Date(context.sentAtMs).toISOString(),
			} satisfies {
				readonly event: Result.Result.Success<ReturnType<typeof projectAlertLifecycleEvent>>
				readonly eventType: AlertDeliveryPayloadContext["eventType"]
				readonly incidentId: AlertIncidentId | null
				readonly incidentStatus: AlertDeliveryPayloadContext["incidentStatus"]
				readonly dedupeKey: string
				readonly rule: Record<string, unknown>
				readonly peakSeverity: AlertDeliveryPayloadContext["incidentPeakSeverity"] | null
				readonly observed: Record<string, unknown>
				readonly template: AlertNotificationTemplate | null
				readonly chart: {
					readonly sparkline?: string
					readonly url?: string
				} | null
				readonly linkUrl: string
				readonly chatUrl: string
				readonly sentAt: string
			}
		})

	const buildPayload = (context: AlertDeliveryPayloadContext, tenantId: string) =>
		Effect.suspend(() => Effect.fromResult(buildPayloadValue(context, tenantId))).pipe(
			Effect.mapError(
				(cause) =>
					new AlertDeliveryError({
						message: `Unable to project lifecycle event for rule ${context.ruleId}`,
						cause,
					}),
			),
		)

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

	return {
		hydrateDestination,
		composeLinkUrl,
		dispatchDelivery,
		buildPayload,
		sendImmediateNotification,
	} as const
}
