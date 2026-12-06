/**
 * The alerting ticks and their cron routing, kept apart from the Worker shell
 * (`./worker.ts`) so the schedule and its concurrency groups can be
 * characterized without acquiring production drivers — and so the api layer
 * graph this file drags in is imported on the first fire, not at startup and
 * not in the deploy process, where the Worker's init also runs.
 */
import { AlertsService, type AlertSchedulerLane } from "@maple/backend/services/alerts/AlertsService"
import { AnomalyDetectionService } from "@maple/backend/services/alerts/AnomalyDetectionService"
import { AlertMaintenanceWindowsService } from "@maple/backend/services/alerts/AlertMaintenanceWindowsService"
import { AnomalyAlertSource } from "@maple/backend/services/alerts/anomaly/AnomalyAlertSource"
import { CloudflareAnalyticsService } from "@maple/backend/services/integrations/CloudflareAnalyticsService"
import { DigestService } from "@maple/backend/services/digest/DigestService"
import { FirstDataSweepService } from "@maple/backend/services/org/FirstDataSweepService"
import { SecurityFindingOverdueService } from "@maple/backend/services/security/SecurityFindingOverdueService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { SessionCheckScoresService } from "@maple/backend/services/ai-evaluations/SessionCheckScoresService"
import { ProductEventsService } from "@maple/backend/services/product-events/ProductEventsService"
import { WebAnalyticsDigestService } from "@maple/backend/services/digest/WebAnalyticsDigestService"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import { Env } from "@maple/backend/platform/Env"
import {
	ApnsPrivateKey,
	CloudflareOAuthClientSecret,
	GcpServiceAccountKey,
	GithubAppClientSecret,
	GithubAppPrivateKey,
	GithubAppWebhookSecret,
	LinearOAuthClientSecret,
	PlanetScaleOAuthClientSecret,
	ProductEventsIngestKey,
	SearchConsoleClientSecret,
	StatusDomainsApiToken,
	SupabaseOAuthClientSecret,
} from "@maple/infra/secrets"
import { ErrorsService } from "@maple/backend/services/errors/ErrorsService"
import { EscalationService } from "@maple/backend/services/alerts/EscalationService"
import { AlertFlowRunner } from "@maple/backend/services/alerts/AlertFlowRunner"
import { FixVerificationTickService } from "@maple/backend/services/errors/FixVerificationTickService"
import { GcpMetricsService } from "@maple/backend/services/integrations/GcpMetricsService"
import { IncidentClassifier } from "@maple/backend/services/errors/IncidentClassifier"
import { DatabasePgLive } from "@maple/backend/platform/DatabasePgLive"
import { PlanetScaleMetricsService } from "@maple/backend/services/integrations/PlanetScaleMetricsService"
import { PlanetScaleService } from "@maple/backend/services/integrations/PlanetScaleService"
import { PrReviewPostMergeService } from "@maple/backend/services/pr-review/PrReviewPostMergeService"
import { RailwayMetricsService } from "@maple/backend/services/integrations/RailwayMetricsService"
import { SearchConsoleImportService } from "@maple/backend/services/integrations/SearchConsoleImportService"
import { AwsConnectionService } from "@maple/backend/services/integrations/AwsConnectionService"
import { CostSyncService } from "@maple/backend/services/cost/CostSyncService"
import { AwsSecurityFindingsService } from "@maple/backend/services/cloud-security/AwsSecurityFindingsService"
import { GcpSecurityFindingsService } from "@maple/backend/services/cloud-security/GcpSecurityFindingsService"
import { FleetAuditService } from "@maple/backend/services/integrations/FleetAuditService"
import { FleetFindingsService } from "@maple/backend/services/integrations/FleetFindingsService"
import { SecretResealService } from "@maple/backend/services/secrets/SecretResealService"
import { SupabaseConnectionService } from "@maple/backend/services/integrations/SupabaseConnectionService"
import { SupabaseInsightsService } from "@maple/backend/services/integrations/SupabaseInsightsService"
import { SupabaseLogsService } from "@maple/backend/services/integrations/SupabaseLogsService"
import { ServiceMapRollupService } from "@maple/backend/services/service-map/ServiceMapRollupService"
import { VercelIntegrationService } from "@maple/backend/services/integrations/VercelIntegrationService"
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

const ProductEventsLive = ProductEventsService.layerFor("maple-alerting").pipe(
	Layer.provide(ProductEventsIngestKey.layer),
)

const laneLayerFactories = (
	env: AlertingWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
	chatSessions?: ChatSessionNamespace,
	statusPages: Option.Option<StatusPageBindings> = Option.none(),
	symbolicator: Option.Option<StackSymbolicatorApi> = Option.none(),
) => {
	const dbConnection = layerMapleDbConnection(env)
	const base = Layer.mergeAll(
		Env.layer,
		DatabasePgLive,
		EdgeCacheServiceLive,
		FetchHttpClient.layer,
	).pipe(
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
		cloudflare_analytics: () =>
			CloudflareAnalyticsService.layer.pipe(
				Layer.provide(CloudflareOAuthClientSecret.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		gcp_metrics: () =>
			GcpMetricsService.layer.pipe(
				Layer.provide(GcpServiceAccountKey.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		planetscale: () =>
			Layer.mergeAll(PlanetScaleService.layer, PlanetScaleMetricsService.layer).pipe(
				Layer.provide(PlanetScaleOAuthClientSecret.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		railway_metrics: () =>
			RailwayMetricsService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		pr_review_post_merge: () =>
			PrReviewPostMergeService.layer.pipe(
				Layer.provide(GithubAppSecretsLive),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		digest: () =>
			Layer.mergeAll(DigestService.layer, WebAnalyticsDigestService.layer).pipe(
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		service_map_rollup: () =>
			ServiceMapRollupService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		aws_connections: () =>
			AwsConnectionService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		secret_reseal: () =>
			SecretResealService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		supabase_discovery: () =>
			SupabaseConnectionService.layer.pipe(
				Layer.provide(SupabaseOAuthClientSecret.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		supabase_logs: () =>
			SupabaseLogsService.layer.pipe(
				Layer.provide(SupabaseOAuthClientSecret.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		supabase_insights: () =>
			SupabaseInsightsService.layer.pipe(
				Layer.provide(SupabaseOAuthClientSecret.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		maintenance_windows: () =>
			AlertMaintenanceWindowsService.layer.pipe(
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		search_console: () =>
			SearchConsoleImportService.layer.pipe(
				Layer.provide(SearchConsoleClientSecret.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		session_checks: () =>
			SessionCheckScoresService.layer.pipe(
				Layer.provide(OrganizationFeatureFlagsService.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		first_data: () =>
			Layer.mergeAll(FirstDataSweepService.layer, SecurityFindingOverdueService.layer).pipe(
				Layer.provide(Layer.mergeAll(ProductEventsLive, LinearOAuthClientSecret.layer)),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		cost_sync: () =>
			CostSyncService.layer.pipe(
				Layer.provide(
					Layer.mergeAll(
						GcpServiceAccountKey.layer,
						GithubAppSecretsLive,
						PlanetScaleOAuthClientSecret.layer,
					),
				),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		aws_security: () =>
			AwsSecurityFindingsService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		gcp_security: () =>
			GcpSecurityFindingsService.layer.pipe(
				Layer.provide(GcpServiceAccountKey.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		fleet: () => FleetAuditService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		fleet_findings: () =>
			FleetFindingsService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		vercel: () =>
			VercelIntegrationService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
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
 * invocation (several ticks share one cron dispatch), so genuine failures are logged and
 * swallowed — but interrupt-only causes (isolate teardown) are re-raised so the shell can
 * treat them as a cancelled fire instead of logging a phantom tick failure. Mirrors the
 * per-org guards inside the tick services.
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
			const namespacedAnnotations =
				annotations === undefined
					? undefined
					: Rec.fromEntries(
							Arr.map(Rec.toEntries(annotations), ([key, value]) => [
								`maple.alerting.${key}`,
								value,
							]),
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

const opsDigestTick = makeTick(
	DigestService.use((digest) => digest.runDigestTick()),
	"digest",
	(result) => ({
		sentCount: result.sentCount,
		errorCount: result.errorCount,
		skipped: result.skipped,
	}),
)

const webAnalyticsDigestTick = makeTick(
	WebAnalyticsDigestService.use((digest) => digest.runTick()),
	"web_analytics_digest",
	(result) => ({
		sentCount: result.sentCount,
		errorCount: result.errorCount,
		skipped: result.skipped,
	}),
)

// Sequential: the ops digest tick runs the daily Clerk member sweep that seeds
// the subscriber rows both emails read.
const digestTick = Effect.andThen(opsDigestTick, webAnalyticsDigestTick)

// The onboarding drip moved to maple-portal (`camp_onboarding`), which owns the
// sequence, its send log and its suppression list. `org_onboarding_state` stays
// here — the in-app checklist still uses the rest of that table — and so do its
// four `*_email_sent_at` columns, which are what the portal's backfill reads.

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

// Its own lane, so a failure only logs and never touches the digest or another lane.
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

const cloudflareAnalyticsTick = makeTick(
	CloudflareAnalyticsService.use((analytics) => analytics.pollAllOrgs),
	"cloudflare_analytics",
	(result) => ({
		orgs: result.orgs,
		rowsIngested: result.rowsIngested,
		skipped: result.skipped,
		failures: result.failures,
		perOrg: result.perOrg,
	}),
)

const gcpMetricsTick = makeTick(
	GcpMetricsService.use((gcp) => gcp.pollAll),
	"gcp_metrics",
	(result) =>
		result.polled + result.deferred > 0
			? {
					polled: result.polled,
					deferred: result.deferred,
					rowsIngested: result.rowsIngested,
					failures: result.failures,
					incompleteMetrics: result.incompleteMetrics,
					calls: result.calls,
				}
			: undefined,
)

const planetScaleTick = makeTick(
	PlanetScaleService.use((planetscale) => planetscale.pollAllOrgs),
	"planetscale",
	(result) =>
		result.orgs > 0
			? {
					orgs: result.orgs,
					refreshed: result.refreshed,
					skipped: result.skipped,
					failures: result.failures,
					deployEvents: result.deployEvents,
				}
			: undefined,
)

const planetScaleMetricsTick = makeTick(
	PlanetScaleMetricsService.use((metrics) => metrics.pollAll),
	"planetscale_metrics",
	(result) =>
		result.polled > 0
			? {
					orgs: result.orgs,
					polled: result.polled,
					branches: result.branches,
					rowsIngested: result.rowsIngested,
					failures: result.failures,
				}
			: undefined,
)

const awsConnectionsTick = makeTick(
	AwsConnectionService.use((aws) => aws.checkDue),
	"aws_connections",
	(result) =>
		result.due > 0
			? {
					due: result.due,
					checked: result.checked,
					failures: result.failures,
				}
			: undefined,
)

const secretResealTick = makeTick(
	SecretResealService.use((secrets) => secrets.resealDue),
	"secret_reseal",
	// Logged every pass, zeros included: a key is only retired once this reports nothing remaining.
	(result) => ({
		secretsResealed: result.resealed,
		secretsResealFailed: result.failed,
		secretsResealRemaining: result.remaining,
	}),
)

const railwayMetricsTick = makeTick(
	RailwayMetricsService.use((railway) => railway.pollAllOrgs),
	"railway_metrics",
	(result) =>
		result.orgs > 0
			? {
					orgs: result.orgs,
					rowsIngested: result.rowsIngested,
					skipped: result.skipped,
					failures: result.failures,
				}
			: undefined,
)

const costSyncTick = makeTick(
	CostSyncService.use((cost) => cost.pollAllSources),
	"cost_sync",
	(result) =>
		result.due > 0
			? {
					due: result.due,
					synced: result.synced,
					skipped: result.skipped,
					failures: result.failures,
					rowsWritten: result.rowsWritten,
					requests: result.requests,
				}
			: undefined,
)

const gcpSecurityTick = makeTick(
	GcpSecurityFindingsService.use((security) => security.pollAll),
	"gcp_security",
	(result) =>
		result.connectors > 0
			? {
					connectors: result.connectors,
					failedConnectors: result.failedConnectors,
					findings: result.findings,
					resolved: result.resolved,
				}
			: undefined,
)

const awsSecurityTick = makeTick(
	AwsSecurityFindingsService.use((security) => security.pollAll),
	"aws_security",
	(result) =>
		result.connections > 0
			? {
					connections: result.connections,
					failedConnections: result.failedConnections,
					reads: result.reads,
					findings: result.findings,
				}
			: undefined,
)

const fleetTick = makeTick(
	FleetAuditService.use((fleet) => fleet.pollAll),
	"fleet",
	(result) =>
		result.connections > 0
			? {
					connections: result.connections,
					failedConnections: result.failedConnections,
					events: result.events,
				}
			: undefined,
)

const fleetFindingsTick = makeTick(
	FleetFindingsService.use((fleet) => fleet.syncDue),
	"fleet_findings",
	(result) =>
		result.connections > 0
			? {
					connections: result.connections,
					failedConnections: result.failedConnections,
					policies: result.policies,
					vulnerabilities: result.vulnerabilities,
				}
			: undefined,
)

const vercelTick = makeTick(
	VercelIntegrationService.use((vercel) => vercel.pollAllOrgs),
	"vercel",
	(result) =>
		result.orgs > 0
			? {
					orgs: result.orgs,
					deploymentsUpserted: result.deploymentsUpserted,
					drainsRepaired: result.drainsRepaired,
					skipped: result.skipped,
					failures: result.failures,
				}
			: undefined,
)

const firstDataTick = makeTick(
	FirstDataSweepService.use((sweep) => sweep.runTick()),
	"first_data",
	(result) =>
		result.candidates > 0
			? { candidates: result.candidates, stamped: result.stamped, failures: result.failures }
			: undefined,
)

// Daily: the service acts only in its UTC hour of the hourly cron.
const securityOverdueTick = makeTick(
	SecurityFindingOverdueService.use((overdue) => overdue.runTick()),
	"security_overdue",
	(result) =>
		result.skipped
			? undefined
			: {
					orgs: result.orgs,
					notified: result.notified,
					orgFailures: result.orgFailures,
					orgsDisabled: result.orgsDisabled,
					failedDeliveries: result.failedDeliveries,
				},
)

const sessionChecksTick = makeTick(
	SessionCheckScoresService.use((scores) => scores.runTick()),
	"session_checks",
	(result) =>
		result.orgs > 0
			? {
					orgs: result.orgs,
					sessionsScored: result.sessionsScored,
					orgsFailed: result.orgsFailed,
					orgsDeferred: result.orgsDeferred,
				}
			: undefined,
)

const searchConsoleTick = makeTick(
	SearchConsoleImportService.use((searchConsole) => searchConsole.pollAllSites),
	"search_console",
	(result) =>
		result.due > 0
			? {
					due: result.due,
					imported: result.imported,
					skipped: result.skipped,
					failures: result.failures,
					rowsWritten: result.rowsWritten,
					days: result.days,
				}
			: undefined,
)

const supabaseDiscoveryTick = makeTick(
	SupabaseConnectionService.use((supabase) => supabase.discoverAllOrgs),
	"supabase_discovery",
	(result) =>
		result.orgs > 0
			? {
					orgs: result.orgs,
					discovered: result.discovered,
					skipped: result.skipped,
					failures: result.failures,
				}
			: undefined,
)

const supabaseLogsTick = makeTick(
	SupabaseLogsService.use((supabase) => supabase.pollAllOrgs),
	"supabase_logs",
	(result) =>
		result.orgs > 0
			? {
					orgs: result.orgs,
					rows: result.rows,
					skipped: result.skipped,
					failures: result.failures,
				}
			: undefined,
)

const supabaseInsightsTick = makeTick(
	SupabaseInsightsService.use((supabase) => supabase.pollAllOrgs),
	"supabase_insights",
	(result) =>
		result.orgs > 0
			? {
					orgs: result.orgs,
					advisorsRead: result.advisorsRead,
					queriesRead: result.queriesRead,
					skipped: result.skipped,
					failures: result.failures,
				}
			: undefined,
)

const prReviewPostMergeTick = makeTick(
	PrReviewPostMergeService.use((service) => service.runTick),
	"pr_review_post_merge",
	(result) =>
		result.examined > 0
			? {
					examined: result.examined,
					reported: result.reported,
					waiting: result.waiting,
					gaveUp: result.gaveUp,
					failedRows: result.failedRows,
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
	awsConnections: awsConnectionsTick,
	awsSecurity: awsSecurityTick,
	gcpSecurity: gcpSecurityTick,
	cloudflareAnalytics: cloudflareAnalyticsTick,
	costSync: costSyncTick,
	digest: digestTick,
	error: errorTick,
	escalation: escalationTick,
	alertFlows: alertFlowsTick,
	fleet: fleetTick,
	fleetFindings: fleetFindingsTick,
	firstData: firstDataTick,
	fixVerification: fixVerificationTick,
	gcpMetrics: gcpMetricsTick,
	maintenanceWindows: maintenanceWindowsTick,
	planetScale: planetScaleTick,
	planetScaleMetrics: planetScaleMetricsTick,
	prReviewPostMerge: prReviewPostMergeTick,
	railwayMetrics: railwayMetricsTick,
	searchConsole: searchConsoleTick,
	secretReseal: secretResealTick,
	securityOverdue: securityOverdueTick,
	serviceMapRollup: serviceMapRollupTick,
	sessionChecks: sessionChecksTick,
	statusPages: statusPagesTick,
	supabaseDiscovery: supabaseDiscoveryTick,
	supabaseLogs: supabaseLogsTick,
	supabaseInsights: supabaseInsightsTick,
	vercel: vercelTick,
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
	// Status pages ride the escalation lane: the minute cron is one connection under its cap.
	// Alert flow runs ride it too: their pages start escalation runs the next escalation tick sends.
	escalation: ["escalation", "alertFlows", "statusPages"],
	anomaly: ["anomaly"],
	cloudflare_analytics: ["cloudflareAnalytics"],
	gcp_metrics: ["gcpMetrics"],
	// Metrics ride the inventory's lane: the 5-minute cron is at its six-connection cap, and
	// they read the branch list the inventory just refreshed.
	planetscale: ["planetScale", "planetScaleMetrics"],
	railway_metrics: ["railwayMetrics"],
	pr_review_post_merge: ["prReviewPostMerge"],
	digest: ["digest"],
	service_map_rollup: ["serviceMapRollup"],
	aws_connections: ["awsConnections"],
	// Moves stored credentials onto the current key (docs/secret-encryption.md).
	secret_reseal: ["secretReseal"],
	supabase_discovery: ["supabaseDiscovery"],
	supabase_logs: ["supabaseLogs"],
	supabase_insights: ["supabaseInsights"],
	maintenance_windows: ["maintenanceWindows"],
	search_console: ["searchConsole"],
	session_checks: ["sessionChecks"],
	// The security overdue check rides this lane: the hourly cron's other lanes are busier.
	first_data: ["firstData", "securityOverdue"],
	cost_sync: ["costSync"],
	aws_security: ["awsSecurity"],
	gcp_security: ["gcpSecurity"],
	fleet: ["fleet"],
	fleet_findings: ["fleetFindings"],
	vercel: ["vercel"],
} as const satisfies Record<TickLane, ReadonlyArray<ScheduledTickName>>

/** The program a lane runs: its ticks one after another. */
const laneProgram = <R>(lane: TickLane, ticks: ScheduledTickPrograms<R>): Effect.Effect<void, never, R> =>
	Effect.forEach(LANE_TICKS[lane], (name) => ticks[name], { discard: true })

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
	return withLaneDeadline(cron, lane, schedule.deadline, laneProgram(lane, ticks))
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
	const runWith = <R, E>(
		effect: Effect.Effect<void, never, R>,
		layer: Layer.Layer<R | MapleDbConnection, E>,
	) =>
		withPgConnectionScope(withLaneDeadline(cron, lane, deadline, effect)).pipe(
			// One lane is one application run: the layer is built here and released
			// with it, as the async entry's ManagedRuntime was.
			// oxlint-disable-next-line effecttsgo/strict-effect-provide
			Effect.provide(layer),
		)
	const layers = laneLayerFactories(env, email, chatSessions, statusPages, symbolicator)
	switch (lane) {
		case "alert":
			return runWith(scheduledTicks.alert, layers.alert())
		case "alert_long_query":
			return runWith(scheduledTicks.alertLongQuery, layers.alert_long_query())
		case "error":
			return runWith(
				Effect.andThen(scheduledTicks.error, scheduledTicks.fixVerification),
				layers.error(),
			)
		case "escalation":
			return runWith(
				scheduledTicks.escalation.pipe(
					Effect.andThen(scheduledTicks.alertFlows),
					Effect.andThen(scheduledTicks.statusPages),
				),
				layers.escalation(),
			)
		case "anomaly":
			return runWith(scheduledTicks.anomaly, layers.anomaly())
		case "cloudflare_analytics":
			return runWith(scheduledTicks.cloudflareAnalytics, layers.cloudflare_analytics())
		case "gcp_metrics":
			return runWith(scheduledTicks.gcpMetrics, layers.gcp_metrics())
		case "planetscale":
			return runWith(
				Effect.andThen(scheduledTicks.planetScale, scheduledTicks.planetScaleMetrics),
				layers.planetscale(),
			)
		case "railway_metrics":
			return runWith(scheduledTicks.railwayMetrics, layers.railway_metrics())
		case "pr_review_post_merge":
			return runWith(scheduledTicks.prReviewPostMerge, layers.pr_review_post_merge())
		case "digest":
			return runWith(scheduledTicks.digest, layers.digest())
		case "service_map_rollup":
			return runWith(scheduledTicks.serviceMapRollup, layers.service_map_rollup())
		case "aws_connections":
			return runWith(scheduledTicks.awsConnections, layers.aws_connections())
		case "secret_reseal":
			return runWith(scheduledTicks.secretReseal, layers.secret_reseal())
		case "supabase_discovery":
			return runWith(scheduledTicks.supabaseDiscovery, layers.supabase_discovery())
		case "supabase_logs":
			return runWith(scheduledTicks.supabaseLogs, layers.supabase_logs())
		case "supabase_insights":
			return runWith(scheduledTicks.supabaseInsights, layers.supabase_insights())
		case "maintenance_windows":
			return runWith(scheduledTicks.maintenanceWindows, layers.maintenance_windows())
		case "search_console":
			return runWith(scheduledTicks.searchConsole, layers.search_console())
		case "session_checks":
			return runWith(scheduledTicks.sessionChecks, layers.session_checks())
		case "first_data":
			return runWith(
				Effect.andThen(scheduledTicks.firstData, scheduledTicks.securityOverdue),
				layers.first_data(),
			)
		case "cost_sync":
			return runWith(scheduledTicks.costSync, layers.cost_sync())
		case "aws_security":
			return runWith(scheduledTicks.awsSecurity, layers.aws_security())
		case "gcp_security":
			return runWith(scheduledTicks.gcpSecurity, layers.gcp_security())
		case "fleet":
			return runWith(scheduledTicks.fleet, layers.fleet())
		case "fleet_findings":
			return runWith(scheduledTicks.fleetFindings, layers.fleet_findings())
		case "vercel":
			return runWith(scheduledTicks.vercel, layers.vercel())
	}
}

/**
 * One lane of a cron fire, over the layer graph built from this invocation's
 * env and released when the lane completes. Each lane has its own Postgres
 * pool and builds only the services and secrets its own ticks require, so one
 * stalled statement or broken integration poller cannot affect unrelated lanes.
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
