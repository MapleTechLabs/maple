/**
 * The alerting Worker's partitioned service layer graphs, single-target Effect Cluster handlers,
 * and remaining periodic batch ticks. Kept apart from `./worker.ts` so the backend graph loads
 * lazily on the first wake/fire rather than at Worker startup or deploy plan time.
 */
import { AlertsService, type AlertSchedulerLane } from "@maple/backend/services/alerts/AlertsService"
import { AnomalyDetectionService } from "@maple/backend/services/alerts/AnomalyDetectionService"
import { AlertMaintenanceWindowsService } from "@maple/backend/services/alerts/AlertMaintenanceWindowsService"
import { AnomalyAlertSource } from "@maple/backend/services/alerts/anomaly/AnomalyAlertSource"
import { AlertMemberNotifier } from "@maple/backend/services/alerts/AlertMemberNotifier"
import { SmartAlertsNotifier } from "@maple/backend/services/alerts/SmartAlertsNotifier"
import { SmartAlertsShadowService } from "@maple/backend/services/alerts/SmartAlertsShadowService"
import { listAlertingSeedTriggers } from "@maple/backend/services/alerts/alerting-cluster"
import { withManagedReadCircuit } from "@maple/backend/services/warehouse/managed-read-circuit"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import {
	AlertingClusterWake,
	type AlertingClusterTrigger,
	type AlertingClusterWakeApi,
} from "@maple/backend/platform/cluster-wake"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import {
	ApnsPrivateKey,
	GithubAppClientSecret,
	GithubAppPrivateKey,
	GithubAppWebhookSecret,
	LinearOAuthClientSecret,
	StatusDomainsApiToken,
} from "@maple/infra/secrets"
import { ErrorsService } from "@maple/backend/services/errors/ErrorsService"
import { EscalationService } from "@maple/backend/services/alerts/EscalationService"
import { AlertFlowRunner } from "@maple/backend/services/alerts/AlertFlowRunner"
import { FixVerificationTickService } from "@maple/backend/services/errors/FixVerificationTickService"
import { IncidentClassifier } from "@maple/backend/services/errors/IncidentClassifier"
import { DatabasePgLive } from "@maple/backend/platform/DatabasePgLive"
import { ServiceMapRollupService } from "@maple/backend/services/service-map/ServiceMapRollupService"
import { StatusPageCustomDomainsService } from "@maple/backend/services/status-pages/StatusPageCustomDomainsService"
import { StatusPagePublisher } from "@maple/backend/services/status-pages/StatusPagePublisher"
import { StatusPageReconciler } from "@maple/backend/services/status-pages/StatusPageReconciler"
import {
	type StatusPageBindings,
	StatusPageStore,
} from "@maple/backend/services/status-pages/StatusPageStore"
import { layerMapleDbConnection } from "@maple/backend/platform/pg-connection-source"
import { makeScheduledTicks } from "@maple/backend/platform/scheduled-tick"
import { withPgConnectionScope } from "@maple/backend/platform/pg-connection-scope"
import {
	EmailSender,
	type EmailSenderClient,
	type MapleDbConnection,
	type ObjectStore,
	SourceMapReadBucket,
} from "@maple/backend/platform/bindings"
import {
	StackSymbolicator,
	type StackSymbolicatorApi,
} from "@maple/backend/services/sourcemaps/StackSymbolicator"
import { type ChatSessionNamespace, chatSessionsLayerIfBound } from "@maple/backend/platform/chat-sessions"
import { envPorts } from "@maple/backend/platform/env-ports"
import {
	AlertDestinationId,
	AlertFlowRunId,
	ErrorIssueVerificationId,
	IssueEscalationId,
	OrgId,
	StatusPageId,
} from "@maple/primitives"
import { Cause, Clock, Effect, Layer, Number as Num, Option, Record as Rec, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { isLaneOf, scheduleFor, type TickLane } from "./schedule.ts"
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
	const base = Layer.mergeAll(Env.layer, DatabasePgLive, EdgeCacheServiceLive, FetchHttpClient.layer).pipe(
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
	return {
		alert: () =>
			Layer.mergeAll(AlertsService.layer, IncidentClassifier.layer).pipe(
				Layer.provide(Layer.mergeAll(ApnsPrivateKey.layer, LinearOAuthClientSecret.layer)),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		alert_long_query: () =>
			Layer.mergeAll(AlertsService.layer, IncidentClassifier.layer).pipe(
				Layer.provide(Layer.mergeAll(ApnsPrivateKey.layer, LinearOAuthClientSecret.layer)),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		error: () =>
			Layer.mergeAll(
				ErrorsService.layer.pipe(Layer.provide(stackSymbolicatorIfBound(symbolicator))),
				IncidentClassifier.layer,
			).pipe(
				Layer.provide(Layer.mergeAll(LinearOAuthClientSecret.layer, GithubAppSecretsLive)),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		status_pages: () =>
			statusPagesLayerIfBound(statusPages).pipe(
				Layer.provide(StatusDomainsApiToken.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		anomaly: () =>
			Layer.mergeAll(
				AnomalyDetectionService.layer,
				AnomalyAlertSource.layer,
				IncidentClassifier.layer,
			).pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		service_map_rollup: () =>
			ServiceMapRollupService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		maintenance_windows: () =>
			AlertMaintenanceWindowsService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		cluster_reconcile: () => base.pipe(Layer.provideMerge(dbConnection)),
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

/** Every periodic cron tick the alerting Worker still runs, by name. */
const scheduledTicks = {
	alert: schedulerTick("standard", "scheduler"),
	alertLongQuery: schedulerTick("long_query", "scheduler_long_query"),
	anomaly: anomalyTick,
	error: errorTick,
	maintenanceWindows: maintenanceWindowsTick,
	serviceMapRollup: serviceMapRollupTick,
	statusPages: statusPagesTick,
	clusterReconcile: clusterReconcileNoopTick,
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
	alert: ["alert"],
	alert_long_query: ["alertLongQuery"],
	error: ["error"],
	status_pages: ["statusPages"],
	anomaly: ["anomaly"],
	service_map_rollup: ["serviceMapRollup"],
	maintenance_windows: ["maintenanceWindows"],
	cluster_reconcile: ["clusterReconcile"],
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
	deadline: `${number} ${"seconds" | "minutes"}`,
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
	return withLaneDeadline(cron, lane, schedule.deadline, laneProgram(lane)(ticks))
}

// ── Single-target Effect Cluster handlers (each owns its own DB pool scope) ──────────────────

const decodeOrgId = Schema.decodeUnknownOption(OrgId)
const decodeVerificationId = Schema.decodeUnknownOption(ErrorIssueVerificationId)
const decodeStatusPageId = Schema.decodeUnknownOption(StatusPageId)
const decodeFlowRunId = Schema.decodeUnknownOption(AlertFlowRunId)
const decodeDestinationId = Schema.decodeUnknownOption(AlertDestinationId)
const decodeEscalationId = Schema.decodeUnknownOption(IssueEscalationId)

export interface AlertingClusterEnvDeps {
	readonly env: AlertingWorkerEnv
	readonly email: Option.Option<EmailSenderClient>
	readonly chatSessions?: ChatSessionNamespace
	readonly statusPages: Option.Option<StatusPageBindings>
	readonly clusterWake: Option.Option<AlertingClusterWakeApi>
}

export const runFixVerificationWake = (
	deps: AlertingClusterEnvDeps,
	orgIdRaw: string,
	verificationIdRaw: string,
) => {
	const orgId = decodeOrgId(orgIdRaw)
	const verificationId = decodeVerificationId(verificationIdRaw)
	if (Option.isNone(orgId) || Option.isNone(verificationId)) return Effect.succeed({ nextAtMs: null })
	const { dbConnection, base } = baseLayer(deps.env, deps.email, deps.chatSessions, deps.clusterWake)
	const layer = FixVerificationTickService.layer.pipe(
		Layer.provide(Layer.mergeAll(LinearOAuthClientSecret.layer, GithubAppSecretsLive)),
		Layer.provideMerge(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(
		withManagedReadCircuit(
			FixVerificationTickService.use((service) => service.verifyOne(orgId.value, verificationId.value)),
		),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- workflow activity boundary
		Effect.provide(layer),
	)
}

export const runCustomDomainWake = (
	deps: AlertingClusterEnvDeps,
	input: {
		readonly orgId: string
		readonly pageId: string
		readonly hostname: string
		readonly revalidate: boolean
	},
) => {
	const orgId = decodeOrgId(input.orgId)
	const pageId = decodeStatusPageId(input.pageId)
	if (Option.isNone(orgId) || Option.isNone(pageId)) return Effect.succeed({ nextAtMs: null })
	const { dbConnection, base } = baseLayer(deps.env, deps.email, deps.chatSessions, deps.clusterWake)
	const layer = StatusPageCustomDomainsService.layer.pipe(
		Layer.provide(StatusDomainsApiToken.layer),
		Layer.provide(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(
		StatusPageCustomDomainsService.use((service) =>
			service.pollOne(orgId.value, pageId.value, input.hostname, {
				revalidate: input.revalidate,
			}),
		),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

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
	orgIdRaw: string,
	runIdRaw: string,
	options?: { readonly force?: boolean },
) => {
	const orgId = decodeOrgId(orgIdRaw)
	const runId = decodeFlowRunId(runIdRaw)
	if (Option.isNone(orgId) || Option.isNone(runId)) return Effect.succeed({ nextWakeAt: null })
	const layer = layerAlertFlowWake(deps)
	return withPgConnectionScope(
		withManagedReadCircuit(
			AlertFlowRunner.use((runner) => runner.advanceById(orgId.value, runId.value, options)),
		),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

export const runAlertDeliveryWake = (
	deps: AlertingClusterEnvDeps,
	orgIdRaw: string,
	destinationIdRaw: string,
) => {
	const orgId = decodeOrgId(orgIdRaw)
	const destinationId = decodeDestinationId(destinationIdRaw)
	if (Option.isNone(orgId) || Option.isNone(destinationId)) return Effect.succeed({ nextAtMs: null })
	const { dbConnection, base } = baseLayer(deps.env, deps.email, deps.chatSessions, deps.clusterWake)
	const layer = Layer.mergeAll(AlertsService.layer, IncidentClassifier.layer).pipe(
		Layer.provide(Layer.mergeAll(ApnsPrivateKey.layer, LinearOAuthClientSecret.layer)),
		Layer.provide(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(
		AlertsService.use((alerts) => alerts.drainDestination(orgId.value, destinationId.value)),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

export const runAlertMemberDeliveryWake = (deps: AlertingClusterEnvDeps, orgIdRaw: string) => {
	const orgId = decodeOrgId(orgIdRaw)
	if (Option.isNone(orgId)) return Effect.succeed({ nextAtMs: null })
	const { dbConnection, base } = baseLayer(deps.env, deps.email, deps.chatSessions, deps.clusterWake)
	const layer = AlertMemberNotifier.layer.pipe(
		Layer.provide(ApnsPrivateKey.layer),
		Layer.provide(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(
		AlertMemberNotifier.use((notifier) => notifier.drainForOrg(orgId.value)),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

export const runIssueEscalationWake = (
	deps: AlertingClusterEnvDeps,
	orgIdRaw: string,
	escalationIdRaw: string,
) => {
	const orgId = decodeOrgId(orgIdRaw)
	const escalationId = decodeEscalationId(escalationIdRaw)
	if (Option.isNone(orgId) || Option.isNone(escalationId)) return Effect.succeed({ nextAtMs: null })
	const { dbConnection, base } = baseLayer(deps.env, deps.email, deps.chatSessions, deps.clusterWake)
	const layer = EscalationService.layer.pipe(
		Layer.provide(LinearOAuthClientSecret.layer),
		Layer.provide(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(
		EscalationService.use((escalations) => escalations.processById(orgId.value, escalationId.value)),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

export const runSmartAlertsWake = (deps: AlertingClusterEnvDeps, orgIdRaw: string) => {
	const orgId = decodeOrgId(orgIdRaw)
	if (Option.isNone(orgId)) return Effect.succeed({ nextAtMs: null })
	const { dbConnection, base } = baseLayer(deps.env, deps.email, deps.chatSessions, deps.clusterWake)
	const layer = SmartAlertsNotifier.layer.pipe(
		Layer.provide(Layer.mergeAll(SmartAlertsShadowService.layer, LinearOAuthClientSecret.layer)),
		Layer.provide(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(
		SmartAlertsNotifier.use((notifier) =>
			notifier
				.notifyPending(orgId.value)
				.pipe(
					Effect.flatMap((result): Effect.Effect<{ readonly nextAtMs: number | null }> =>
						result.failed > 0
							? Clock.currentTimeMillis.pipe(
									Effect.map((now) => ({ nextAtMs: Num.sum(now, 60_000) })),
								)
							: Effect.succeed({ nextAtMs: null }),
					),
				),
		),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

export type SeedAlertingCluster = (triggers: ReadonlyArray<AlertingClusterTrigger>) => Effect.Effect<void>

/** Run the exact ticks for `lane` with ONLY `lane`'s services and secret layers. */
const runLane = (
	cron: string,
	lane: TickLane,
	deadline: `${number} ${"seconds" | "minutes"}`,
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
		layer: Layer.Layer<R | MapleDbConnection, E>,
		ticks: { readonly [K in (typeof LANE_TICKS)[L][number]]: Effect.Effect<void, never, NoInfer<R>> },
	) =>
		withPgConnectionScope(
			withLaneDeadline(cron, l, deadline, withManagedReadCircuit(laneProgram(l)(ticks))),
		).pipe(
			// oxlint-disable-next-line effecttsgo/strict-effect-provide
			Effect.provide(Layer.merge(layer, EdgeCacheServiceLive)),
		)
	const layers = laneLayerFactories(env, email, chatSessions, statusPages, symbolicator, clusterWake)
	switch (lane) {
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
		schedule.deadline,
		env,
		email,
		chatSessions,
		statusPages,
		symbolicator,
		clusterWake,
		seedCluster,
	)
}
