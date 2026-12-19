import {
	type AlertDeliveryFailure,
	type AlertDestinationId,
	type AlertDestinationNotFoundError,
	type AlertEvaluationResult,
	type AlertForbiddenError,
	type AlertPersistenceError,
	type AlertRuleDestinationNotFoundError,
	type AlertRuleDocument,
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
import {
	Array as Arr,
	Cause,
	Number as Num,
	Context,
	Effect,
	Fiber,
	Layer,
	Metric,
	Option,
	Ref,
} from "effect"
import * as AlertingMetrics from "@maple/backend/observability/AlertingMetrics"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { AlertingClusterWake } from "@maple/backend/platform/cluster-wake"
import { AuditTrailService } from "@maple/backend/services/audit-trail/AuditTrailService"
import { CostBudgetSource } from "@maple/backend/services/cost/CostBudgetSource"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { OrgClickHouseRuntimeConfig } from "@maple/backend/services/org/OrgClickHouseRuntimeConfig"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { MobilePushService } from "@maple/backend/services/push/MobilePushService"
import { SloAlertSource } from "@maple/backend/services/slos/SloAlertSource"
import { UptimeAlertSource } from "@maple/backend/services/uptime/UptimeAlertSource"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import * as Policy from "@maple/domain/policy"
import { withAlertEvaluationScope } from "@maple/query-engine/runtime"
import { makeAlertIncidentServices } from "./alert-incident-services"
import { isolate, type AlertDestinationStorageError } from "./alert-service-shared"
import { AlertMemberNotifier } from "./AlertMemberNotifier"
import { AlertReadModelsService } from "./AlertReadModelsService"
import type { AlertSchedulerLane } from "./AlertRuleModel"
import { AlertRuntime } from "./AlertRuntime"
import { AnomalyAlertSource } from "./anomaly/AnomalyAlertSource"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { AlertDestinationDelivery } from "./AlertDestinationDelivery"
import { AlertDelivery } from "./alert-delivery"
import { AlertEvaluation } from "./alert-evaluation"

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
	/**
	 * Single-destination delivery drain for the Effect Cluster `AlertDeliveryDestinationEntity`.
	 * Returns the earliest `scheduledAt` of any remaining retrying/pending rows, or `null`.
	 */
	readonly drainDestination: (
		orgId: OrgId,
		destinationId: AlertDestinationId,
	) => Effect.Effect<
		{ readonly nextAtMs: number | null },
		| AlertPersistenceError
		| AlertDeliveryFailure
		| AlertValidationError
		| AlertRuleNotFoundError
		| AlertDestinationNotFoundError
		| AlertRuleStoredConfigInvalidError
	>
}

export class AlertsService extends Context.Service<AlertsService, AlertsServiceApi>()(
	"@maple/backend/services/AlertsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const warehouse = yield* WarehouseQueryService
			const runtime = yield* AlertRuntime
			const now = runtime.now
			const deliveryFor = yield* AlertDelivery.make
			const { env, readModels, mobilePush, destinationDelivery, workerId, makeWorkers } = deliveryFor(
				database,
				runtime,
			)
			const shared = { database, runtime, warehouse, mobilePush, destinationDelivery }
			const incidents = makeAlertIncidentServices({ ...shared, env, readModels })
			const delivery = makeWorkers(incidents.rulePersistence, incidents.notifications)
			const evaluationFor = yield* AlertEvaluation.make
			const { scheduler, ruleOperations } = evaluationFor({ ...shared, ...incidents, workerId })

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
				// delivery dispatch (which sends the step immediately).
				if (ownsQueues) {
					yield* delivery.advanceEscalations().pipe(isolate("Escalation advance failed", {}))
				}
				const clusterWake = yield* Effect.serviceOption(AlertingClusterWake)
				const deliveryExit = yield* Effect.exit(
					ownsQueues
						? Option.match(clusterWake, {
								onNone: () => delivery.processQueuedDeliveries(),
								onSome: (wake) =>
									delivery.listDueDestinations().pipe(
										Effect.flatMap((due) =>
											Effect.forEach(
												due,
												(item) =>
													wake
														.trigger({
															_tag: "AlertDeliveryDestination",
															orgId: item.orgId,
															destinationId: item.destinationId,
														})
														.pipe(
															Effect.as(true),
															Effect.catchCause((cause) =>
																Cause.hasInterruptsOnly(cause)
																	? Effect.interrupt
																	: Effect.logWarning(
																			"Failed to wake AlertDeliveryDestinationEntity",
																		).pipe(
																			Effect.annotateLogs({
																				orgId: item.orgId,
																				destinationId:
																					item.destinationId,
																				cause: String(cause),
																			}),
																			Effect.as(false),
																		),
															),
														),
												{ concurrency: 4 },
											).pipe(
												Effect.tap((outcomes) =>
													Effect.annotateCurrentSpan(
														"maple.delivery.wakes_dispatched",
														Arr.filter(outcomes, (ok) => ok).length,
													),
												),
												Effect.map((outcomes) => ({
													// Entities drain notifications asynchronously; only wake dispatch failures count here.
													processedCount: 0,
													failureCount: Arr.filter(outcomes, (ok) => !ok).length,
												})),
											),
										),
									),
							})
						: Effect.succeed({ processedCount: 0, failureCount: 0 }),
				)
				const alertChecksDroppedCount = yield* joinCheckIngest
				yield* Effect.annotateCurrentSpan(
					"maple.alerting.alert_checks_dropped",
					alertChecksDroppedCount,
				)
				// People an escalation step paged, after the destinations the same step queued.
				if (ownsQueues) {
					if (Option.isSome(clusterWake)) {
						yield* delivery.listDueMemberOrgs.pipe(
							Effect.flatMap((orgs) =>
								Effect.forEach(
									orgs,
									(orgId) =>
										clusterWake.value
											.trigger({
												_tag: "AlertMemberNotifications",
												orgId,
											})
											.pipe(
												Effect.as(true),
												Effect.catchCause((cause) =>
													Cause.hasInterruptsOnly(cause)
														? Effect.interrupt
														: Effect.logWarning(
																"Failed to wake AlertMemberDeliveryEntity",
															).pipe(
																Effect.annotateLogs({
																	orgId,
																	cause: String(cause),
																}),
																Effect.as(false),
															),
												),
											),
									{ concurrency: 4 },
								).pipe(
									Effect.tap((outcomes) =>
										Effect.annotateCurrentSpan({
											"maple.escalation.member_wakes_dispatched": Arr.filter(
												outcomes,
												(ok) => ok,
											).length,
											"maple.escalation.member_wakes_failed": Arr.filter(
												outcomes,
												(ok) => !ok,
											).length,
										}),
									),
									Effect.asVoid,
								),
							),
							isolate("Escalation member cluster wake failed", {}),
						)
					} else {
						yield* delivery.drainMembers.pipe(isolate("Escalation member paging failed", {}))
					}
				}
				const deliveryResult = yield* deliveryExit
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

			const drainDestination: AlertsServiceApi["drainDestination"] = Effect.fn(
				"AlertsService.drainDestination",
			)(function* (orgId, destinationId) {
				return yield* delivery.processDestinationDeliveries(orgId, destinationId)
			})

			// `AlertsService.of(...)` can't be used here — referencing the class inside
			// its own `make` is a TS2506 circular base-expression error.
			return {
				updateRule: ruleOperations.updateRule,
				testRule: ruleOperations.testRule,
				previewRule: ruleOperations.previewRule,
				runSchedulerTick,
				drainDestination,
			} satisfies AlertsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				InvestigationStarter.layer,
				AlertMemberNotifier.layer,
				AlertDestinationDelivery.layer,
				OrgMembersService.layer,
				ChatAlertPoster.layer,
				MobilePushService.layer,
				OrgClickHouseRuntimeConfig.layer,
				WarehouseQueryService.layer,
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
