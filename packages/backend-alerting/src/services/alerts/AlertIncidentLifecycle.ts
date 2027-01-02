/**
 * Narrow alert incident lifecycle capability: manual incident resolution and idempotent alert-flow
 * incident actions (`flowAct`, `flowResolveRun`, `flowSilenced`).
 *
 * Uses payload/link projection (`makeAlertNotificationPayload`) and notification queueing
 * (`makeAlertIncidentNotifications`) without constructing rule evaluation or destination delivery
 * transports.
 */
import {
	type AlertFlowRunId,
	type AlertIncidentDocument,
	type AlertIncidentId,
	type AlertIncidentNotFoundError,
	type AlertIncidentResolvedError,
	type AlertPersistenceError,
	type AlertRuleId,
	type OrgId,
} from "@maple/domain/http"
import { Context, Effect, Layer } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { MobilePushService } from "@maple/backend-notifications/push/MobilePushService"
import type { FlowComponentOutcome } from "@maple/backend-alerting/status-pages/auto-incidents"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { makeAlertFlowActions, type AlertFlowActInput, type AlertFlowAction } from "./alert-flow-actions"
import { makeAlertIncidentServices } from "./alert-incident-services"
import type { AlertIncidentActor } from "./AlertIncidentAckService"
import { makeAlertNotificationPayload } from "@maple/backend-notifications/AlertNotificationPayload"
import { AlertReadModelsService } from "./AlertReadModelsService"
import { AlertRuntime } from "@maple/backend-notifications/AlertRuntime"

export type { AlertFlowActInput, AlertFlowAction } from "./alert-flow-actions"

export interface AlertIncidentLifecycleApi {
	/**
	 * Resolves an open incident by hand: the all-clear goes to everyone it notified, and its rule
	 * and group stay quiet until a healthy check or the 24-hour limit, whichever comes first.
	 */
	readonly resolveIncident: (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		actor: AlertIncidentActor,
	) => Effect.Effect<
		AlertIncidentDocument,
		AlertIncidentNotFoundError | AlertIncidentResolvedError | AlertPersistenceError
	>
	/**
	 * Actions in a run share one incident. Each node can act independently. A retried action
	 * is deduplicated by its phase-specific idempotencyKey, falling back to nodeId.
	 */
	readonly flowAct: (
		input: AlertFlowActInput,
		action: AlertFlowAction,
	) => Effect.Effect<
		/** `queued` counts deliveries, chains and status page writes; on a retry, a notify's first count, else null. */
		{
			readonly incidentId: AlertIncidentId
			readonly queued: number | null
			/** A status_page node's outcome; null for other actions. */
			readonly statusPage: FlowComponentOutcome | null
			/** A page node on an open incident whose chain no longer exists: nobody was paged. */
			readonly chainMissing: boolean
		},
		AlertPersistenceError
	>
	/** Resolves any incident belonging to `runId` (looked up by `flowRunId`, including status pages on retry). */
	readonly flowResolveRun: (
		orgId: OrgId,
		runId: AlertFlowRunId,
		note: string,
		recovered: boolean,
	) => Effect.Effect<void, AlertPersistenceError>
	/** Whether a silence covers the rule's group now: a flow gate's `silence` condition. */
	readonly flowSilenced: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		groupKey: string,
		atMs: number,
	) => Effect.Effect<{ readonly silenced: boolean; readonly maintenance: boolean }, AlertPersistenceError>
}

export class AlertIncidentLifecycle extends Context.Service<
	AlertIncidentLifecycle,
	AlertIncidentLifecycleApi
>()("@maple/backend/services/alerts/AlertIncidentLifecycle", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const env = yield* Env
		const runtime = yield* AlertRuntime
		const warehouse = yield* WarehouseQueryService
		const readModels = yield* AlertReadModelsService
		const mobilePush = yield* MobilePushService
		const orgProduct = yield* OrgProductService

		const notificationPayload = makeAlertNotificationPayload({
			appBaseUrl: env.MAPLE_APP_BASE_URL,
			orgProduct,
		})
		const { rulePersistence, notifications, incidentResolution } = makeAlertIncidentServices({
			database,
			env,
			runtime,
			warehouse,
			readModels,
			mobilePush,
			destinationDelivery: notificationPayload,
		})
		const flowActions = makeAlertFlowActions({
			database,
			runtime,
			rulePersistence,
			notifications,
			incidentResolution,
		})

		return {
			resolveIncident: incidentResolution.resolveIncident,
			flowAct: flowActions.flowAct,
			flowResolveRun: flowActions.flowResolveRun,
			flowSilenced: flowActions.flowSilenced,
		} satisfies AlertIncidentLifecycleApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				OrgProductService.layer,
				MobilePushService.layer,
				WarehouseQueryService.layer,
				AlertReadModelsService.layer,
			),
		),
	)
}
