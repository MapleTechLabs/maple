/**
 * The third-party integration poller, sync and digest ticks and their cron routing, kept apart
 * from the Worker shell (`./worker.ts`) so the schedule and its partitioned layer graphs can be
 * characterized without acquiring production drivers — and so the backend graph loads on the
 * first fire rather than at Worker startup or deploy plan time.
 */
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
	CloudflareOAuthClientSecret,
	GcpServiceAccountKey,
	GithubAppClientSecret,
	GithubAppPrivateKey,
	GithubAppWebhookSecret,
	LinearOAuthClientSecret,
	PlanetScaleOAuthClientSecret,
	ProductEventsIngestKey,
	SearchConsoleClientSecret,
	SupabaseOAuthClientSecret,
} from "@maple/infra/secrets"
import { GcpMetricsService } from "@maple/backend/services/integrations/GcpMetricsService"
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
import { VercelIntegrationService } from "@maple/backend/services/integrations/VercelIntegrationService"
import { layerMapleDbConnection } from "@maple/backend/platform/pg-connection-source"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { withPgConnectionScope } from "@maple/backend/platform/pg-connection-scope"
import { EmailSender, type EmailSenderClient, type MapleDbConnection } from "@maple/backend/platform/bindings"
import { envPorts } from "@maple/backend/platform/env-ports"
import { Cause, Duration, Effect, Layer, Option, Array as Arr, Record as Rec } from "effect"
import { FetchHttpClient } from "effect/http"
import { clampDeadlineMs, isLaneOf, scheduleFor, type PollerTickLane } from "./schedule.ts"
import type { PollersWorkerEnv } from "./worker.ts"

const GithubAppSecretsLive = Layer.mergeAll(
	GithubAppClientSecret.layer,
	GithubAppPrivateKey.layer,
	GithubAppWebhookSecret.layer,
)

const ProductEventsLive = ProductEventsService.layerFor("maple-pollers").pipe(
	Layer.provide(ProductEventsIngestKey.layer),
)

const laneLayerFactories = (
	env: PollersWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
) => {
	const dbConnection = layerMapleDbConnection(env)
	const base = Layer.mergeAll(Env.layer, DatabasePgLive, EdgeCacheServiceLive, FetchHttpClient.layer).pipe(
		Layer.provideMerge(Layer.mergeAll(dbConnection, envPorts(env), Layer.succeed(EmailSender, email))),
	)
	return {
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
 * own: those come from the SDK the Worker bridge builds into each fire's scope (`WorkerTelemetry`).
 */
export const layerPollerTick = <L extends PollerTickLane>(
	lane: L,
	env: PollersWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
): ReturnType<LaneLayerFactories[L]> =>
	laneLayerFactories(env, email)[lane]() as ReturnType<LaneLayerFactories[L]>

/**
 * Standard tick failure isolation. Genuine failures are logged and swallowed, while
 * interrupt-only causes (isolate teardown) propagate untouched for graceful teardown.
 */
export const catchPollerTickFailure = (label: string) =>
	Effect.catchCause((cause: Cause.Cause<unknown>) =>
		Cause.hasInterruptsOnly(cause)
			? Effect.interrupt
			: Effect.logError("Poller tick failed").pipe(
					Effect.annotateLogs({
						"error.message": summarizeCause(cause),
						"maple.pollers.tick": label,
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
							`maple.pollers.${key}`,
							value,
						]),
					),
				),
			)
			return namespacedAnnotations === undefined
				? Effect.void
				: Effect.logInfo("Poller tick completed").pipe(
						Effect.annotateLogs({ ...namespacedAnnotations, "maple.pollers.tick": spanKey }),
					)
		}),
		Effect.asVoid,
		Effect.withSpan("pollers.tick", { attributes: { "maple.pollers.tick": spanKey } }),
		catchPollerTickFailure(spanKey),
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

/** Every tick the pollers Worker runs, by name. */
const scheduledTicks = {
	awsConnections: awsConnectionsTick,
	awsSecurity: awsSecurityTick,
	gcpSecurity: gcpSecurityTick,
	cloudflareAnalytics: cloudflareAnalyticsTick,
	costSync: costSyncTick,
	digest: digestTick,
	fleet: fleetTick,
	fleetFindings: fleetFindingsTick,
	firstData: firstDataTick,
	gcpMetrics: gcpMetricsTick,
	planetScale: planetScaleTick,
	planetScaleMetrics: planetScaleMetricsTick,
	prReviewPostMerge: prReviewPostMergeTick,
	railwayMetrics: railwayMetricsTick,
	searchConsole: searchConsoleTick,
	secretReseal: secretResealTick,
	securityOverdue: securityOverdueTick,
	sessionChecks: sessionChecksTick,
	supabaseDiscovery: supabaseDiscoveryTick,
	supabaseLogs: supabaseLogsTick,
	supabaseInsights: supabaseInsightsTick,
	vercel: vercelTick,
}

export type PollerTickName = keyof typeof scheduledTicks

export type PollerTickPrograms<R = never> = {
	readonly [Name in PollerTickName]: Effect.Effect<void, never, R>
}

export const pollerTickNames: ReadonlyArray<PollerTickName> = Rec.keys(scheduledTicks)

/** A program per tick name, for driving the lanes with stand-in ticks. */
export const tickProgramsFrom = <R>(
	make: (name: PollerTickName) => Effect.Effect<void, never, R>,
): PollerTickPrograms<R> => Rec.map(scheduledTicks, (_, name) => make(name))

/** The ticks each lane runs, in order; every tick belongs to exactly one lane. */
const LANE_TICKS = {
	cloudflare_analytics: ["cloudflareAnalytics"],
	gcp_metrics: ["gcpMetrics"],
	// Metrics read the branch list the inventory just refreshed.
	planetscale: ["planetScale", "planetScaleMetrics"],
	railway_metrics: ["railwayMetrics"],
	pr_review_post_merge: ["prReviewPostMerge"],
	digest: ["digest"],
	aws_connections: ["awsConnections"],
	// Moves stored credentials onto the current key (docs/secret-encryption.md).
	secret_reseal: ["secretReseal"],
	supabase_discovery: ["supabaseDiscovery"],
	supabase_logs: ["supabaseLogs"],
	supabase_insights: ["supabaseInsights"],
	search_console: ["searchConsole"],
	session_checks: ["sessionChecks"],
	// The security overdue check rides this hourly lane.
	first_data: ["firstData", "securityOverdue"],
	cost_sync: ["costSync"],
	aws_security: ["awsSecurity"],
	gcp_security: ["gcpSecurity"],
	fleet: ["fleet"],
	fleet_findings: ["fleetFindings"],
	vercel: ["vercel"],
} as const satisfies Record<PollerTickLane, ReadonlyArray<PollerTickName>>

const laneProgram =
	<L extends PollerTickLane>(lane: L) =>
	<R>(ticks: {
		readonly [K in (typeof LANE_TICKS)[L][number]]: Effect.Effect<void, never, R>
	}): Effect.Effect<void, never, R> =>
		Effect.forEach(LANE_TICKS[lane], (name: (typeof LANE_TICKS)[L][number]) => ticks[name], {
			discard: true,
		})

const withLaneDeadline = <R>(
	cron: string,
	lane: PollerTickLane,
	deadlineMs: number,
	effect: Effect.Effect<void, never, R>,
): Effect.Effect<void, never, R> => {
	if (deadlineMs <= 0) {
		return Effect.logWarning("Poller fire deadline already elapsed before lane start; deferring").pipe(
			Effect.annotateLogs({
				"maple.pollers.cron": cron,
				"maple.pollers.lane": lane,
			}),
		)
	}
	return effect.pipe(
		Effect.timeoutOrElse({
			duration: Duration.millis(deadlineMs),
			orElse: () =>
				Effect.logError("Poller lane exceeded its deadline and was interrupted").pipe(
					Effect.annotateLogs({
						"maple.pollers.cron": cron,
						"maple.pollers.lane": lane,
						"maple.pollers.deadline_ms": deadlineMs,
					}),
				),
		}),
	)
}

/**
 * One lane of `cron`, bounded by the cron's deadline (or a tighter remaining fire budget).
 * Kept apart from the Worker shell so routing and the deadline can be characterized without
 * production drivers.
 */
export const selectLaneProgram = <R>(
	cron: string,
	lane: string,
	ticks: PollerTickPrograms<R>,
	timeoutMs?: number,
): Effect.Effect<void, never, R> => {
	const schedule = scheduleFor(cron)
	if (schedule === undefined || !isLaneOf(cron, lane)) {
		return Effect.logWarning("Skipping unknown poller cron lane").pipe(
			Effect.annotateLogs({ cron, lane }),
		)
	}
	return withLaneDeadline(cron, lane, clampDeadlineMs(cron, timeoutMs), laneProgram(lane)(ticks))
}

/** Run the exact ticks for `lane` with ONLY `lane`'s services and secret layers. */
const runLane = (
	cron: string,
	lane: PollerTickLane,
	deadlineMs: number,
	env: PollersWorkerEnv,
	email: Option.Option<EmailSenderClient>,
) => {
	const runWith = <L extends PollerTickLane, R, E>(
		l: L,
		layer: Layer.Layer<R | MapleDbConnection, E>,
		ticks: { readonly [K in (typeof LANE_TICKS)[L][number]]: Effect.Effect<void, never, NoInfer<R>> },
	) =>
		withPgConnectionScope(withLaneDeadline(cron, l, deadlineMs, laneProgram(l)(ticks))).pipe(
			// oxlint-disable-next-line effecttsgo/strict-effect-provide
			Effect.provide(layer),
		)
	const layers = laneLayerFactories(env, email)
	switch (lane) {
		case "cloudflare_analytics":
			return runWith(lane, layers.cloudflare_analytics(), scheduledTicks)
		case "gcp_metrics":
			return runWith(lane, layers.gcp_metrics(), scheduledTicks)
		case "planetscale":
			return runWith(lane, layers.planetscale(), scheduledTicks)
		case "railway_metrics":
			return runWith(lane, layers.railway_metrics(), scheduledTicks)
		case "pr_review_post_merge":
			return runWith(lane, layers.pr_review_post_merge(), scheduledTicks)
		case "digest":
			return runWith(lane, layers.digest(), scheduledTicks)
		case "aws_connections":
			return runWith(lane, layers.aws_connections(), scheduledTicks)
		case "secret_reseal":
			return runWith(lane, layers.secret_reseal(), scheduledTicks)
		case "supabase_discovery":
			return runWith(lane, layers.supabase_discovery(), scheduledTicks)
		case "supabase_logs":
			return runWith(lane, layers.supabase_logs(), scheduledTicks)
		case "supabase_insights":
			return runWith(lane, layers.supabase_insights(), scheduledTicks)
		case "search_console":
			return runWith(lane, layers.search_console(), scheduledTicks)
		case "session_checks":
			return runWith(lane, layers.session_checks(), scheduledTicks)
		case "first_data":
			return runWith(lane, layers.first_data(), scheduledTicks)
		case "cost_sync":
			return runWith(lane, layers.cost_sync(), scheduledTicks)
		case "aws_security":
			return runWith(lane, layers.aws_security(), scheduledTicks)
		case "gcp_security":
			return runWith(lane, layers.gcp_security(), scheduledTicks)
		case "fleet":
			return runWith(lane, layers.fleet(), scheduledTicks)
		case "fleet_findings":
			return runWith(lane, layers.fleet_findings(), scheduledTicks)
		case "vercel":
			return runWith(lane, layers.vercel(), scheduledTicks)
	}
}

/**
 * One lane of a cron fire, over the layer graph built from this invocation's
 * env and released when the lane completes. Each lane has its own Postgres
 * pool and builds only the services and secrets its own ticks require.
 */
export const runScheduled = (
	cron: string,
	lane: string,
	env: PollersWorkerEnv,
	email: Option.Option<EmailSenderClient>,
	timeoutMs?: number,
) => {
	const schedule = scheduleFor(cron)
	if (schedule === undefined || !isLaneOf(cron, lane)) {
		return Effect.logWarning("Skipping unknown poller cron lane").pipe(
			Effect.annotateLogs({ cron, lane }),
		)
	}
	return runLane(cron, lane, clampDeadlineMs(cron, timeoutMs), env, email)
}
