/**
 * Effect Cluster entities for Maple's third-party integration pollers, Search Console imports,
 * cloud cost syncs, and migrations' history imports (`SearchConsoleSite`, `CostSource`,
 * `IntegrationPoller`, `MigrationImport`).
 *
 * Each entity serializes scheduled wakes and manual syncs with `concurrency: 1`, deduplicates
 * wakes by bucketed `PrimaryKey` (snapping integration pollers to their full cadence window so
 * hourly reconcile coalesces onto active chains), and stops when a target returns `nextAtMs: null`.
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AwsConnections,
	CostSources,
	FleetConnections,
	GcpConnectors,
	OAuthConnections,
	PlanetscaleConnections,
	RailwayConnections,
	SearchConsoleSites,
	Sources,
	SupabaseConnections,
	VercelConnections,
} from "@maple/db/tables"
import { CostSourceId, MigrationId, OrgId, SearchConsoleSiteId } from "@maple/primitives"
import { listDueMigrations } from "@maple/backend-core/migration/import/MigrationImportService"
import { enqueueWithRetry, makeScheduledEntity } from "@maple/backend-platform/cluster-entity"
import {
	type IntegrationPollerKind,
	IntegrationPollerTarget,
	integrationPollerTargetId,
	type PollersClusterTrigger,
} from "@maple/backend-platform/cluster-wake"
import { PostMergeWorkflow } from "@maple/backend-pr-review/post-merge-workflow"
import { Array as Arr, Clock, Effect, Layer, Number as Num, Schema } from "effect"

const MINUTE_MS = 60_000

/** Default cadence per integration poller kind when the service returns no explicit `nextAtMs`. */
export const INTEGRATION_POLLER_CADENCE_MS = {
	supabase_logs: MINUTE_MS,
	supabase_insights: Num.multiply(15, MINUTE_MS),
	supabase_discovery: Num.multiply(60, MINUTE_MS),
	cloudflare_analytics: Num.multiply(5, MINUTE_MS),
	gcp_metrics: Num.multiply(5, MINUTE_MS),
	planetscale: Num.multiply(5, MINUTE_MS),
	railway_metrics: Num.multiply(5, MINUTE_MS),
	vercel: Num.multiply(5, MINUTE_MS),
	aws_security: Num.multiply(5, MINUTE_MS),
	gcp_security: Num.multiply(5, MINUTE_MS),
	fleet: Num.multiply(5, MINUTE_MS),
	fleet_findings: Num.multiply(60, MINUTE_MS),
	aws_connections: Num.multiply(55, MINUTE_MS),
} satisfies Record<IntegrationPollerKind, number>

const searchConsole = makeScheduledEntity(
	"SearchConsoleSite",
	Schema.Struct({ orgId: OrgId, siteId: SearchConsoleSiteId }),
	{ minRescheduleMs: 15_000, defaultWindowMs: 15_000, immediateWindowMs: 15_000 },
)
const costSource = makeScheduledEntity(
	"CostSource",
	Schema.Struct({ orgId: OrgId, sourceId: CostSourceId }),
	{ minRescheduleMs: 15_000, defaultWindowMs: 15_000 },
)
const integrationPoller = makeScheduledEntity("IntegrationPoller", IntegrationPollerTarget, {
	minRescheduleMs: 15_000,
	defaultWindowMs: MINUTE_MS,
	immediateWindowMs: 15_000,
	// Snap scheduled wakes to the poller's full cadence window so hourly reconcile coalesces
	// with an active recurring chain instead of spawning a second parallel chain.
	windowForData: (target) => INTEGRATION_POLLER_CADENCE_MS[target.kind],
})

const migrationImport = makeScheduledEntity(
	"MigrationImport",
	Schema.Struct({ orgId: OrgId, migrationId: MigrationId }),
	{ minRescheduleMs: 15_000, defaultWindowMs: 15_000 },
)

export const POLLERS_CLUSTER_ENTITIES = [
	searchConsole.entity,
	costSource.entity,
	integrationPoller.entity,
	migrationImport.entity,
] as const

export const makePollersClusterLayers = (handlers: {
	readonly searchConsole: (
		orgId: OrgId,
		siteId: SearchConsoleSiteId,
		mode: "tick" | "prime",
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly costSource: (
		orgId: OrgId,
		sourceId: CostSourceId,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly integration: (
		target: IntegrationPollerTarget,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly migrationImport: (
		orgId: OrgId,
		migrationId: MigrationId,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
}) =>
	Layer.mergeAll(
		searchConsole.toLayer(({ orgId, siteId }, mode) =>
			handlers.searchConsole(orgId, siteId, mode === "immediate" ? "prime" : "tick"),
		),
		costSource.toLayer(({ orgId, sourceId }) => handlers.costSource(orgId, sourceId)),
		integrationPoller.toLayer((target) => handlers.integration(target)),
		migrationImport.toLayer(({ orgId, migrationId }) => handlers.migrationImport(orgId, migrationId)),
	)

/** Dispatches a `PollersClusterTrigger` directly to local `Sharding` / `WorkflowEngine`, returning acceptance. */
export const dispatchPollersClusterTrigger = (trigger: PollersClusterTrigger) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		switch (trigger._tag) {
			case "SearchConsoleSite": {
				const entityId = `${trigger.orgId}:${trigger.siteId}`
				const data = { orgId: trigger.orgId, siteId: trigger.siteId }
				return trigger.prime === true
					? yield* searchConsole.dispatchNow(entityId, data)
					: yield* searchConsole.dispatch(entityId, data, trigger.dueAt ?? now)
			}
			case "CostSource":
				return yield* costSource.dispatch(
					`${trigger.orgId}:${trigger.sourceId}`,
					{ orgId: trigger.orgId, sourceId: trigger.sourceId },
					trigger.dueAt ?? now,
				)
			case "IntegrationPoller": {
				const entityId = `${trigger.target.kind}:${integrationPollerTargetId(trigger.target)}`
				return trigger.immediate === true
					? yield* integrationPoller.dispatchNow(entityId, trigger.target)
					: yield* integrationPoller.dispatch(entityId, trigger.target, trigger.dueAt ?? now)
			}
			case "MigrationImport": {
				const { orgId, migrationId } = trigger
				// Something changed: look now, also right after a turn.
				return trigger.dueAt === undefined
					? yield* migrationImport.dispatchNow(migrationId, { orgId, migrationId })
					: yield* migrationImport.dispatch(migrationId, { orgId, migrationId }, trigger.dueAt)
			}
			case "PostMergeReview":
				return yield* enqueueWithRetry(
					"PostMergeWorkflow.execute",
					{ orgId: trigger.orgId, reviewId: trigger.reviewId },
					PostMergeWorkflow.execute(
						{
							orgId: trigger.orgId,
							reviewId: trigger.reviewId,
							commentAttempt: trigger.commentAttempt,
							dueAt: trigger.dueAt,
							mode: "active",
						},
						{ discard: true },
					).pipe(Effect.asVoid),
				)
		}
	})

/**
 * Discovers every active poller target in Postgres so the hourly reconcile tick can idempotently
 * bootstrap any existing or orphaned rows onto their Effect Cluster entities.
 */
export const listIntegrationSeedTriggers = (db: MapleDb, nowMs: number) =>
	Effect.gen(function* () {
		const [
			sites,
			costSources,
			cfOrgs,
			gcpConnectors,
			psOrgs,
			railwayOrgs,
			vercelOrgs,
			supabaseOrgs,
			awsConns,
			fleetConns,
			migrations,
		] = yield* Effect.all([
			db.run(
				PG.from(SearchConsoleSites, "s")
					.innerJoin(OAuthConnections, "c", (site, conn) => conn.id.eq(site.oauthConnectionId))
					.select(($) => ({ orgId: $.orgId, siteId: $.id }))
					.where(($) => [$.enabled.eq(true), $.c.revokedAt.isNull()]),
			),
			db.run(
				PG.from(CostSources)
					.select(($) => ({ orgId: $.orgId, sourceId: $.id }))
					.where(($) => [$.enabled.eq(true)]),
			),
			db.run(
				PG.from(OAuthConnections)
					.select("orgId")
					.where(($) => [$.provider.eq("cloudflare"), $.revokedAt.isNull()]),
			),
			db.run(PG.from(GcpConnectors).select("id", "orgId", "metricsEnabled", "securityEnabled")),
			db.run(
				PG.from(PlanetscaleConnections, "p")
					.innerJoin(OAuthConnections, "o", (conn, oauth) =>
						oauth.orgId.eq(conn.orgId).and(oauth.provider.eq("planetscale")),
					)
					.select(($) => ({ orgId: $.orgId }))
					.where(($) => [$.o.revokedAt.isNull()])
					.groupBy("orgId"),
			),
			db.run(
				PG.from(RailwayConnections)
					.select("orgId")
					.where(($) => [$.authFailedAt.isNull()]),
			),
			db.run(
				PG.from(VercelConnections)
					.select("orgId")
					.where(($) => [$.authFailedAt.isNull()]),
			),
			db.run(
				PG.from(SupabaseConnections, "s")
					.innerJoin(OAuthConnections, "o", (conn, oauth) =>
						oauth.orgId.eq(conn.orgId).and(oauth.provider.eq("supabase")),
					)
					.select(($) => ({ orgId: $.orgId }))
					.where(($) => [$.o.revokedAt.isNull()])
					.groupBy("orgId"),
			),
			db.run(
				PG.from(AwsConnections, "a")
					.innerJoin(Sources, "s", (conn, source) => conn.sourceId.eq(source.id))
					.select(($) => ({ id: $.id, orgId: $.orgId, grantedModules: $.grantedModules }))
					.where(($) => [
						PG.or(
							$.s.pausedAt.isNull(),
							PG.and($.s.pausedUntil.isNotNull(), $.s.pausedUntil.lte(nowMs)),
						),
					]),
			),
			db.run(
				PG.from(FleetConnections)
					.select("id", "orgId")
					.where(($) => [$.authFailedAt.isNull()]),
			),
			listDueMigrations(db),
		])

		const poller = (target: IntegrationPollerTarget): PollersClusterTrigger => ({
			_tag: "IntegrationPoller",
			target,
			dueAt: nowMs,
		})

		return Arr.flatten([
			Arr.map(sites, (s): PollersClusterTrigger => ({
				_tag: "SearchConsoleSite",
				orgId: s.orgId,
				siteId: s.siteId,
				dueAt: nowMs,
			})),
			Arr.map(costSources, (c): PollersClusterTrigger => ({
				_tag: "CostSource",
				orgId: c.orgId,
				sourceId: c.sourceId,
				dueAt: nowMs,
			})),
			Arr.map(cfOrgs, (r) => poller({ kind: "cloudflare_analytics", orgId: r.orgId })),
			Arr.flatMap(gcpConnectors, (r) => [
				...(r.metricsEnabled
					? [poller({ kind: "gcp_metrics", orgId: r.orgId, connectorId: r.id })]
					: []),
				...(r.securityEnabled
					? [poller({ kind: "gcp_security", orgId: r.orgId, connectorId: r.id })]
					: []),
			]),
			Arr.map(psOrgs, (r) => poller({ kind: "planetscale", orgId: r.orgId })),
			Arr.map(railwayOrgs, (r) => poller({ kind: "railway_metrics", orgId: r.orgId })),
			Arr.map(vercelOrgs, (r) => poller({ kind: "vercel", orgId: r.orgId })),
			Arr.flatMap(supabaseOrgs, (r) => [
				poller({ kind: "supabase_logs", orgId: r.orgId }),
				poller({ kind: "supabase_insights", orgId: r.orgId }),
				poller({ kind: "supabase_discovery", orgId: r.orgId }),
			]),
			Arr.flatMap(awsConns, (r) => [
				poller({ kind: "aws_connections", orgId: r.orgId, connectionId: r.id }),
				...(r.grantedModules !== null
					? [poller({ kind: "aws_security", orgId: r.orgId, connectionId: r.id })]
					: []),
			]),
			Arr.flatMap(fleetConns, (r) => [
				poller({ kind: "fleet", orgId: r.orgId, connectionId: r.id }),
				poller({ kind: "fleet_findings", orgId: r.orgId, connectionId: r.id }),
			]),
			Arr.map(migrations, (r): PollersClusterTrigger => ({
				_tag: "MigrationImport",
				orgId: r.orgId,
				migrationId: r.id,
				dueAt: nowMs,
			})),
		])
	})
