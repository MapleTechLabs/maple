/**
 * Effect Cluster entities for Maple's third-party integration pollers, Search Console imports,
 * and cloud cost syncs (`SearchConsoleSite`, `CostSource`, `IntegrationPoller`).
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
	SupabaseConnections,
	VercelConnections,
} from "@maple/db/tables"
import { enqueueWithRetry, makeScheduledEntity } from "@maple/backend/platform/cluster-entity"
import { IntegrationPollerKind, type PollersClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { PostMergeWake, PostMergeWorkflow } from "@maple/backend/services/pr-review/post-merge-workflow"
import { Array as Arr, Clock, Effect, Layer, Number as Num, Option, Schema } from "effect"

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

const decodePollerKind = Schema.decodeUnknownOption(IntegrationPollerKind)

const cadenceForKind = (rawKind: string | undefined): number =>
	Option.match(decodePollerKind(rawKind), {
		onNone: () => MINUTE_MS,
		onSome: (kind) => INTEGRATION_POLLER_CADENCE_MS[kind],
	})

const searchConsole = makeScheduledEntity("SearchConsoleSite", {
	minRescheduleMs: 15_000,
	defaultWindowMs: 15_000,
	immediateWindowMs: 15_000,
})
const costSource = makeScheduledEntity("CostSource", {
	minRescheduleMs: 15_000,
	defaultWindowMs: 15_000,
})
const integrationPoller = makeScheduledEntity("IntegrationPoller", {
	minRescheduleMs: 15_000,
	defaultWindowMs: MINUTE_MS,
	immediateWindowMs: 15_000,
	// Snap scheduled wakes to the poller's full cadence window so hourly reconcile coalesces
	// with an active recurring chain instead of spawning a second parallel chain.
	windowForArgs: ([kind]) => cadenceForKind(kind),
})

export const POLLERS_CLUSTER_ENTITIES = [
	searchConsole.entity,
	costSource.entity,
	integrationPoller.entity,
] as const

export const makePollersClusterLayers = (handlers: {
	readonly searchConsole: (
		orgId: string,
		siteId: string,
		mode: "tick" | "prime",
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly costSource: (
		orgId: string,
		sourceId: string,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly integration: (input: {
		readonly kind: IntegrationPollerKind
		readonly targetId: string
		readonly orgId?: string | undefined
	}) => Effect.Effect<{ readonly nextAtMs: number | null }>
}) =>
	Layer.mergeAll(
		searchConsole.toLayer(([orgId = "", siteId = ""], mode) =>
			handlers.searchConsole(orgId, siteId, mode === "immediate" ? "prime" : "tick"),
		),
		costSource.toLayer(([orgId = "", sourceId = ""]) => handlers.costSource(orgId, sourceId)),
		integrationPoller.toLayer(([rawKind = "", targetId = "", orgId = ""]) =>
			Option.match(decodePollerKind(rawKind), {
				onNone: () => Effect.succeed({ nextAtMs: null }),
				onSome: (kind) =>
					handlers.integration({
						kind,
						targetId,
						...(orgId === "" ? undefined : { orgId }),
					}),
			}),
		),
	)

/** Dispatches a `PollersClusterTrigger` directly to local `Sharding` / `WorkflowEngine`, returning acceptance. */
export const dispatchPollersClusterTrigger = (trigger: PollersClusterTrigger) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		switch (trigger._tag) {
			case "SearchConsoleSite": {
				const entityId = `${trigger.orgId}:${trigger.siteId}`
				const args = [trigger.orgId, trigger.siteId]
				return trigger.prime === true
					? yield* searchConsole.dispatchNow(entityId, args)
					: yield* searchConsole.dispatch(entityId, args, trigger.dueAt ?? now)
			}
			case "CostSource":
				return yield* costSource.dispatch(
					`${trigger.orgId}:${trigger.sourceId}`,
					[trigger.orgId, trigger.sourceId],
					trigger.dueAt ?? now,
				)
			case "IntegrationPoller": {
				const entityId = `${trigger.kind}:${trigger.targetId}`
				const args = [trigger.kind, trigger.targetId, trigger.orgId ?? ""]
				return trigger.immediate === true
					? yield* integrationPoller.dispatchNow(entityId, args)
					: yield* integrationPoller.dispatch(entityId, args, trigger.dueAt ?? now)
			}
			case "PostMergeReview": {
				const decoded = Schema.decodeOption(PostMergeWake)({
					orgId: trigger.orgId,
					reviewId: trigger.reviewId,
					commentAttempt: trigger.commentAttempt,
					dueAt: trigger.dueAt,
					mode: "active",
				})
				if (Option.isNone(decoded)) return false
				return yield* enqueueWithRetry(
					"PostMergeWorkflow.execute",
					{ orgId: trigger.orgId, reviewId: trigger.reviewId },
					PostMergeWorkflow.execute(decoded.value, { discard: true }).pipe(Effect.asVoid),
				)
			}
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
			db.run(PG.from(PlanetscaleConnections).select("orgId")),
			db.run(PG.from(RailwayConnections).select("orgId")),
			db.run(PG.from(VercelConnections).select("orgId")),
			db.run(PG.from(SupabaseConnections).select("orgId")),
			db.run(PG.from(AwsConnections).select("id", "orgId", "grantedModules")),
			db.run(
				PG.from(FleetConnections)
					.select("id", "orgId")
					.where(($) => [$.authFailedAt.isNull()]),
			),
		])

		const poller = (
			kind: IntegrationPollerKind,
			targetId: string,
			orgId: string,
		): PollersClusterTrigger => ({
			_tag: "IntegrationPoller",
			kind,
			targetId,
			orgId,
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
			Arr.map(cfOrgs, (r) => poller("cloudflare_analytics", r.orgId, r.orgId)),
			Arr.flatMap(gcpConnectors, (r) => [
				...(r.metricsEnabled ? [poller("gcp_metrics", r.id, r.orgId)] : []),
				...(r.securityEnabled ? [poller("gcp_security", r.id, r.orgId)] : []),
			]),
			Arr.map(psOrgs, (r) => poller("planetscale", r.orgId, r.orgId)),
			Arr.map(railwayOrgs, (r) => poller("railway_metrics", r.orgId, r.orgId)),
			Arr.map(vercelOrgs, (r) => poller("vercel", r.orgId, r.orgId)),
			Arr.flatMap(supabaseOrgs, (r) => [
				poller("supabase_logs", r.orgId, r.orgId),
				poller("supabase_insights", r.orgId, r.orgId),
				poller("supabase_discovery", r.orgId, r.orgId),
			]),
			Arr.flatMap(awsConns, (r) => [
				poller("aws_connections", r.id, r.orgId),
				...(r.grantedModules !== null ? [poller("aws_security", r.id, r.orgId)] : []),
			]),
			Arr.flatMap(fleetConns, (r) => [
				poller("fleet", r.id, r.orgId),
				poller("fleet_findings", r.id, r.orgId),
			]),
		])
	})
