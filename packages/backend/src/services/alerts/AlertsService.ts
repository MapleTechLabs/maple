import {
	type AlertDeliveryFailure,
	type AlertDestinationNotFoundError,
	type AlertEvaluationResult,
	type AlertFlowRunId,
	type AlertForbiddenError,
	type AlertIncidentDocument,
	type AlertIncidentId,
	type AlertIncidentNotFoundError,
	type AlertIncidentResolvedError,
	type AlertPersistenceError,
	type AlertRuleDestinationNotFoundError,
	type AlertRuleDocument,
	type AlertRuleId,
	type AlertRuleNotFoundError,
	type AlertRulePreviewRequest,
	type AlertRulePreviewResponse,
	type AlertRuleStoredConfigInvalidError,
	type AlertRuleUpsertRequest,
	type AlertValidationError,
	type OrgId,
	type QueryEngineTimeoutError,
	type QueryEngineValidationError,
	type UserId,
	type WarehouseQueryPathError,
} from "@maple/domain/http"
import { Number as Num, Array as Arr, Context, Effect, Fiber, Layer, Metric, Option, Ref } from "effect"
import { HttpClient } from "effect/http"
import * as AlertingMetrics from "@maple/backend/observability/AlertingMetrics"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { EmailService } from "@maple/backend/platform/EmailService"
import { Env } from "@maple/backend/platform/Env"
import { AuditTrailService } from "@maple/backend/services/audit-trail/AuditTrailService"
import { CostBudgetSource } from "@maple/backend/services/cost/CostBudgetSource"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { ChatConnectorRegistry } from "@maple/backend/services/integrations/chat-outbound"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { MobilePushService } from "@maple/backend/services/push/MobilePushService"
import { SloAlertSource } from "@maple/backend/services/slos/SloAlertSource"
import type { FlowComponentOutcome } from "@maple/backend/services/status-pages/auto-incidents"
import { UptimeAlertSource } from "@maple/backend/services/uptime/UptimeAlertSource"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import * as Policy from "@maple/domain/policy"
import { withAlertEvaluationScope } from "@maple/query-engine/runtime"
import { makeAlertDeliveryWorker } from "./alert-delivery-worker"
import { makeAlertEscalationAdvancer } from "./alert-escalation-advancer"
import { makeAlertEvaluationProcessor } from "./alert-evaluation-processor"
import { makeAlertFlowActions, type AlertFlowActInput, type AlertFlowAction } from "./alert-flow-actions"
import { makeAlertIncidentNotifications } from "./alert-incident-notifications"
import { makeAlertIncidentResolution } from "./alert-incident-resolution"
import { makeAlertRuleClaims } from "./alert-rule-claims"
import { makeAlertRuleEvaluator } from "./alert-rule-evaluator"
import { makeAlertRuleOperations } from "./alert-rule-operations"
import { makeAlertScheduler } from "./alert-scheduler"
import { makeAlertSchedulerPrefetch } from "./alert-scheduler-prefetch"
import { isolate, type AlertDestinationStorageError } from "./alert-service-shared"
import { alertDestinationKeyringFromEnv, makeAlertDestinationDelivery } from "./AlertDestinationDelivery"
import type { AlertIncidentActor } from "./AlertIncidentAckService"
import { AlertMemberNotifier } from "./AlertMemberNotifier"
import { AlertReadModelsService } from "./AlertReadModelsService"
import type { AlertSchedulerLane } from "./AlertRuleModel"
import { makeAlertRulePersistence } from "./AlertRulesService"
import { AlertRuntime } from "./AlertRuntime"
import { AnomalyAlertSource } from "./anomaly/AnomalyAlertSource"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { LinearIssueTracker } from "./LinearIssueTracker"

export { AlertRuntime, type AlertRuntimeApi } from "./AlertRuntime"
export type { AlertSchedulerLane } from "./AlertRuleModel"
export { QUIET_AFTER_RESOLVE_CEILING_MS, interleaveAlertRulesByOrg } from "./alert-service-shared"
export type { AlertFlowActInput, AlertFlowAction } from "./alert-flow-actions"

export interface AlertsServiceApi {
	readonly updateRule: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		ruleId: AlertRuleDocument["id"],
		request: AlertRuleUpsertRequest,
	) => Effect.Effect<
		AlertRuleDocument,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertRuleNotFoundError
		| AlertRuleDestinationNotFoundError
		| AlertRuleStoredConfigInvalidError
	>
	readonly testRule: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: AlertRuleUpsertRequest,
		sendNotification?: boolean,
	) => Effect.Effect<
		AlertEvaluationResult,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertRuleDestinationNotFoundError
		| AlertDeliveryFailure
		| AlertDestinationStorageError
		| QueryEngineValidationError
		| QueryEngineTimeoutError
		| WarehouseQueryPathError
	>
	/**
	 * `permissions` gate raw-SQL previews only: preview itself needs just `alerts:read`,
	 * but replaying a raw_query rule executes user-authored ClickHouse, which takes
	 * `alerts:manage` and `query:sql` as `createRule`/`testRule` do.
	 */
	readonly previewRule: (
		orgId: OrgId,
		permissions: Policy.Grants,
		request: AlertRulePreviewRequest,
	) => Effect.Effect<
		AlertRulePreviewResponse,
		| AlertValidationError
		| AlertForbiddenError
		| QueryEngineValidationError
		| QueryEngineTimeoutError
		| WarehouseQueryPathError
	>
	/**
	 * Resolves an open incident by hand: the all-clear goes to everyone it notified, and its rule
	 * and group open nothing until one clean healthy check.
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
	 * An alert flow's action: opens the run's incident if it has none (one per run), then queues
	 * the notification or starts the chain. Idempotent per run, so a retried tick acts once.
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
		},
		AlertPersistenceError
	>
	/** Resolves a flow's incident and its status page incidents; already resolved is fine. */
	readonly flowResolve: (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		note: string,
	) => Effect.Effect<void, AlertPersistenceError>
	/** Resolves any incident belonging to `runId` (looked up by `flowRunId`, including status pages on retry). */
	readonly flowResolveRun: (
		orgId: OrgId,
		runId: AlertFlowRunId,
		note: string,
	) => Effect.Effect<void, AlertPersistenceError>
	/** Whether a silence covers the rule's group now: a flow gate's `silence` condition. */
	readonly flowSilenced: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		groupKey: string,
		atMs: number,
	) => Effect.Effect<{ readonly silenced: boolean; readonly maintenance: boolean }, AlertPersistenceError>
	readonly runSchedulerTick: (lane?: AlertSchedulerLane) => Effect.Effect<
		{
			readonly evaluatedCount: number
			readonly processedCount: number
			readonly evaluationFailureCount: number
			readonly warehouseUnavailableSkipCount: number
			readonly deferredCount: number
			readonly deliveryFailureCount: number
			readonly alertChecksDroppedCount: number
		},
		| AlertPersistenceError
		| AlertDeliveryFailure
		| AlertValidationError
		| AlertRuleNotFoundError
		| AlertDestinationNotFoundError
		| AlertRuleStoredConfigInvalidError
		// Note: warehouse tagged errors flow up from evaluateRule but are caught
		// inside the per-rule Effect.catch in the scheduler tick, so the tick
		// itself never surfaces them.
	>
}

export class AlertsService extends Context.Service<AlertsService, AlertsServiceApi>()(
	"@maple/backend/services/AlertsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const env = yield* Env
			const readModels = yield* AlertReadModelsService
			const queryEngine = yield* QueryEngineService
			const warehouse = yield* WarehouseQueryService
			const runtime = yield* AlertRuntime
			const uptimeAlerts = yield* UptimeAlertSource
			const sloAlerts = yield* SloAlertSource
			const auditTrail = yield* AuditTrailService
			const costBudgets = yield* CostBudgetSource
			const anomalyAlerts = yield* AnomalyAlertSource
			const httpClient = yield* HttpClient.HttpClient
			const email = yield* EmailService
			const orgChSettings = yield* OrgClickHouseSettingsService
			const chatAlertPoster = yield* ChatAlertPoster
			const memberNotifier = yield* AlertMemberNotifier
			const orgMembers = yield* OrgMembersService
			const chatConnectors = yield* ChatConnectorRegistry
			// Connectors a page can reach a person through; the rest are not paged at all.
			const directMessageConnectors = new Set(
				Arr.flatMap(chatConnectors, (connector) =>
					connector.outbound.directMessages === true ? [connector.id] : [],
				),
			)
			const mobilePush = yield* MobilePushService
			const keyring = yield* alertDestinationKeyringFromEnv(env)
			const destinationDelivery = makeAlertDestinationDelivery({
				keyring,
				appBaseUrl: env.MAPLE_APP_BASE_URL,
				runtime,
				httpClient,
				email,
				postChatAlert: chatAlertPoster.post,
				linear: yield* LinearIssueTracker,
				orgProduct: yield* OrgProductService,
			})
			// Starts the investigation for issues created from freshly opened incidents.
			const starter = yield* InvestigationStarter
			const now = runtime.now
			const workerId = runtime.makeUuid()
			const rulePersistence = makeAlertRulePersistence({ database, runtime })

			const ruleClaims = makeAlertRuleClaims({ database, warehouse })
			const evaluator = makeAlertRuleEvaluator({
				runtime,
				uptimeAlerts,
				anomalyAlerts,
				sloAlerts,
				costBudgets,
				auditTrail,
				queryEngine,
			})
			const notifications = makeAlertIncidentNotifications({
				database,
				env,
				runtime,
				warehouse,
				readModels,
				mobilePush,
				destinationDelivery,
			})
			const deliveryWorker = makeAlertDeliveryWorker({
				database,
				runtime,
				workerId,
				destinationDelivery,
				chatAlertPoster,
				notifications,
			})
			const escalationAdvancer = makeAlertEscalationAdvancer({
				database,
				runtime,
				orgMembers,
				directMessageConnectors,
				normalizeRuleRow: rulePersistence.normalizeRuleRow,
				notifications,
			})
			const incidentResolution = makeAlertIncidentResolution({
				database,
				runtime,
				rulePersistence,
				ruleClaims,
				notifications,
			})
			const flowActions = makeAlertFlowActions({
				database,
				runtime,
				rulePersistence,
				notifications,
				incidentResolution,
			})
			const evaluationProcessor = makeAlertEvaluationProcessor({
				database,
				runtime,
				starter,
				ruleClaims,
				notifications,
				incidentResolution,
			})
			const ruleOperations = makeAlertRuleOperations({
				database,
				runtime,
				queryEngine,
				warehouse,
				anomalyAlerts,
				destinationDelivery,
				rulePersistence,
				notifications,
				evaluator,
				incidentResolution,
			})
			const schedulerPrefetch = makeAlertSchedulerPrefetch({
				database,
				runtime,
				warehouse,
			})
			const scheduler = makeAlertScheduler({
				database,
				runtime,
				workerId,
				orgChSettings,
				mobilePush,
				uptimeAlerts,
				rulePersistence,
				ruleClaims,
				evaluator,
				evaluationProcessor,
				incidentResolution,
				schedulerPrefetch,
			})

			// Deliveries drain even when evaluation fails, so a broken rule pass
			// never holds back notifications already queued. The failure is raised
			// after the drain.
			const runSchedulerTick = Effect.fn("AlertsService.runSchedulerTick")(function* (
				lane: AlertSchedulerLane = "standard",
			) {
				const tickStart = yield* now
				// The standard lane runs every minute, so it alone also advances escalations, drains
				// deliveries (on its own 20s budget) and pages members; the long-query lane only evaluates.
				const ownsQueues = lane === "standard"
				const checkIngest = yield* Ref.make(Option.none<Fiber.Fiber<number>>())
				const evaluation = yield* Effect.exit(scheduler.evaluateScheduledRules(lane, checkIngest))
				// The alert_checks ingest runs beside the drain and is joined even when the drain fails,
				// so no write outlives the tick.
				const joinCheckIngest = Effect.flatMap(Ref.get(checkIngest), (fiber) =>
					Option.match(fiber, { onNone: () => Effect.succeed(0), onSome: Fiber.join }),
				)
				// Escalations advance after evaluation (which may have resolved an incident) and before
				// the drain (which then sends the step this tick).
				if (ownsQueues) {
					yield* escalationAdvancer
						.advanceEscalations()
						.pipe(isolate("Escalation advance failed", {}))
				}
				const delivery = yield* Effect.exit(
					ownsQueues
						? deliveryWorker.processQueuedDeliveries()
						: Effect.succeed({ processedCount: 0, failureCount: 0 }),
				)
				const alertChecksDroppedCount = yield* joinCheckIngest
				yield* Effect.annotateCurrentSpan(
					"maple.alerting.alert_checks_dropped",
					alertChecksDroppedCount,
				)
				// People an escalation step paged, after the destinations the same step queued.
				if (ownsQueues) {
					yield* memberNotifier.drain.pipe(isolate("Escalation member paging failed", {}))
				}
				const deliveryResult = yield* delivery
				const evaluated = yield* evaluation
				yield* Effect.annotateCurrentSpan("maple.alerting.rules_deferred", evaluated.deferredCount)
				const currentTimeMs = yield* now
				yield* Metric.update(AlertingMetrics.tickDurationMs, Num.subtract(currentTimeMs, tickStart))
				return {
					...evaluated,
					processedCount: deliveryResult.processedCount,
					deliveryFailureCount: deliveryResult.failureCount,
					alertChecksDroppedCount,
				}
			}, withAlertEvaluationScope)

			// `AlertsService.of(...)` can't be used here — referencing the class inside
			// its own `make` is a TS2506 circular base-expression error.
			return {
				updateRule: ruleOperations.updateRule,
				testRule: ruleOperations.testRule,
				previewRule: ruleOperations.previewRule,
				resolveIncident: incidentResolution.resolveIncident,
				flowAct: flowActions.flowAct,
				flowResolve: flowActions.flowResolve,
				flowResolveRun: flowActions.flowResolveRun,
				flowSilenced: flowActions.flowSilenced,
				runSchedulerTick,
			} satisfies AlertsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				InvestigationStarter.layer,
				AlertMemberNotifier.layer,
				OrgProductService.layer,
				OrgMembersService.layer,
				ChatAlertPoster.layer,
				LinearIssueTracker.layer,
				MobilePushService.layer,
				OrgClickHouseSettingsService.layer,
				WarehouseQueryService.layer,
				EmailService.layer,
				QueryEngineService.layer,
				AlertReadModelsService.layer,
				UptimeAlertSource.layer,
				SloAlertSource.layer,
				AnomalyAlertSource.layer,
				AuditTrailService.layer,
				CostBudgetSource.layer,
			),
		),
	)
}
