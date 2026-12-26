/**
 * The pollers Worker's partitioned service layer graphs, single-target Effect Cluster handlers,
 * and remaining periodic batch ticks. Kept apart from `./worker.ts` so the backend graph loads
 * lazily on the first wake/fire rather than at Worker startup or deploy plan time.
 */
import type * as Cloudflare from "@alchemy.run/cloudflare"
import { CloudflareAnalyticsService } from "@maple/backend-integrations/CloudflareAnalyticsService"
import { DigestService } from "@maple/backend-observability/digest/DigestService"
import { MigrationEmailService } from "@maple/backend-core/migration/MigrationEmailService"
import { MigrationImportService } from "@maple/backend-core/migration/import/MigrationImportService"
import { FirstDataSweepService } from "@maple/backend-core/org/FirstDataSweepService"
import { SecurityFindingOverdueService } from "@maple/backend-security/security/SecurityFindingOverdueService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { SessionCheckScoresService } from "@maple/backend-observability/ai-evaluations/SessionCheckScoresService"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"
import { WebAnalyticsDigestService } from "@maple/backend-observability/digest/WebAnalyticsDigestService"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { CredentialLookupKey } from "@maple/backend-platform/CredentialLookupKey"
import { Env } from "@maple/backend-platform/Env"
import { WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"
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
import { GcpMetricsService } from "@maple/backend-integrations/GcpMetricsService"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import { PlanetScaleMetricsService } from "@maple/backend-integrations/PlanetScaleMetricsService"
import { PlanetScaleService } from "@maple/backend-integrations/PlanetScaleService"
import type { PostMergeWake } from "@maple/backend-pr-review/post-merge-workflow"
import {
	PrReviewPostMergeService,
	type PrReviewPostMergeServiceApi,
} from "@maple/backend-pr-review/PrReviewPostMergeService"
import { RailwayMetricsService } from "@maple/backend-integrations/RailwayMetricsService"
import { SearchConsoleImportService } from "@maple/backend-integrations/SearchConsoleImportService"
import { AwsConnectionService } from "@maple/backend-integrations/AwsConnectionService"
import { CostSyncService } from "@maple/backend-cost/CostSyncService"
import { AwsSecurityFindingsService } from "@maple/backend-security/cloud-security/AwsSecurityFindingsService"
import { GcpSecurityFindingsService } from "@maple/backend-security/cloud-security/GcpSecurityFindingsService"
import { FleetAuditService } from "@maple/backend-security/device-security/FleetAuditService"
import { FleetFindingsService } from "@maple/backend-security/device-security/FleetFindingsService"
import { SecretResealService } from "./services/secrets/SecretResealService"
import { WarehouseQuarantineService } from "./services/warehouse/WarehouseQuarantineService"
import { SupabaseConnectionService } from "@maple/backend-integrations/SupabaseConnectionService"
import { SupabaseInsightsService } from "@maple/backend-integrations/SupabaseInsightsService"
import { SupabaseLogsService } from "@maple/backend-integrations/SupabaseLogsService"
import { VercelIntegrationService } from "@maple/backend-integrations/VercelIntegrationService"
import { INTEGRATION_POLLER_CADENCE_MS, listIntegrationSeedTriggers } from "./poller-cluster"
import type { IntegrationPollerTarget, PollersClusterTrigger } from "@maple/backend-platform/cluster-wake"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { layerMapleDbConnection } from "@maple/backend-platform/pg-connection-source"
import { makeScheduledTicks } from "@maple/backend-platform/scheduled-tick"
import { withPgConnectionScope } from "@maple/backend-platform/pg-connection-scope"
import {
	EmailSender,
	type EmailSenderClient,
	type MapleDbConnection,
	MigrationUploadBucket,
} from "@maple/backend-platform/bindings"
import { writableObjectStoreAdapter } from "@maple/backend-platform/cloudflare-adapters"
import { IntegrationCostLifecycleLive } from "@maple/backend-cost/IntegrationCostLifecycleLive"
import { IntegrationSecurityLifecycleLive } from "@maple/backend-security/cloud-security/IntegrationSecurityLifecycleLive"
import { DetectedIssueWriterLive } from "@maple/backend-errors/DetectedIssueWriterLive"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { MigrationIssueWriterLive } from "@maple/backend-errors/MigrationIssueWriterLive"
import { envPorts } from "@maple/backend-platform/env-ports"
import type { CostSourceId, MigrationId, OrgId, SearchConsoleSiteId } from "@maple/primitives"
import {
	Array as Arr,
	Cause,
	Clock,
	Duration,
	Effect,
	Layer,
	Number as Num,
	Option,
	Record as Rec,
	String as Str,
} from "effect"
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

const baseLayer = (env: PollersWorkerEnv, email: Option.Option<EmailSenderClient> = Option.none()) => {
	const dbConnection = layerMapleDbConnection(env)
	const base = Layer.mergeAll(
		Env.layer,
		WarehouseConfig.layer,
		CredentialLookupKey.layer,
		DatabasePgLive,
		EdgeCacheServiceLive,
		FetchHttpClient.layer,
		IntegrationCostLifecycleLive,
		IntegrationSecurityLifecycleLive,
		DetectedIssueWriterLive,
	).pipe(Layer.provideMerge(Layer.mergeAll(dbConnection, envPorts(env), Layer.succeed(EmailSender, email))))
	return { dbConnection, base }
}

const laneLayerFactories = (
	env: PollersWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
) => {
	const { dbConnection, base } = baseLayer(env, email)
	return {
		digest: () =>
			Layer.mergeAll(DigestService.layer, WebAnalyticsDigestService.layer).pipe(
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		secret_reseal: () =>
			SecretResealService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		session_checks: () =>
			SessionCheckScoresService.layer.pipe(
				Layer.provide(OrganizationFeatureFlagsService.layer),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		warehouse_quarantine: () =>
			WarehouseQuarantineService.layer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection)),
		first_data: () =>
			FirstDataSweepService.layer.pipe(
				Layer.provide(ProductEventsLive),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		security_overdue: () =>
			SecurityFindingOverdueService.layer.pipe(
				Layer.provide(
					Layer.mergeAll(OrganizationFeatureFlagsService.layer, LinearOAuthClientSecret.layer),
				),
				Layer.provide(base),
				Layer.provideMerge(dbConnection),
			),
		cluster_reconcile: () =>
			Layer.mergeAll(CostSyncService.layer, PrReviewPostMergeService.layer).pipe(
				Layer.provide(
					Layer.mergeAll(
						GcpServiceAccountKey.layer,
						GithubAppSecretsLive,
						PlanetScaleOAuthClientSecret.layer,
					),
				),
				Layer.provideMerge(base),
				Layer.provideMerge(dbConnection),
			),
	}
}

type LaneLayerFactories = ReturnType<typeof laneLayerFactories>

/**
 * The tick graph for one placed cron lane. Deliberately without a tracer or logger of its
 * own: those come from the SDK the Worker bridge builds into each fire's scope (`WorkerTelemetry`).
 */
export const layerPollerTick = <L extends PollerTickLane>(
	lane: L,
	env: PollersWorkerEnv,
	email: Option.Option<EmailSenderClient> = Option.none(),
): ReturnType<LaneLayerFactories[L]> =>
	laneLayerFactories(env, email)[lane]() as ReturnType<LaneLayerFactories[L]>

const { makeTick, catchFailure: catchPollerTickFailure } = makeScheduledTicks({
	label: "Poller",
	namespace: "maple.pollers",
	span: (key) => ({ name: "pollers.tick", attributes: { "maple.pollers.tick": key } }),
})
export { catchPollerTickFailure }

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

// Logged every pass, zeros included: the self-monitoring rule reads `quarantinedRows` off this log and
// takes silence as a broken check (packages/infra self-monitoring.ts).
const warehouseQuarantineTick = makeTick(
	WarehouseQuarantineService.use((quarantine) => quarantine.runTick()),
	"warehouse_quarantine",
	(result) => ({
		quarantinedRows: result.quarantinedRows,
		quarantinedDatasources: Arr.join(result.datasources, ", "),
	}),
)

const clusterReconcileNoopTick = Effect.void

/** Every periodic cron tick the pollers Worker still runs, by name. */
const scheduledTicks = {
	digest: digestTick,
	firstData: firstDataTick,
	secretReseal: secretResealTick,
	securityOverdue: securityOverdueTick,
	sessionChecks: sessionChecksTick,
	warehouseQuarantine: warehouseQuarantineTick,
	clusterReconcile: clusterReconcileNoopTick,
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
	digest: ["digest"],
	secret_reseal: ["secretReseal"],
	session_checks: ["sessionChecks"],
	warehouse_quarantine: ["warehouseQuarantine"],
	first_data: ["firstData"],
	security_overdue: ["securityOverdue"],
	cluster_reconcile: ["clusterReconcile"],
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

// ── Single-target Effect Cluster handlers (each owns its own DB pool scope) ──────────────────

type PollersBaseServices = Layer.Success<ReturnType<typeof baseLayer>["base"]>

const runWake = <R, A, E, LE>(
	env: PollersWorkerEnv,
	serviceLayer: Layer.Layer<R, LE, PollersBaseServices>,
	effect: Effect.Effect<A, E, R>,
	email?: Option.Option<EmailSenderClient>,
) => {
	const { dbConnection, base } = baseLayer(env, email)
	const layer = serviceLayer.pipe(Layer.provide(base), Layer.provideMerge(dbConnection))
	return withPgConnectionScope(effect).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity/alarm invocation boundary
		Effect.provide(layer),
	)
}

/** Each alarm gets its own database pool and releases it before the workflow sleeps. */
export const runPostMergeWake = (env: PollersWorkerEnv, wake: PostMergeWake) =>
	runWake(
		env,
		PrReviewPostMergeService.layer.pipe(Layer.provide(GithubAppSecretsLive)),
		PrReviewPostMergeService.use((service) => service.wake(wake)),
	)

export const runSearchConsoleWake = (
	env: PollersWorkerEnv,
	orgId: OrgId,
	siteId: SearchConsoleSiteId,
	mode: "tick" | "prime",
) =>
	runWake(
		env,
		SearchConsoleImportService.layer.pipe(Layer.provide(SearchConsoleClientSecret.layer)),
		SearchConsoleImportService.use((service) => service.importSiteById(orgId, siteId, mode)),
	)

export const runCostSourceWake = (env: PollersWorkerEnv, orgId: OrgId, sourceId: CostSourceId) =>
	runWake(
		env,
		CostSyncService.layer.pipe(
			Layer.provide(
				Layer.mergeAll(
					GcpServiceAccountKey.layer,
					GithubAppSecretsLive,
					PlanetScaleOAuthClientSecret.layer,
				),
			),
		),
		CostSyncService.use((service) => service.syncSourceById(orgId, sourceId)),
	)

/** One turn of a migration's import: finds services that went live, imports what may be imported, sends its emails. */
export const runMigrationImportWake = (
	env: PollersWorkerEnv,
	uploads: Cloudflare.R2.ReadWriteBucketClient,
	email: Option.Option<EmailSenderClient>,
	orgId: OrgId,
	migrationId: MigrationId,
) =>
	runWake(
		env,
		MigrationImportService.layer.pipe(
			Layer.provide(
				Layer.mergeAll(
					Layer.succeed(MigrationUploadBucket, writableObjectStoreAdapter(uploads)),
					MigrationIssueWriterLive.pipe(
						Layer.provide(Layer.mergeAll(ErrorActorsService.layer, OrgMembersService.layer)),
					),
					MigrationEmailService.layer,
					OrganizationFeatureFlagsService.layer,
					OrgIngestKeysService.layer,
					WarehouseQueryService.layer,
				),
			),
		),
		MigrationImportService.use((service) => service.run(orgId, migrationId)),
		email,
	)

const TERMINAL_INTEGRATION_SKIPS: ReadonlySet<string> = new Set([
	"not connected",
	"disconnected",
	"revoked",
	"grant revoked",
	"token rejected",
	"every feature off",
	"missing analytics scopes",
])

const isTerminalSkipSegment = (segment: string): boolean => {
	const trimmed = Str.trim(segment)
	if (TERMINAL_INTEGRATION_SKIPS.has(trimmed)) return true
	const colonIdx = Str.lastIndexOf(": ")(trimmed)
	if (Option.isNone(colonIdx)) return false
	return TERMINAL_INTEGRATION_SKIPS.has(Str.trim(Str.slice(Num.sum(colonIdx.value, 2))(trimmed)))
}

/**
 * Returns `false` when an integration poll summary reports that every target account/connection
 * is gone, revoked, or disabled so the cluster entity stops re-arming its wake chain. Paused
 * sources intentionally stay active so timed pauses (`pausedUntil`) resume on schedule.
 */
export const isActivePollSummary = (summary: { readonly skipped: string | null }): boolean => {
	if (summary.skipped === null) return true
	const segments = Arr.filter(Str.split("; ")(summary.skipped), (s) => Str.trim(s).length > 0)
	return segments.length === 0 || !Arr.every(segments, isTerminalSkipSegment)
}

/** Runs one single-target poll for any of the 13 leased integration pollers, returning next wake ms. */
export const runIntegrationWake = (env: PollersWorkerEnv, target: IntegrationPollerTarget) =>
	Effect.gen(function* () {
		const nextAfter = (active: boolean): Effect.Effect<{ readonly nextAtMs: number | null }> =>
			active
				? Clock.currentTimeMillis.pipe(
						Effect.map((now) => ({
							nextAtMs: Num.sum(now, INTEGRATION_POLLER_CADENCE_MS[target.kind]),
						})),
					)
				: Effect.succeed({ nextAtMs: null })

		const runOrgSummary = <R, E, LE>(
			orgId: OrgId,
			layer: Layer.Layer<R, LE, PollersBaseServices>,
			poll: (orgId: OrgId) => Effect.Effect<{ readonly skipped: string | null }, E, R>,
		) =>
			runWake(
				env,
				layer,
				poll(orgId).pipe(Effect.flatMap((summary) => nextAfter(isActivePollSummary(summary)))),
			)

		switch (target.kind) {
			case "cloudflare_analytics":
				return yield* runOrgSummary(
					target.orgId,
					CloudflareAnalyticsService.layer.pipe(Layer.provide(CloudflareOAuthClientSecret.layer)),
					(orgId) => CloudflareAnalyticsService.use((s) => s.pollOrg(orgId)),
				)
			case "gcp_metrics":
				return yield* runWake(
					env,
					GcpMetricsService.layer.pipe(Layer.provide(GcpServiceAccountKey.layer)),
					GcpMetricsService.use((s) => s.pollConnectorById(target.connectorId)),
				)
			case "planetscale":
				return yield* runWake(
					env,
					Layer.mergeAll(PlanetScaleService.layer, PlanetScaleMetricsService.layer).pipe(
						Layer.provide(PlanetScaleOAuthClientSecret.layer),
					),
					Effect.gen(function* () {
						const ps = yield* PlanetScaleService
						const metrics = yield* PlanetScaleMetricsService
						const inv = yield* ps.pollOrgById(target.orgId).pipe(
							Effect.catchCause((cause) =>
								Cause.hasInterruptsOnly(cause)
									? Effect.interrupt
									: Effect.logWarning(
											"PlanetScale inventory poll failed; continuing metrics poll",
										).pipe(
											Effect.annotateLogs({
												orgId: target.orgId,
												cause: summarizeCause(cause),
											}),
											Effect.as({ active: true }),
										),
							),
						)
						if (!inv.active) return { nextAtMs: null }
						yield* metrics.pollOrgById(target.orgId)
						return yield* nextAfter(true)
					}),
				)
			case "railway_metrics":
				return yield* runOrgSummary(target.orgId, RailwayMetricsService.layer, (orgId) =>
					RailwayMetricsService.use((s) => s.pollOrg(orgId)),
				)
			case "vercel":
				return yield* runOrgSummary(target.orgId, VercelIntegrationService.layer, (orgId) =>
					VercelIntegrationService.use((s) => s.pollOrg(orgId)),
				)
			case "supabase_logs":
				return yield* runOrgSummary(
					target.orgId,
					SupabaseLogsService.layer.pipe(Layer.provide(SupabaseOAuthClientSecret.layer)),
					(orgId) => SupabaseLogsService.use((s) => s.pollOrg(orgId)),
				)
			case "supabase_insights":
				return yield* runOrgSummary(
					target.orgId,
					SupabaseInsightsService.layer.pipe(Layer.provide(SupabaseOAuthClientSecret.layer)),
					(orgId) => SupabaseInsightsService.use((s) => s.pollOrg(orgId)),
				)
			case "supabase_discovery":
				return yield* runOrgSummary(
					target.orgId,
					SupabaseConnectionService.layer.pipe(Layer.provide(SupabaseOAuthClientSecret.layer)),
					(orgId) => SupabaseConnectionService.use((s) => s.discoverOrg(orgId)),
				)
			case "aws_security":
				return yield* runWake(
					env,
					AwsSecurityFindingsService.layer,
					AwsSecurityFindingsService.use((s) => s.pollConnectionById(target.connectionId)).pipe(
						Effect.flatMap(({ active }) => nextAfter(active)),
					),
				)
			case "gcp_security":
				return yield* runWake(
					env,
					GcpSecurityFindingsService.layer.pipe(Layer.provide(GcpServiceAccountKey.layer)),
					GcpSecurityFindingsService.use((s) => s.pollConnectorById(target.connectorId)).pipe(
						Effect.flatMap(({ active }) => nextAfter(active)),
					),
				)
			case "fleet":
				return yield* runWake(
					env,
					FleetAuditService.layer,
					FleetAuditService.use((s) => s.pollConnectionById(target.connectionId)),
				)
			case "fleet_findings":
				return yield* runWake(
					env,
					FleetFindingsService.layer,
					FleetFindingsService.use((s) => s.syncConnectionById(target.connectionId)),
				)
			case "aws_connections":
				return yield* runWake(
					env,
					AwsConnectionService.layer,
					AwsConnectionService.use((s) => s.checkConnectionById(target.connectionId)),
				)
		}
	})

export type SeedPollersCluster = (input: {
	readonly triggers: ReadonlyArray<PollersClusterTrigger>
	readonly postMerge: PrReviewPostMergeServiceApi
}) => Effect.Effect<void>

/** Run the exact ticks for `lane` with ONLY `lane`'s services and secret layers. */
const runLane = (
	cron: string,
	lane: PollerTickLane,
	deadlineMs: number,
	env: PollersWorkerEnv,
	email: Option.Option<EmailSenderClient>,
	seedCluster?: SeedPollersCluster,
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
		case "digest":
			return runWith(lane, layers.digest(), scheduledTicks)
		case "secret_reseal":
			return runWith(lane, layers.secret_reseal(), scheduledTicks)
		case "session_checks":
			return runWith(lane, layers.session_checks(), scheduledTicks)
		case "warehouse_quarantine":
			return runWith(lane, layers.warehouse_quarantine(), scheduledTicks)
		case "first_data":
			return runWith(lane, layers.first_data(), scheduledTicks)
		case "security_overdue":
			return runWith(lane, layers.security_overdue(), scheduledTicks)
		case "cluster_reconcile":
			return runWith(lane, layers.cluster_reconcile(), {
				clusterReconcile:
					seedCluster === undefined
						? Effect.void
						: Effect.gen(function* () {
								const cost = yield* CostSyncService
								const postMerge = yield* PrReviewPostMergeService
								const database = yield* Database
								// Ensure provider cost sources are reconciled before listing active rows.
								yield* cost.reconcileAndListActiveSources.pipe(
									Effect.withSpan("pollers.cluster_reconcile.cost_sources"),
									Effect.catchCause((cause) =>
										Cause.hasInterruptsOnly(cause)
											? Effect.interrupt
											: Effect.logError(
													"Pollers cluster_reconcile failed to reconcile cost sources",
												).pipe(
													Effect.annotateLogs({
														lane: "cluster_reconcile",
														cause: summarizeCause(cause),
													}),
												),
									),
								)
								const now = yield* Clock.currentTimeMillis
								const triggers = yield* database
									.execute((db) => listIntegrationSeedTriggers(db, now))
									.pipe(
										Effect.withSpan("pollers.cluster_reconcile.list_triggers"),
										Effect.catchCause((cause) =>
											Cause.hasInterruptsOnly(cause)
												? Effect.interrupt
												: Effect.logError(
														"Pollers cluster_reconcile failed to list seed triggers",
													).pipe(
														Effect.annotateLogs({
															lane: "cluster_reconcile",
															cause: summarizeCause(cause),
														}),
														Effect.as<ReadonlyArray<PollersClusterTrigger>>([]),
													),
										),
									)
								yield* Effect.annotateCurrentSpan({
									"maple.cluster.seed_triggers": triggers.length,
								})
								// Directly advance any overdue or retry-exhausted post-merge waiting rows before seeding upcoming ones.
								yield* postMerge.runTick.pipe(
									Effect.withSpan("pollers.cluster_reconcile.post_merge_due"),
								)
								yield* seedCluster({ triggers, postMerge })
							}).pipe(Effect.withSpan("pollers.cluster_reconcile")),
			})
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
	seedCluster?: SeedPollersCluster,
) => {
	const schedule = scheduleFor(cron)
	if (schedule === undefined || !isLaneOf(cron, lane)) {
		return Effect.logWarning("Skipping unknown poller cron lane").pipe(
			Effect.annotateLogs({ cron, lane }),
		)
	}
	return runLane(cron, lane, clampDeadlineMs(cron, timeoutMs), env, email, seedCluster)
}
