/**
 * The pollers Worker's partitioned service layer graphs, single-target Effect Cluster handlers,
 * and remaining periodic batch ticks. Kept apart from `./worker.ts` so the backend graph loads
 * lazily on the first wake/fire rather than at Worker startup or deploy plan time.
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
import { Database } from "@maple/backend/platform/DatabaseLive"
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
import type { PostMergeWake } from "@maple/backend/services/pr-review/post-merge-workflow"
import {
	PrReviewPostMergeService,
	type PrReviewPostMergeServiceApi,
} from "@maple/backend/services/pr-review/PrReviewPostMergeService"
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
import {
	INTEGRATION_POLLER_CADENCE_MS,
	listIntegrationSeedTriggers,
} from "@maple/backend/services/integrations/poller-cluster"
import type { IntegrationPollerKind, PollersClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { layerMapleDbConnection } from "@maple/backend/platform/pg-connection-source"
import { makeScheduledTicks } from "@maple/backend/platform/scheduled-tick"
import { withPgConnectionScope } from "@maple/backend/platform/pg-connection-scope"
import { EmailSender, type EmailSenderClient, type MapleDbConnection } from "@maple/backend/platform/bindings"
import { envPorts } from "@maple/backend/platform/env-ports"
import { AwsConnectionId, CostSourceId, GcpConnectorId, OrgId, SearchConsoleSiteId } from "@maple/primitives"
import { Cause, Clock, Duration, Effect, Layer, Number as Num, Option, Record as Rec, Schema } from "effect"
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
	const base = Layer.mergeAll(Env.layer, DatabasePgLive, EdgeCacheServiceLive, FetchHttpClient.layer).pipe(
		Layer.provideMerge(Layer.mergeAll(dbConnection, envPorts(env), Layer.succeed(EmailSender, email))),
	)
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
		first_data: () =>
			Layer.mergeAll(FirstDataSweepService.layer, SecurityFindingOverdueService.layer).pipe(
				Layer.provide(Layer.mergeAll(ProductEventsLive, LinearOAuthClientSecret.layer)),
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

const clusterReconcileNoopTick = Effect.void

/** Every periodic cron tick the pollers Worker still runs, by name. */
const scheduledTicks = {
	digest: digestTick,
	firstData: firstDataTick,
	secretReseal: secretResealTick,
	securityOverdue: securityOverdueTick,
	sessionChecks: sessionChecksTick,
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
	first_data: ["firstData", "securityOverdue"],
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

const decodeOrgId = Schema.decodeUnknownOption(OrgId)
const decodeSiteId = Schema.decodeUnknownOption(SearchConsoleSiteId)
const decodeCostSourceId = Schema.decodeUnknownOption(CostSourceId)
const decodeGcpConnectorId = Schema.decodeUnknownOption(GcpConnectorId)
const decodeAwsConnectionId = Schema.decodeUnknownOption(AwsConnectionId)

/** Each alarm gets its own database pool and releases it before the workflow sleeps. */
export const runPostMergeWake = (env: PollersWorkerEnv, wake: PostMergeWake) => {
	const { dbConnection, base } = baseLayer(env)
	const layer = PrReviewPostMergeService.layer.pipe(
		Layer.provide(GithubAppSecretsLive),
		Layer.provide(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(PrReviewPostMergeService.use((service) => service.wake(wake))).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- alarm invocation boundary
		Effect.provide(layer),
	)
}

export const runSearchConsoleWake = (
	env: PollersWorkerEnv,
	orgIdRaw: string,
	siteIdRaw: string,
	mode: "tick" | "prime",
) => {
	const orgId = decodeOrgId(orgIdRaw)
	const siteId = decodeSiteId(siteIdRaw)
	if (Option.isNone(orgId) || Option.isNone(siteId)) return Effect.succeed({ nextAtMs: null })
	const { dbConnection, base } = baseLayer(env)
	const layer = SearchConsoleImportService.layer.pipe(
		Layer.provide(SearchConsoleClientSecret.layer),
		Layer.provide(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(
		SearchConsoleImportService.use((service) => service.importSiteById(orgId.value, siteId.value, mode)),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

export const runCostSourceWake = (env: PollersWorkerEnv, orgIdRaw: string, sourceIdRaw: string) => {
	const orgId = decodeOrgId(orgIdRaw)
	const sourceId = decodeCostSourceId(sourceIdRaw)
	if (Option.isNone(orgId) || Option.isNone(sourceId)) return Effect.succeed({ nextAtMs: null })
	const { dbConnection, base } = baseLayer(env)
	const layer = CostSyncService.layer.pipe(
		Layer.provide(
			Layer.mergeAll(
				GcpServiceAccountKey.layer,
				GithubAppSecretsLive,
				PlanetScaleOAuthClientSecret.layer,
			),
		),
		Layer.provide(base),
		Layer.provideMerge(dbConnection),
	)
	return withPgConnectionScope(
		CostSyncService.use((service) => service.syncSourceById(orgId.value, sourceId.value)),
	).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
		Effect.provide(layer),
	)
}

const TERMINAL_INTEGRATION_SKIPS: ReadonlySet<string> = new Set([
	"not connected",
	"disconnected",
	"revoked",
	"grant revoked",
	"token rejected",
	"source paused",
	"every feature off",
	"missing analytics scopes",
])

/**
 * Returns `false` when an integration poll summary reports that the org's connection is gone,
 * revoked, paused, or disabled so the cluster entity stops re-arming its wake chain.
 */
export const isActivePollSummary = (summary: { readonly skipped: string | null }): boolean =>
	summary.skipped === null || !TERMINAL_INTEGRATION_SKIPS.has(summary.skipped)

/** Runs one single-target poll for any of the 13 leased integration pollers, returning next wake ms. */
export const runIntegrationWake = (
	env: PollersWorkerEnv,
	input: {
		readonly kind: IntegrationPollerKind
		readonly targetId: string
		readonly orgId?: string | undefined
	},
) =>
	Effect.gen(function* () {
		const { dbConnection, base } = baseLayer(env)
		const nextAfter = (active: boolean): Effect.Effect<{ readonly nextAtMs: number | null }> =>
			active
				? Clock.currentTimeMillis.pipe(
						Effect.map((now) => ({
							nextAtMs: Num.sum(now, INTEGRATION_POLLER_CADENCE_MS[input.kind]),
						})),
					)
				: Effect.succeed({ nextAtMs: null })

		switch (input.kind) {
			case "cloudflare_analytics": {
				const orgId = decodeOrgId(input.targetId)
				if (Option.isNone(orgId)) return { nextAtMs: null }
				const layer = CloudflareAnalyticsService.layer.pipe(
					Layer.provide(CloudflareOAuthClientSecret.layer),
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					CloudflareAnalyticsService.use((service) => service.pollOrg(orgId.value)).pipe(
						Effect.flatMap((summary) => nextAfter(isActivePollSummary(summary))),
					),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "gcp_metrics": {
				const connectorId = decodeGcpConnectorId(input.targetId)
				if (Option.isNone(connectorId)) return { nextAtMs: null }
				const layer = GcpMetricsService.layer.pipe(
					Layer.provide(GcpServiceAccountKey.layer),
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					GcpMetricsService.use((service) => service.pollConnectorById(connectorId.value)),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "planetscale": {
				const orgId = decodeOrgId(input.targetId)
				if (Option.isNone(orgId)) return { nextAtMs: null }
				const layer = Layer.mergeAll(PlanetScaleService.layer, PlanetScaleMetricsService.layer).pipe(
					Layer.provide(PlanetScaleOAuthClientSecret.layer),
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					Effect.gen(function* () {
						const ps = yield* PlanetScaleService
						const metrics = yield* PlanetScaleMetricsService
						const inv = yield* ps.pollOrgById(orgId.value)
						if (!inv.active) return { nextAtMs: null }
						yield* metrics.pollOrgById(orgId.value)
						return yield* nextAfter(true)
					}),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "railway_metrics": {
				const orgId = decodeOrgId(input.targetId)
				if (Option.isNone(orgId)) return { nextAtMs: null }
				const layer = RailwayMetricsService.layer.pipe(
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					RailwayMetricsService.use((service) => service.pollOrg(orgId.value)).pipe(
						Effect.flatMap((summary) => nextAfter(isActivePollSummary(summary))),
					),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "vercel": {
				const orgId = decodeOrgId(input.targetId)
				if (Option.isNone(orgId)) return { nextAtMs: null }
				const layer = VercelIntegrationService.layer.pipe(
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					VercelIntegrationService.use((service) => service.pollOrg(orgId.value)).pipe(
						Effect.flatMap((summary) => nextAfter(isActivePollSummary(summary))),
					),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "supabase_logs": {
				const orgId = decodeOrgId(input.targetId)
				if (Option.isNone(orgId)) return { nextAtMs: null }
				const layer = SupabaseLogsService.layer.pipe(
					Layer.provide(SupabaseOAuthClientSecret.layer),
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					SupabaseLogsService.use((service) => service.pollOrg(orgId.value)).pipe(
						Effect.flatMap((summary) => nextAfter(isActivePollSummary(summary))),
					),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "supabase_insights": {
				const orgId = decodeOrgId(input.targetId)
				if (Option.isNone(orgId)) return { nextAtMs: null }
				const layer = SupabaseInsightsService.layer.pipe(
					Layer.provide(SupabaseOAuthClientSecret.layer),
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					SupabaseInsightsService.use((service) => service.pollOrg(orgId.value)).pipe(
						Effect.flatMap((summary) => nextAfter(isActivePollSummary(summary))),
					),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "supabase_discovery": {
				const orgId = decodeOrgId(input.targetId)
				if (Option.isNone(orgId)) return { nextAtMs: null }
				const layer = SupabaseConnectionService.layer.pipe(
					Layer.provide(SupabaseOAuthClientSecret.layer),
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					SupabaseConnectionService.use((service) => service.discoverOrg(orgId.value)).pipe(
						Effect.flatMap((summary) => nextAfter(isActivePollSummary(summary))),
					),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "aws_security": {
				const connectionId = decodeAwsConnectionId(input.targetId)
				if (Option.isNone(connectionId)) return { nextAtMs: null }
				const layer = AwsSecurityFindingsService.layer.pipe(
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					AwsSecurityFindingsService.use((service) =>
						service.pollConnectionById(connectionId.value),
					).pipe(Effect.flatMap(({ active }) => nextAfter(active))),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "gcp_security": {
				const connectorId = decodeGcpConnectorId(input.targetId)
				if (Option.isNone(connectorId)) return { nextAtMs: null }
				const layer = GcpSecurityFindingsService.layer.pipe(
					Layer.provide(GcpServiceAccountKey.layer),
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					GcpSecurityFindingsService.use((service) =>
						service.pollConnectorById(connectorId.value),
					).pipe(Effect.flatMap(({ active }) => nextAfter(active))),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "fleet": {
				const layer = FleetAuditService.layer.pipe(
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					FleetAuditService.use((service) => service.pollConnectionById(input.targetId)),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "fleet_findings": {
				const layer = FleetFindingsService.layer.pipe(
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					FleetFindingsService.use((service) => service.syncConnectionById(input.targetId)),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
			case "aws_connections": {
				const connectionId = decodeAwsConnectionId(input.targetId)
				if (Option.isNone(connectionId)) return { nextAtMs: null }
				const layer = AwsConnectionService.layer.pipe(
					Layer.provide(base),
					Layer.provideMerge(dbConnection),
				)
				return yield* withPgConnectionScope(
					AwsConnectionService.use((service) => service.checkConnectionById(connectionId.value)),
				).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- entity invocation boundary
					Effect.provide(layer),
				)
			}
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
		case "first_data":
			return runWith(lane, layers.first_data(), scheduledTicks)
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
