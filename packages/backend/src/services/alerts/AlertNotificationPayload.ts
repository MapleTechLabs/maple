import {
	AlertDeliveryError,
	type AlertIncidentId,
	type AlertNotificationTemplate,
	type AlertRuleId,
	type OrgId,
} from "@maple/domain/http"
import { MAPLE_PRODUCT_ID, type ProductId } from "@maple/domain/product"
import { projectAlertLifecycleEvent } from "@maple/alerting-core"
import { DateTime, Effect, Option, Result } from "effect"
import { rebaseAppUrl } from "@maple/backend/platform/app-origins"
import type { OrgProductServiceApi } from "@maple/backend/services/org/OrgProductService"
import { buildAlertRuleUrl } from "./AlertDeliveryDispatch"
import type { DispatchContext as DeliveryDispatchContext } from "./delivery/context"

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

export const makeAlertNotificationPayload = (options: {
	readonly appBaseUrl: string
	/** Moves an org's links onto its product's dashboard and names its emails after it. */
	readonly orgProduct: OrgProductServiceApi
}) => {
	/** The org's product and dashboard base; links are composed on Maple's and moved here. */
	const orgLinks = (orgId: OrgId) =>
		Effect.map(options.orgProduct.links(orgId), (links) => ({
			...links,
			rebase: (url: string) => rebaseAppUrl(url, options.appBaseUrl, links.baseUrl),
		}))

	/** The incident's own page when there is one, else the service (or the alerts list). */
	const composeLinkUrl = (serviceLinkName: string | null, incidentId: string | null = null) =>
		incidentId !== null
			? `${options.appBaseUrl}/alerts/incidents/${encodeURIComponent(incidentId)}`
			: serviceLinkName
				? `${options.appBaseUrl}/services/${encodeURIComponent(serviceLinkName)}`
				: `${options.appBaseUrl}/alerts`

	const composeRuleUrl = (
		context: Pick<AlertDeliveryPayloadContext, "ruleId" | "eventType">,
		baseUrl: string = options.appBaseUrl,
	): string => buildAlertRuleUrl(baseUrl, context)

	const buildPayloadValue = (
		context: AlertDeliveryPayloadContext,
		tenantId: string,
		links: {
			readonly productId: ProductId
			readonly name: string
			readonly baseUrl: string
			readonly rebase: (url: string) => string
		},
	) =>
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
					...Option.match(Option.fromUndefinedOr(context.ruleSeverities), {
						onNone: () => undefined,
						onSome: (severities) => ({ severities }),
					}),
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
				linkUrl: links.rebase(context.linkUrl),
				chatUrl: composeRuleUrl(context, links.baseUrl),
				sentAt: DateTime.formatIso(DateTime.makeUnsafe(context.sentAtMs)),
				// A product org's alert names its product, so a card redrawn later (an ack) keeps it.
				...(links.productId === MAPLE_PRODUCT_ID ? undefined : { product: { name: links.name } }),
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
				readonly product?: { readonly name: string }
			}
		})

	const buildPayload = (context: AlertDeliveryPayloadContext, tenantId: OrgId) =>
		Effect.flatMap(orgLinks(tenantId), (links) =>
			Effect.fromResult(buildPayloadValue(context, tenantId, links)),
		).pipe(
			Effect.mapError(
				(cause) =>
					new AlertDeliveryError({
						message: `Unable to project lifecycle event for rule ${context.ruleId}`,
						cause,
					}),
			),
		)

	return {
		orgLinks,
		composeLinkUrl,
		composeRuleUrl,
		buildPayload,
	} as const
}

export type AlertNotificationPayload = ReturnType<typeof makeAlertNotificationPayload>
