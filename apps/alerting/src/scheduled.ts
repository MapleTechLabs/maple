/**
 * The core alerting ticks and their cron routing, kept apart from the Worker shell
 * (`./worker.ts`) so the schedule and its concurrency groups can be
 * characterized without acquiring production drivers — and so the backend layer
 * graph this file drags in is imported on the first fire, not at startup and
 * not in the deploy process, where the Worker's init also runs.
 */
import { AlertsService, type AlertSchedulerLane } from "@maple/backend/services/alerts/AlertsService"
import { AnomalyDetectionService } from "@maple/backend/services/alerts/AnomalyDetectionService"
import { AlertMaintenanceWindowsService } from "@maple/backend/services/alerts/AlertMaintenanceWindowsService"
import { AnomalyAlertSource } from "@maple/backend/services/alerts/anomaly/AnomalyAlertSource"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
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
import { summarizeCause } from "@maple/backend/platform/describe-cause"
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
import { Cause, Clock, Effect, Layer, Option, Array as Arr, Record as Rec } from "effect"
import { FetchHttpClient } from "effect/http"
import { isLaneOf, scheduleFor, type TickLane } from "./schedule.ts"
import type { AlertingWorkerEnv } from "./worker.ts"

/**
 * The status page publisher, only when its KV and R2 bindings exist on this Worker. Custom domains
 * ride along: unavailable (a no-op poll) where the Cloudflare for SaaS zone is not configured.
 */
const statusPagesLayerIfBound = (bindings: Option.Option<StatusPageBindings>) =>
	Option.match(bindings, {
		onNone: () => Layer.empty,
		onSome: ({ kv, bucket }) =>
			Layer.mergeAll(
				Layer.mergeAll(StatusPagePublisher.layer, StatusPageReconciler.layer).pipe(
					Layer.provide(StatusPageStore.fromBindings(kv, bucket)),
				),
				StatusPageCustomDomainsService.layer,
			),
	})

/**
 * The symbolicator over the read-only source map bucket, built once per isolate by the shell
 * (`worker.ts`) so its caches outlive a tick. Its database holds only the connection string;
 * each execute uses the running lane's connection scope.
 */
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

/** Source-mapped grouping keys, only where the shell bound the source map bucket. */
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

const laneLayerFactories = (
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
	chatSessions?: ChatSessionNamespace,
	statusPages: Option.Option<StatusPageBindings> = Option.none(),
	symbolicator: Option.Option<StackSymbolicatorApi> = Option.none(),
) => {
	const dbConnection = layerMapleDbConnection(env)
	const base = Layer.mergeAll(Env.layer, DatabasePgLive, EdgeCacheServiceLive, FetchHttpClient.layer).pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				dbConnection,
				envPorts(env),
				chatSessionsLayerIfBound(chatSessions, env),
				Layer.succeed(EmailSender, email),
			),
		),
	)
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
				FixVerificationTickService.layer,
				IncidentClassifier.layer,
			).pipe(
				Layer.provide(Layer.mergeAll(LinearOAuthClientSecret.layer, GithubAppSecretsLive)),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		escalation: () =>
			Layer.mergeAll(
				EscalationService.layer,
				// One AlertsService for the flow runner's actions.
				AlertFlowRunner.layer.pipe(Layer.provideMerge(AlertsService.layer)),
				// Read by `maybeEnqueueTriage` when present.
				IncidentClassifier.layer,
				statusPagesLayerIfBound(statusPages),
			).pipe(
				Layer.provide(
					Layer.mergeAll(
						ApnsPrivateKey.layer,
						LinearOAuthClientSecret.layer,
						StatusDomainsApiToken.layer,
					),
				),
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
	}
}

type LaneLayerFactories = ReturnType<typeof laneLayerFactories>

/**
 * The tick graph for one placed lane. Deliberately without a tracer or logger of its
 * own: those come from the SDK the Worker bridge builds into each fire's
 * scope (`WorkerTelemetry` on the shell's init), and a layer here that
 * provided either would shadow them — `worker-telemetry.test.ts` pins that
 * a tick's spans still reach the export.
 */
export const layerTick = <L extends TickLane>(
	lane: L,
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
	chatSessions?: ChatSessionNamespace,
	statusPages: Option.Option<StatusPageBindings> = Option.none(),
	symbolicator: Option.Option<StackSymbolicatorApi> = Option.none(),
): ReturnType<LaneLayerFactories[L]> =>
	laneLayerFactories(env, email, chatSessions, statusPages, symbolicator)[lane]() as ReturnType<
		LaneLayerFactories[L]
	>

/**
 * Standard tick failure isolation. A broken tick must not fail the whole scheduled
 * invocation, so genuine failures are logged and swallowed — but interrupt-only causes
 * (isolate teardown) are re-raised so the shell can treat them as a cancelled fire instead
 * of logging a phantom tick failure. Mirrors the per-org guards inside the tick services.
 */
export const catchTickFailure = (label: string) =>
	Effect.catchCause((cause: Cause.Cause<unknown>) =>
		Cause.hasInterruptsOnly(cause)
			? Effect.interrupt
			: Effect.logError("Alerting tick failed").pipe(
					Effect.annotateLogs({
						"error.message": summarizeCause(cause),
						"maple.alerting.tick": label,
					}),
				),
	)

interface TickAnnotations {
	readonly [key: string]: unknown
}

const makeTick = <A, E, R>(
	run: Effect.Effect<A, E, R>,
	spanKey: string,
	annotationsFor: (result: A) => TickAnnotations | undefined,
): Effect.Effect<void, never, R> =>
	run.pipe(
		Effect.tap((result) => {
			const annotations = annotationsFor(result)
			const namespacedAnnotations = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(annotations), (annotations) =>
					Rec.fromEntries(
						Arr.map(Rec.toEntries(annotations), ([key, value]) => [
							`maple.alerting.${key}`,
							value,
						]),
					),
				),
			)
			return namespacedAnnotations === undefined
				? Effect.void
				: Effect.logInfo("Alerting tick completed").pipe(
						Effect.annotateLogs({ ...namespacedAnnotations, "maple.alerting.tick": spanKey }),
					)
		}),
		Effect.asVoid,
		Effect.withSpan(`alerting.${spanKey}_tick`),
		catchTickFailure(spanKey),
	)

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

const fixVerificationTick = makeTick(
	FixVerificationTickService.use((service) => service.runTick),
	"fix_verification",
	(result) => ({
		examined: result.examined,
		refuted: result.refuted,
		investigationsStarted: result.investigationsStarted,
		verdictsApplied: result.verdictsApplied,
		skipped: result.skipped,
		failedRows: result.failedRows,
	}),
)

const alertFlowsTick = makeTick(
	AlertFlowRunner.use((runner) => runner.runTick),
	"alert_flows",
	(result) =>
		result.claimed > 0
			? { claimed: result.claimed, acted: result.acted, ended: result.ended, failed: result.failed }
			: undefined,
)

const escalationTick = makeTick(
	EscalationService.use((escalations) => escalations.runEscalationTick),
	"escalation",
	(result) =>
		result.processed > 0
			? {
					processed: result.processed,
					sent: result.sent,
					skipped: result.skipped,
					failed: result.failed,
					retried: result.retried,
				}
			: undefined,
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

// Gives each org with an open anomaly its default anomaly alert rule. Its own tick, so a
// failure only logs and never touches detection.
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
 * window began or ended, checks custom domains due a check, then
 * sweeps: edge cleanups, lagging pages and the heartbeat (written by the sweep only once it
 * reached the database). Each step isolated.
 */
const statusPagesTick = Effect.gen(function* () {
	const publisher = yield* Effect.serviceOption(StatusPagePublisher)
	const reconciler = yield* Effect.serviceOption(StatusPageReconciler)
	const domains = yield* Effect.serviceOption(StatusPageCustomDomainsService)
	if (Option.isNone(publisher) || Option.isNone(reconciler) || Option.isNone(domains)) {
		return yield* Effect.logInfo("Status page storage is not bound; skipping status page publishing")
	}
	yield* makeTick(reconciler.value.reconcileAll, "status_page_reconcile", (result) =>
		result.imported + result.cleared + result.failed > 0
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
	// Before the sweep, so a window that just began or ended is on the page this same minute.
	yield* makeTick(reconciler.value.advanceMaintenance, "status_page_maintenance", (advanced) =>
		advanced > 0 ? { statusPageMaintenanceAdvanced: advanced } : undefined,
	)
	const nowMs = yield* Clock.currentTimeMillis
	// Before the sweep, so a domain that just went live is routed in this same minute.
	yield* makeTick(domains.value.poll(nowMs), "status_page_custom_domains", (result) =>
		result.checked + result.errored + result.expired > 0
			? {
					statusPageCustomDomainsChecked: result.checked,
					statusPageCustomDomainsActivated: result.activated,
					statusPageCustomDomainsFailed: result.failed,
					statusPageCustomDomainsErrored: result.errored,
					statusPageCustomDomainsExpired: result.expired,
				}
			: undefined,
	)
	yield* makeTick(publisher.value.sweep(nowMs), "status_page_publish", (result) =>
		result.due + result.cleaned + result.cleanupsFailed > 0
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

/** Every tick the alerting Worker runs, by name. */
const scheduledTicks = {
	alert: schedulerTick("standard", "scheduler"),
	alertLongQuery: schedulerTick("long_query", "scheduler_long_query"),
	anomaly: anomalyTick,
	error: errorTick,
	escalation: escalationTick,
	alertFlows: alertFlowsTick,
	fixVerification: fixVerificationTick,
	maintenanceWindows: maintenanceWindowsTick,
	serviceMapRollup: serviceMapRollupTick,
	statusPages: statusPagesTick,
}

export type ScheduledTickName = keyof typeof scheduledTicks

export type ScheduledTickPrograms<R = never> = {
	readonly [Name in ScheduledTickName]: Effect.Effect<void, never, R>
}

export const scheduledTickNames: ReadonlyArray<ScheduledTickName> = Rec.keys(scheduledTicks)

/** A program per tick name, for driving the lanes with stand-in ticks. */
export const tickProgramsFrom = <R>(
	make: (name: ScheduledTickName) => Effect.Effect<void, never, R>,
): ScheduledTickPrograms<R> => Rec.map(scheduledTicks, (_, name) => make(name))

/** The ticks each lane runs, in order; every tick belongs to exactly one lane. */
const LANE_TICKS = {
	alert: ["alert"],
	alert_long_query: ["alertLongQuery"],
	// `fixVerification` is chained onto `error` rather than given its own lane: a window this
	// minute's error tick just refuted must already be settled when the verification tick looks at it.
	error: ["error", "fixVerification"],
	// Status pages and alert flow runs ride the escalation lane.
	escalation: ["escalation", "alertFlows", "statusPages"],
	anomaly: ["anomaly"],
	service_map_rollup: ["serviceMapRollup"],
	maintenance_windows: ["maintenanceWindows"],
} as const satisfies Record<TickLane, ReadonlyArray<ScheduledTickName>>

/** The program a lane runs: its ticks one after another. */
const laneProgram =
	<L extends TickLane>(lane: L) =>
	<R>(ticks: {
		readonly [K in (typeof LANE_TICKS)[L][number]]: Effect.Effect<void, never, R>
	}): Effect.Effect<void, never, R> =>
		Effect.forEach(LANE_TICKS[lane], (name: (typeof LANE_TICKS)[L][number]) => ticks[name], {
			discard: true,
		})

/** Bound a lane's effect by its cron deadline, logging and completing if it overruns. */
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

/**
 * One lane of `cron`, bounded by the cron's deadline. Kept apart from the
 * Worker shell so routing and the deadline can be characterized without
 * production drivers.
 */
export const selectLaneProgram = <R>(
	cron: string,
	lane: string,
	ticks: ScheduledTickPrograms<R>,
): Effect.Effect<void, never, R> => {
	const schedule = scheduleFor(cron)
	// Fail closed: an unknown cron or lane must not run anything.
	if (schedule === undefined || !isLaneOf(cron, lane)) {
		return Effect.logWarning("Skipping unknown alerting cron lane").pipe(
			Effect.annotateLogs({ cron, lane }),
		)
	}
	return withLaneDeadline(cron, lane, schedule.deadline, laneProgram(lane)(ticks))
}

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
) => {
	const runWith = <L extends TickLane, R, E>(
		l: L,
		layer: Layer.Layer<R | MapleDbConnection, E>,
		ticks: { readonly [K in (typeof LANE_TICKS)[L][number]]: Effect.Effect<void, never, NoInfer<R>> },
	) =>
		withPgConnectionScope(withLaneDeadline(cron, l, deadline, laneProgram(l)(ticks))).pipe(
			// One lane is one application run: the layer is built here and released
			// with it, as the async entry's ManagedRuntime was.
			// oxlint-disable-next-line effecttsgo/strict-effect-provide
			Effect.provide(layer),
		)
	const layers = laneLayerFactories(env, email, chatSessions, statusPages, symbolicator)
	switch (lane) {
		case "alert":
			return runWith(lane, layers.alert(), scheduledTicks)
		case "alert_long_query":
			return runWith(lane, layers.alert_long_query(), scheduledTicks)
		case "error":
			return runWith(lane, layers.error(), scheduledTicks)
		case "escalation":
			return runWith(lane, layers.escalation(), scheduledTicks)
		case "anomaly":
			return runWith(lane, layers.anomaly(), scheduledTicks)
		case "service_map_rollup":
			return runWith(lane, layers.service_map_rollup(), scheduledTicks)
		case "maintenance_windows":
			return runWith(lane, layers.maintenance_windows(), scheduledTicks)
	}
}

/**
 * One lane of a cron fire, over the layer graph built from this invocation's
 * env and released when the lane completes. Each lane has its own Postgres
 * pool and builds only the services and secrets its own ticks require.
 * The deadline sits inside the scope, so an interrupted lane's pool is closed.
 */
export const runScheduled = (
	cron: string,
	lane: string,
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient>,
	chatSessions: ChatSessionNamespace,
	statusPages: Option.Option<StatusPageBindings>,
	symbolicator: Option.Option<StackSymbolicatorApi> = Option.none(),
) => {
	const schedule = scheduleFor(cron)
	if (schedule === undefined || !isLaneOf(cron, lane)) {
		return Effect.logWarning("Skipping unknown alerting cron lane").pipe(
			Effect.annotateLogs({ cron, lane }),
		)
	}
	return runLane(cron, lane, schedule.deadline, env, email, chatSessions, statusPages, symbolicator)
}
