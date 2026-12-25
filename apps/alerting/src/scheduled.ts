/**
 * The alerting Worker's partitioned service layer graphs, single-target Effect Cluster handlers,
 * and remaining periodic batch ticks. Kept apart from `./worker.ts` so the backend graph loads
 * lazily on the first wake/fire rather than at Worker startup or deploy plan time.
 */
import { CostBudgetSourceLive } from "@maple/backend-cost/CostBudgetSource"
import { InvestigationAlertHooksLive } from "@maple/backend-alerting/InvestigationAlertHooksLive"
import { AlertDeliveryService } from "@maple/backend-alerting/AlertDeliveryService"
import { AlertsService, type AlertSchedulerLane } from "@maple/backend-alerting/AlertsService"
import { AnomalyDetectionService } from "@maple/backend-alerting/AnomalyDetectionService"
import { AlertMaintenanceWindowsService } from "@maple/backend-alerting/AlertMaintenanceWindowsService"
import { AnomalyAlertSource } from "@maple/backend-alerting/anomaly/AnomalyAlertSource"
import { AlertMemberNotifier } from "@maple/backend-alerting/AlertMemberNotifier"
import { SmartAlertsNotifier } from "@maple/backend-alerting/SmartAlertsNotifier"
import { SmartAlertsShadowService } from "@maple/backend-alerting/SmartAlertsShadowService"
import {
	listAlertingSeedTriggers,
	listOverdueAiAlertingTriggers,
} from "@maple/backend-alerting/alerting-cluster"
import { withManagedReadCircuit } from "@maple/backend-core/warehouse/managed-read-circuit"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import {
	AlertingClusterWake,
	type AlertingClusterTrigger,
	type AlertingClusterWakeApi,
} from "@maple/backend-platform/cluster-wake"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"
import {
	ApnsPrivateKey,
	GithubAppClientSecret,
	GithubAppPrivateKey,
	GithubAppWebhookSecret,
	LinearOAuthClientSecret,
	StatusDomainsApiToken,
} from "@maple/infra/secrets"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { EscalationService } from "@maple/backend-alerting/EscalationService"
import { AlertFlowRunner } from "@maple/backend-alerting/AlertFlowRunner"
import { FixVerificationTickService } from "@maple/backend-errors/FixVerificationTickService"
import { IncidentClassifier } from "@maple/backend-errors/IncidentClassifier"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import { ServiceMapRollupService } from "@maple/backend-observability/service-map/ServiceMapRollupService"
import { StatusPageCustomDomainsService } from "@maple/backend-alerting/status-pages/StatusPageCustomDomainsService"
import { StatusPagePublisher } from "@maple/backend-alerting/status-pages/StatusPagePublisher"
import { StatusPageReconciler } from "@maple/backend-alerting/status-pages/StatusPageReconciler"
import {
	type StatusPageBindings,
	StatusPageStore,
} from "@maple/backend-alerting/status-pages/StatusPageStore"
import { layerMapleDbConnection } from "@maple/backend-platform/pg-connection-source"
import { makeScheduledTicks } from "@maple/backend-platform/scheduled-tick"
import { withPgConnectionScope } from "@maple/backend-platform/pg-connection-scope"
import {
	EmailSender,
	type EmailSenderClient,
	type MapleDbConnection,
	type ObjectStore,
	SourceMapReadBucket,
} from "@maple/backend-platform/bindings"
import {
	StackSymbolicator,
	type StackSymbolicatorApi,
} from "@maple/backend-errors/sourcemaps/StackSymbolicator"
import { type ChatSessionNamespace, chatSessionsLayerIfBound } from "@maple/backend-platform/chat-sessions"
import { envPorts } from "@maple/backend-platform/env-ports"
import type {
	AlertDestinationId,
	AlertFlowRunId,
	AlertRuleId,
	ErrorIssueVerificationId,
	IssueEscalationId,
	OrgId,
	StatusPageId,
} from "@maple/primitives"
import { Cause, Clock, Effect, Layer, Number as Num, Option, Record as Rec } from "effect"
import { FetchHttpClient } from "effect/http"
import { deadlineFor, isLaneOf, scheduleFor, type LaneDeadline, type TickLane } from "./schedule.ts"
import type { AlertingWorkerEnv } from "./worker.ts"

/**
 * The status page publisher, only when its KV and R2 bindings exist on this Worker.
 */
const statusPagesLayerIfBound = (bindings: Option.Option<StatusPageBindings>) =>
	Option.match(bindings, {
		onNone: () => Layer.empty,
		onSome: ({ kv, bucket }) =>
			Layer.mergeAll(StatusPagePublisher.layer, StatusPageReconciler.layer).pipe(
				Layer.provide(StatusPageStore.fromBindings(kv, bucket)),
			),
	})

export const makeStackSymbolicator = (
	env: AlertingWorkerEnv,
	bucket: ObjectStore,
): Effect.Effect<StackSymbolicatorApi> =>
	Effect.service(StackSymbolicator).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(
			StackSymbolicator.layer.pipe(
				Layer.provide(Layer.succeed(SourceMapReadBucket, bucket)),
				Layer.provide(DatabasePgLive),
				Layer.provide(layerMapleDbConnection(env)),
			),
		),
	)

const stackSymbolicatorIfBound = (symbolicator: Option.Option<StackSymbolicatorApi>) =>
	Option.match(symbolicator, {
		onNone: () => Layer.empty,
		onSome: (api) => Layer.succeed(StackSymbolicator, api),
	})

const GithubAppSecretsLive = Layer.mergeAll(
	GithubAppClientSecret.layer,
	GithubAppPrivateKey.layer,
	GithubAppWebhookSecret.layer,
)

const clusterWakeLayerIfBound = (wake: Option.Option<AlertingClusterWakeApi>) =>
	Option.match(wake, {
		onNone: () => Layer.empty,
		onSome: (api) => Layer.succeed(AlertingClusterWake, api),
	})

const baseLayer = (
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
	chatSessions?: ChatSessionNamespace,
	clusterWake: Option.Option<AlertingClusterWakeApi> = Option.none(),
) => {
	const dbConnection = layerMapleDbConnection(env)
	const base = Layer.mergeAll(
		Env.layer,
		WarehouseConfig.layer,
		DatabasePgLive,
		EdgeCacheServiceLive,
		FetchHttpClient.layer,
	).pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				dbConnection,
				envPorts(env),
				chatSessionsLayerIfBound(chatSessions, env),
				clusterWakeLayerIfBound(clusterWake),
				Layer.succeed(EmailSender, email),
			),
		),
	)
	return { dbConnection, base }
}

const laneLayerFactories = (
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
	chatSessions?: ChatSessionNamespace,
	statusPages: Option.Option<StatusPageBindings> = Option.none(),
	symbolicator: Option.Option<StackSymbolicatorApi> = Option.none(),
	clusterWake: Option.Option<AlertingClusterWakeApi> = Option.none(),
) => {
	const { dbConnection, base } = baseLayer(env, email, chatSessions, clusterWake)
	const wakeLayer = clusterWakeLayerIfBound(clusterWake)
	const alertLane = () =>
		Layer.mergeAll(AlertsService.layer, IncidentClassifier.layer).pipe(
			Layer.provideMerge(CostBudgetSourceLive),
			Layer.provide(Layer.mergeAll(ApnsPrivateKey.layer, LinearOAuthClientSecret.layer)),
			Layer.provideMerge(base),
			Layer.provideMerge(wakeLayer),
			Layer.provideMerge(dbConnection),
		)
	const baseLane = () => base.pipe(Layer.provideMerge(dbConnection))
	return {
		ai_outbox_wake: baseLane,
		alert: alertLane,
		alert_long_query: alertLane,
		error: () =>
			Layer.mergeAll(
				ErrorsService.layer.pipe(
					Layer.provideMerge(InvestigationAlertHooksLive),
					Layer.provide(stackSymbolicatorIfBound(symbolicator)),
				),
				IncidentClassifier.layer,
			).pipe(
				Layer.provide(Layer.mergeAll(LinearOAuthClientSecret.layer, GithubAppSecretsLive)),
				Layer.provideMerge(base),
				Layer.provideMerge(dbConnection),
			),
		status_pages: () =>
			statusPagesLayerIfBound(statusPages).pipe(
				Layer.provide(StatusDomainsApiToken.layer),
				Layer.provideMerge(base),
				Layer.provideMerge(wakeLayer),
				Layer.provideMerge(dbConnection),
			),
		anomaly: () =>
			Layer.mergeAll(
				AnomalyDetectionService.layer,
				AnomalyAlertSource.layer,
				IncidentClassifier.layer,
			).pipe(Layer.provideMerge(base), Layer.provideMerge(wakeLayer), Layer.provideMerge(dbConnection)),
		service_map_rollup: () =>
			ServiceMapRollupService.layer.pipe(Layer.provideMerge(base), Layer.provideMerge(dbConnection)),
		maintenance_windows: () =>
			AlertMaintenanceWindowsService.layer.pipe(
				Layer.provideMerge(base),
				Layer.provideMerge(dbConnection),
			),
		cluster_reconcile: () =>
			SmartAlertsShadowService.layer.pipe(Layer.provideMerge(base), Layer.provideMerge(dbConnection)),
	}
}

type LaneLayerFactories = ReturnType<typeof laneLayerFactories>

export const layerTick = <L extends TickLane>(
	lane: L,
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
	chatSessions?: ChatSessionNamespace,
	statusPages: Option.Option<StatusPageBindings> = Option.none(),
	symbolicator: Option.Option<StackSymbolicatorApi> = Option.none(),
	clusterWake: Option.Option<AlertingClusterWakeApi> = Option.none(),
): ReturnType<LaneLayerFactories[L]> =>
	laneLayerFactories(env, email, chatSessions, statusPages, symbolicator, clusterWake)[
		lane
	]() as ReturnType<LaneLayerFactories[L]>

const { makeTick, catchFailure: catchTickFailure } = makeScheduledTicks({
	label: "Alerting",
	namespace: "maple.alerting",
	span: (key) => ({ name: `alerting.${key}_tick` }),
})
export { catchTickFailure }

const schedulerTick = (lane: AlertSchedulerLane, spanKey: string) =>
	makeTick(
		AlertsService.use((alerts) => alerts.runSchedulerTick(lane)),
		spanKey,
		(result) => ({
			evaluatedCount: result.evaluatedCount,
			processedCount: result.processedCount,
			evaluationFailureCount: result.evaluationFailureCount,
			warehouseUnavailableSkipCount: result.warehouseUnavailableSkipCount,
			deferredCount: result.deferredCount,
			deliveryFailureCount: result.deliveryFailureCount,
			alertChecksDroppedCount: result.alertChecksDroppedCount,
		}),
	)

/**
 * The one-minute safety net for work apps/ai writes: it cannot bind this Worker, so without this
 * sweep a missed wake waits for the hourly `cluster_reconcile`.
 */
const aiOutboxWakeTick = Effect.gen(function* () {
	const wake = yield* Effect.serviceOption(AlertingClusterWake)
	if (Option.isNone(wake)) return
	const database = yield* Database
	const now = yield* Clock.currentTimeMillis
	const triggers = yield* database.execute((db) => listOverdueAiAlertingTriggers(db, now))
	if (triggers.length === 0) return
	yield* Effect.forEach(
		triggers,
		(trigger) =>
			wake.value.trigger(trigger).pipe(
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("Failed to wake overdue AI outbox trigger").pipe(
								Effect.annotateLogs({
									triggerTag: trigger._tag,
									cause: summarizeCause(cause),
								}),
							),
				),
			),
		{ concurrency: 4, discard: true },
	)
}).pipe(
	Effect.withSpan("alerting.ai_outbox_wake"),
	Effect.catchCause((cause) =>
		Cause.hasInterruptsOnly(cause)
			? Effect.interrupt
			: Effect.logWarning("Overdue AI outbox wake scan failed").pipe(
					Effect.annotateLogs({ cause: summarizeCause(cause) }),
				),
	),
)

const errorTick = makeTick(
	ErrorsService.use((errors) => errors.runTick),
	"error",
	(result) => ({
		orgsProcessed: result.orgsProcessed,
		issuesTouched: result.issuesTouched,
		incidentsOpened: result.incidentsOpened,
		incidentsResolved: result.incidentsResolved,
		issuesReopened: result.issuesReopened,
		issuesArchived: result.issuesArchived,
		issuesDeleted: result.issuesDeleted,
		retentionRan: result.retentionRan,
		investigationsAbandoned: result.investigationsAbandoned,
	}),
)

const serviceMapRollupTick = makeTick(
	ServiceMapRollupService.use((rollup) => rollup.runRollupTick),
	"service_map_rollup",
	(result) => ({
		orgsProcessed: result.orgsProcessed,
		hoursRolledUp: result.hoursRolledUp,
		edgesWritten: result.edgesWritten,
		resolutionsWritten: result.resolutionsWritten,
		resolutionHoursChecked: result.resolutionHoursChecked,
		emptyResolutionHours: result.emptyResolutionHours,
		orgFailures: result.orgFailures,
	}),
)

const anomalyDetectionTick = makeTick(
	AnomalyDetectionService.use((anomalies) => anomalies.runTick),
	"anomaly",
	(result) => ({
		orgsProcessed: result.orgsProcessed,
		seriesEvaluated: result.seriesEvaluated,
		incidentsOpened: result.incidentsOpened,
		incidentsAttached: result.incidentsAttached,
		incidentsReopened: result.incidentsReopened,
		incidentsContinued: result.incidentsContinued,
		incidentsResolved: result.incidentsResolved,
		orgFailures: result.orgFailures,
	}),
)

const anomalyDefaultRulesTick = makeTick(
	AnomalyAlertSource.use((source) => source.backfillDefaultRules),
	"anomaly_default_rules",
	(created) => (created > 0 ? { defaultAnomalyRulesCreated: created } : undefined),
)

const anomalyTick = Effect.andThen(anomalyDetectionTick, anomalyDefaultRulesTick)

const maintenanceWindowsTick = makeTick(
	Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		const windows = yield* AlertMaintenanceWindowsService
		return yield* windows.materialize(nowMs)
	}),
	"maintenance_windows",
	(result) =>
		result.windows > 0
			? {
					maintenanceWindows: result.windows,
					maintenanceSilencesUpserted: result.silencesUpserted,
					maintenanceWindowFailures: result.failures,
					maintenanceWindowPages: result.pages,
					maintenanceWindowBudgetExhausted: result.budgetExhausted,
				}
			: undefined,
)

/**
 * Imports break-glass updates, repairs auto incidents, starts and completes maintenance whose
 * window began or ended, then publishes lagging snapshots and the heartbeat. Custom domain
 * polling runs on Effect Cluster (`CustomDomainEntity`) instead of this tick.
 */
const statusPagesTick = Effect.gen(function* () {
	const publisher = yield* Effect.serviceOption(StatusPagePublisher)
	const reconciler = yield* Effect.serviceOption(StatusPageReconciler)
	if (Option.isNone(publisher) || Option.isNone(reconciler)) {
		return yield* Effect.logInfo("Status page storage is not bound; skipping status page publishing")
	}
	yield* makeTick(reconciler.value.reconcileAll, "status_page_reconcile", (result) =>
		Num.sum(Num.sum(result.imported, result.cleared), result.failed) > 0
			? {
					statusPageImported: result.imported,
					statusPageCleared: result.cleared,
					statusPageFailures: result.failed,
				}
			: undefined,
	)
	yield* makeTick(reconciler.value.repairAutoIncidents, "status_page_repair", (repaired) =>
		repaired > 0 ? { statusPageAutoIncidentsRepaired: repaired } : undefined,
	)
	yield* makeTick(reconciler.value.advanceMaintenance, "status_page_maintenance", (advanced) =>
		advanced > 0 ? { statusPageMaintenanceAdvanced: advanced } : undefined,
	)
	const nowMs = yield* Clock.currentTimeMillis
	yield* makeTick(publisher.value.sweep(nowMs), "status_page_publish", (result) =>
		Num.sum(Num.sum(result.due, result.cleaned), result.cleanupsFailed) > 0
			? {
					statusPagesDue: result.due,
					statusPagesWritten: result.written,
					statusPagesUnchanged: result.unchanged,
					statusPageFailures: result.failed,
					statusPagesCleaned: result.cleaned,
					statusPageCleanupFailures: result.cleanupsFailed,
				}
			: undefined,
	)
})

const clusterReconcileNoopTick = Effect.void

const smartAlertsUnscoredTick = makeTick(
	SmartAlertsShadowService.use((shadow) => shadow.settleUnscored),
	"smart_alerts_unscored",
	(result) =>
		result.closedFor > 0
			? { smartAlertsUnscoredOrgs: result.orgs, smartAlertsClosedForOrgs: result.closedFor }
			: undefined,
)

/** Every periodic cron tick the alerting Worker still runs, by name. */
export const scheduledTicks = {
	aiOutboxWake: aiOutboxWakeTick,
	alert: schedulerTick("standard", "scheduler"),
	alertLongQuery: schedulerTick("long_query", "scheduler_long_query"),
	anomaly: anomalyTick,
	error: errorTick,
	maintenanceWindows: maintenanceWindowsTick,
	serviceMapRollup: serviceMapRollupTick,
	statusPages: statusPagesTick,
	clusterReconcile: clusterReconcileNoopTick,
	smartAlertsUnscored: smartAlertsUnscoredTick,
}

export type ScheduledTickName = keyof typeof scheduledTicks

export type ScheduledTickPrograms<R = never> = {
	readonly [Name in ScheduledTickName]: Effect.Effect<void, never, R>
}

export const scheduledTickNames: ReadonlyArray<ScheduledTickName> = Rec.keys(scheduledTicks)

export const tickProgramsFrom = <R>(
	make: (name: ScheduledTickName) => Effect.Effect<void, never, R>,
): ScheduledTickPrograms<R> => Rec.map(scheduledTicks, (_, name) => make(name))

const LANE_TICKS = {
	ai_outbox_wake: ["aiOutboxWake"],
	alert: ["alert"],
	alert_long_query: ["alertLongQuery"],
	error: ["error"],
	status_pages: ["statusPages"],
	anomaly: ["anomaly"],
	service_map_rollup: ["serviceMapRollup"],
	maintenance_windows: ["maintenanceWindows"],
	cluster_reconcile: ["clusterReconcile", "smartAlertsUnscored"],
} as const satisfies Record<TickLane, ReadonlyArray<ScheduledTickName>>

const laneProgram =
	<L extends TickLane>(lane: L) =>
	<R>(ticks: {
		readonly [K in (typeof LANE_TICKS)[L][number]]: Effect.Effect<void, never, R>
	}): Effect.Effect<void, never, R> =>
		Effect.forEach(LANE_TICKS[lane], (name: (typeof LANE_TICKS)[L][number]) => ticks[name], {
			discard: true,
		})

const withLaneDeadline = <R>(
	cron: string,
	lane: TickLane,
	deadline: LaneDeadline,
	effect: Effect.Effect<void, never, R>,
): Effect.Effect<void, never, R> =>
	effect.pipe(
		Effect.timeoutOrElse({
			duration: deadline,
			orElse: () =>
				Effect.logError("Alerting lane exceeded its deadline and was interrupted").pipe(
					Effect.annotateLogs({
						"maple.alerting.cron": cron,
						"maple.alerting.lane": lane,
						"maple.alerting.deadline": deadline,
					}),
				),
		}),
	)

export const selectLaneProgram = <R>(
	cron: string,
	lane: string,
	ticks: ScheduledTickPrograms<R>,
): Effect.Effect<void, never, R> => {
	const schedule = scheduleFor(cron)
	if (schedule === undefined || !isLaneOf(cron, lane)) {
		return Effect.logWarning("Skipping unknown alerting cron lane").pipe(
			Effect.annotateLogs({ cron, lane }),
		)
	}
	return withLaneDeadline(cron, lane, deadlineFor(schedule, lane), laneProgram(lane)(ticks))
}

// ── Single-target Effect Cluster handlers (each owns its own DB pool scope) ──────────────────

export interface AlertingClusterEnvDeps {
	readonly env: AlertingWorkerEnv
	readonly email: Option.Option<EmailSenderClient>
	readonly chatSessions?: ChatSessionNamespace
	readonly statusPages: Option.Option<StatusPageBindings>
	readonly clusterWake: Option.Option<AlertingClusterWakeApi>
}

type AlertingBaseServices = Layer.Success<ReturnType<typeof baseLayer>["base"]>

const runWake = <R, A, E, LE>(
	deps: AlertingClusterEnvDeps,
	serviceLayer: Layer.Layer<R, LE, AlertingBaseServices>,
	effect: Effect.Effect<A, E, R | AlertingBaseServices>,
) => {
	const { dbConnection, base } = baseLayer(deps.env, deps.email, deps.chatSessions, deps.clusterWake)
	const layer = serviceLayer.pipe(Layer.provideMerge(base), Layer.provideMerge(dbConnection))
	return withPgConnectionScope(effect).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

export const runFixVerificationWake = (
	deps: AlertingClusterEnvDeps,
	orgId: OrgId,
	verificationId: ErrorIssueVerificationId,
) =>
	runWake(
		deps,
		FixVerificationTickService.layer.pipe(
			Layer.provide(Layer.mergeAll(LinearOAuthClientSecret.layer, GithubAppSecretsLive)),
		),
		withManagedReadCircuit(
			FixVerificationTickService.use((service) => service.verifyOne(orgId, verificationId)),
		),
	)

export const runCustomDomainWake = (
	deps: AlertingClusterEnvDeps,
	input: {
		readonly orgId: OrgId
		readonly pageId: StatusPageId
		readonly hostname: string
		readonly revalidate: boolean
	},
) =>
	runWake(
		deps,
		StatusPageCustomDomainsService.layer.pipe(Layer.provide(StatusDomainsApiToken.layer)),
		StatusPageCustomDomainsService.use((service) =>
			service.pollOne(input.orgId, input.pageId, input.hostname, { revalidate: input.revalidate }),
		),
	)

export const layerAlertFlowWake = (deps: AlertingClusterEnvDeps) => {
	const { dbConnection, base } = baseLayer(deps.env, deps.email, deps.chatSessions, deps.clusterWake)
	return Layer.mergeAll(
		AlertFlowRunner.layer,
		IncidentClassifier.layer,
		statusPagesLayerIfBound(deps.statusPages),
	).pipe(
		Layer.provide(
			Layer.mergeAll(ApnsPrivateKey.layer, LinearOAuthClientSecret.layer, StatusDomainsApiToken.layer),
		),
		Layer.provideMerge(base),
		Layer.provideMerge(dbConnection),
	)
}

export const runAlertFlowWake = (
	deps: AlertingClusterEnvDeps,
	orgId: OrgId,
	runId: AlertFlowRunId,
	options?: { readonly force?: boolean },
) =>
	withPgConnectionScope(
		withManagedReadCircuit(AlertFlowRunner.use((runner) => runner.advanceById(orgId, runId, options))),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layerAlertFlowWake(deps)),
	)

/** What a drain needs: destinations, chat and phones, without rule evaluation or the warehouse. */
export const layerAlertDeliveryWake = AlertDeliveryService.layer.pipe(
	Layer.provide(Layer.mergeAll(ApnsPrivateKey.layer, LinearOAuthClientSecret.layer)),
)

export const runAlertDeliveryWake = (
	deps: AlertingClusterEnvDeps,
	orgId: OrgId,
	destinationId: AlertDestinationId,
	ruleId?: AlertRuleId,
) =>
	runWake(
		deps,
		layerAlertDeliveryWake,
		AlertDeliveryService.use((delivery) => delivery.drainDestination(orgId, destinationId, ruleId)),
	)

export const runAlertMemberDeliveryWake = (deps: AlertingClusterEnvDeps, orgId: OrgId) =>
	runWake(
		deps,
		AlertMemberNotifier.layer.pipe(Layer.provide(ApnsPrivateKey.layer)),
		AlertMemberNotifier.use((notifier) => notifier.drainForOrg(orgId)),
	)

export const runIssueEscalationWake = (
	deps: AlertingClusterEnvDeps,
	orgId: OrgId,
	escalationId: IssueEscalationId,
) =>
	runWake(
		deps,
		EscalationService.layer.pipe(Layer.provide(LinearOAuthClientSecret.layer)),
		EscalationService.use((escalations) => escalations.processById(orgId, escalationId)),
	)

export const runSmartAlertsWake = (deps: AlertingClusterEnvDeps, orgId: OrgId) =>
	runWake(
		deps,
		SmartAlertsNotifier.layer.pipe(
			Layer.provide(Layer.mergeAll(SmartAlertsShadowService.layer, LinearOAuthClientSecret.layer)),
		),
		withManagedReadCircuit(
			SmartAlertsNotifier.use((notifier) =>
				Effect.gen(function* () {
					const result = yield* notifier.notifyPending(orgId)
					if (result.failed > 0) {
						const now = yield* Clock.currentTimeMillis
						return { nextAtMs: Num.sum(now, 60_000) }
					}
					if (yield* notifier.hasPending(orgId)) {
						const now = yield* Clock.currentTimeMillis
						return { nextAtMs: Num.sum(now, 15_000) }
					}
					return { nextAtMs: null }
				}),
			),
		),
	)

export type SeedAlertingCluster = (triggers: ReadonlyArray<AlertingClusterTrigger>) => Effect.Effect<void>

/** Run the exact ticks for `lane` with ONLY `lane`'s services and secret layers. */
const runLane = (
	cron: string,
	lane: TickLane,
	deadline: LaneDeadline,
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient>,
	chatSessions: ChatSessionNamespace,
	statusPages: Option.Option<StatusPageBindings>,
	symbolicator: Option.Option<StackSymbolicatorApi>,
	clusterWake: Option.Option<AlertingClusterWakeApi>,
	seedCluster?: SeedAlertingCluster,
) => {
	const runWith = <L extends TickLane, R, E>(
		l: L,
		layer: Layer.Layer<R | MapleDbConnection | Layer.Success<typeof EdgeCacheServiceLive>, E>,
		ticks: { readonly [K in (typeof LANE_TICKS)[L][number]]: Effect.Effect<void, never, NoInfer<R>> },
	) =>
		withPgConnectionScope(
			withLaneDeadline(cron, l, deadline, withManagedReadCircuit(laneProgram(l)(ticks))),
		).pipe(
			// oxlint-disable-next-line effecttsgo/strict-effect-provide
			Effect.provide(layer),
		)
	const layers = laneLayerFactories(env, email, chatSessions, statusPages, symbolicator, clusterWake)
	switch (lane) {
		case "ai_outbox_wake":
			return runWith(lane, layers.ai_outbox_wake(), scheduledTicks)
		case "alert":
			return runWith(lane, layers.alert(), scheduledTicks)
		case "alert_long_query":
			return runWith(lane, layers.alert_long_query(), scheduledTicks)
		case "error":
			return runWith(lane, layers.error(), scheduledTicks)
		case "status_pages":
			return runWith(lane, layers.status_pages(), scheduledTicks)
		case "anomaly":
			return runWith(lane, layers.anomaly(), scheduledTicks)
		case "service_map_rollup":
			return runWith(lane, layers.service_map_rollup(), scheduledTicks)
		case "maintenance_windows":
			return runWith(lane, layers.maintenance_windows(), scheduledTicks)
		case "cluster_reconcile":
			return runWith(lane, layers.cluster_reconcile(), {
				smartAlertsUnscored: scheduledTicks.smartAlertsUnscored,
				clusterReconcile:
					seedCluster === undefined
						? Effect.void
						: Effect.gen(function* () {
								const database = yield* Database
								const now = yield* Clock.currentTimeMillis
								const triggers = yield* database
									.execute((db) => listAlertingSeedTriggers(db, now))
									.pipe(
										Effect.withSpan("alerting.cluster_reconcile.list_triggers"),
										Effect.catchCause((cause) =>
											Cause.hasInterruptsOnly(cause)
												? Effect.interrupt
												: Effect.logError(
														"Alerting cluster_reconcile failed to list seed triggers",
													).pipe(
														Effect.annotateLogs({
															lane: "cluster_reconcile",
															cause: summarizeCause(cause),
														}),
														Effect.as<ReadonlyArray<AlertingClusterTrigger>>([]),
													),
										),
									)
								yield* Effect.annotateCurrentSpan({
									"maple.cluster.seed_triggers": triggers.length,
								})
								yield* seedCluster(triggers)
							}).pipe(Effect.withSpan("alerting.cluster_reconcile")),
			})
	}
}

export const runScheduled = (
	cron: string,
	lane: string,
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient>,
	chatSessions: ChatSessionNamespace,
	statusPages: Option.Option<StatusPageBindings>,
	symbolicator: Option.Option<StackSymbolicatorApi> = Option.none(),
	clusterWake: Option.Option<AlertingClusterWakeApi> = Option.none(),
	seedCluster?: SeedAlertingCluster,
) => {
	const schedule = scheduleFor(cron)
	if (schedule === undefined || !isLaneOf(cron, lane)) {
		return Effect.logWarning("Skipping unknown alerting cron lane").pipe(
			Effect.annotateLogs({ cron, lane }),
		)
	}
	return runLane(
		cron,
		lane,
		deadlineFor(schedule, lane),
		env,
		email,
		chatSessions,
		statusPages,
		symbolicator,
		clusterWake,
		seedCluster,
	)
}
