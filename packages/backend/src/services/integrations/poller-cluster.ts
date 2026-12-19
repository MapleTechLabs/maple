/**
 * Effect Cluster entities for Maple's third-party integration pollers, Search Console imports,
 * and cloud cost syncs.
 *
 * Each entity instance maps to one SQLite-backed Durable Object on `apps/pollers`:
 *   - `SearchConsoleSiteEntity` (`${orgId}:${siteId}`)
 *   - `CostSourceEntity` (`${orgId}:${sourceId}`)
 *   - `IntegrationPollerEntity` (`${kind}:${targetId}`)
 *
 * All three serialize scheduled wakes and manual syncs with `concurrency: 1`, use persisted
 * `DeliverAt` RPCs with bucketed `PrimaryKey`s so repeated seeds coalesce, and self-schedule their
 * next wake based on Postgres state (backoff, vendor `holdUntil`, backfill progress, or cadence).
 * When a target is deleted, disabled, or revoked (`nextAtMs === null`), the entity stops scheduling.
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
import { IntegrationPollerKind, type PollersClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { PostMergeWake, PostMergeWorkflow } from "@maple/backend/services/pr-review/post-merge-workflow"
import {
	Array as Arr,
	Cause,
	Clock,
	DateTime,
	Effect,
	Layer,
	Number as Num,
	Option,
	PrimaryKey,
	Schedule,
	Schema,
} from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"

const MINUTE_MS = 60_000
const MIN_RESCHEDULE_MS = 15_000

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

const slotFor = (dueAtMs: number, windowMs: number): string =>
	String(Math.floor(Num.divideUnsafe(dueAtMs, Num.ReducerMax.combine(1_000, windowMs))))

const clampNextWake = (nowMs: number, candidateMs: number): number =>
	Num.ReducerMax.combine(Num.sum(nowMs, MIN_RESCHEDULE_MS), Math.floor(candidateMs))

const enqueueRetryOptions = { schedule: Schedule.exponential("200 millis"), times: 2 }

const enqueueWithRetry = <E, R>(
	label: string,
	attributes: Record<string, string | number>,
	rpc: Effect.Effect<void, E, R>,
): Effect.Effect<void, never, R> =>
	rpc.pipe(
		Effect.retry(enqueueRetryOptions),
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logWarning(`[PollersCluster] Failed to enqueue ${label}`).pipe(
						Effect.annotateLogs({ ...attributes, cause: summarizeCause(cause) }),
					),
		),
	)

// ── Search Console site entity ───────────────────────────────────────────────────────────────

export class SearchConsolePollPayload extends Schema.Class<SearchConsolePollPayload>(
	"SearchConsolePollPayload",
)({
	orgId: Schema.String,
	siteId: Schema.String,
	dueAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `poll:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export class SearchConsolePrimePayload extends Schema.Class<SearchConsolePrimePayload>(
	"SearchConsolePrimePayload",
)({
	orgId: Schema.String,
	siteId: Schema.String,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `prime:${this.slot}`
	}
}

export const SearchConsoleSiteEntity = Entity.make("SearchConsoleSite", [
	Rpc.make("Poll", { payload: SearchConsolePollPayload }).annotate(ClusterSchema.Persisted, true),
	Rpc.make("Prime", { payload: SearchConsolePrimePayload }).annotate(ClusterSchema.Persisted, true),
])

export const searchConsoleSiteEntityId = (orgId: string, siteId: string) => `${orgId}:${siteId}`

export const makeSearchConsoleSiteEntityLayer = (
	runSite: (
		orgId: string,
		siteId: string,
		mode: "tick" | "prime",
	) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	SearchConsoleSiteEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* SearchConsoleSiteEntity.client
			const scheduleNext = (orgId: string, siteId: string, nextAtMs: number | null) =>
				Effect.gen(function* () {
					if (nextAtMs === null) return
					const now = yield* Clock.currentTimeMillis
					const dueAt = clampNextWake(now, nextAtMs)
					const client = makeClient(searchConsoleSiteEntityId(orgId, siteId))
					yield* enqueueWithRetry(
						"SearchConsoleSite.Poll",
						{ orgId, siteId, dueAt },
						client.Poll(
							new SearchConsolePollPayload({
								orgId,
								siteId,
								dueAt,
								slot: slotFor(dueAt, 30_000),
							}),
							{ discard: true },
						),
					)
				})
			return SearchConsoleSiteEntity.of({
				Poll: ({ payload }) =>
					runSite(payload.orgId, payload.siteId, "tick").pipe(
						Effect.flatMap(({ nextAtMs }) =>
							scheduleNext(payload.orgId, payload.siteId, nextAtMs),
						),
					),
				Prime: ({ payload }) =>
					runSite(payload.orgId, payload.siteId, "prime").pipe(
						Effect.flatMap(({ nextAtMs }) =>
							scheduleNext(payload.orgId, payload.siteId, nextAtMs),
						),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

// ── Cost source entity ───────────────────────────────────────────────────────────────────────

export class CostSourceSyncPayload extends Schema.Class<CostSourceSyncPayload>("CostSourceSyncPayload")({
	orgId: Schema.String,
	sourceId: Schema.String,
	dueAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `sync:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export const CostSourceEntity = Entity.make("CostSource", [
	Rpc.make("Sync", { payload: CostSourceSyncPayload }).annotate(ClusterSchema.Persisted, true),
])

export const costSourceEntityId = (orgId: string, sourceId: string) => `${orgId}:${sourceId}`

export const makeCostSourceEntityLayer = (
	runSource: (orgId: string, sourceId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	CostSourceEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* CostSourceEntity.client
			return CostSourceEntity.of({
				Sync: ({ payload }) =>
					runSource(payload.orgId, payload.sourceId).pipe(
						Effect.flatMap(({ nextAtMs }) => {
							if (nextAtMs === null) return Effect.void
							return Clock.currentTimeMillis.pipe(
								Effect.flatMap((now) => {
									const dueAt = clampNextWake(now, nextAtMs)
									const client = makeClient(
										costSourceEntityId(payload.orgId, payload.sourceId),
									)
									return enqueueWithRetry(
										"CostSource.Sync",
										{ orgId: payload.orgId, sourceId: payload.sourceId, dueAt },
										client.Sync(
											new CostSourceSyncPayload({
												orgId: payload.orgId,
												sourceId: payload.sourceId,
												dueAt,
												slot: slotFor(dueAt, 30_000),
											}),
											{ discard: true },
										),
									)
								}),
							)
						}),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

// ── Generic integration poller entity (all 13 leased integration pollers) ────────────────────

export class IntegrationPollPayload extends Schema.Class<IntegrationPollPayload>("IntegrationPollPayload")({
	kind: IntegrationPollerKind,
	targetId: Schema.String,
	orgId: Schema.optional(Schema.String),
	dueAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `poll:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export class IntegrationPollNowPayload extends Schema.Class<IntegrationPollNowPayload>(
	"IntegrationPollNowPayload",
)({
	kind: IntegrationPollerKind,
	targetId: Schema.String,
	orgId: Schema.optional(Schema.String),
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `now:${this.slot}`
	}
}

export const IntegrationPollerEntity = Entity.make("IntegrationPoller", [
	Rpc.make("Poll", { payload: IntegrationPollPayload }).annotate(ClusterSchema.Persisted, true),
	Rpc.make("PollNow", { payload: IntegrationPollNowPayload }).annotate(ClusterSchema.Persisted, true),
])

export const integrationPollerEntityId = (kind: IntegrationPollerKind, targetId: string) =>
	`${kind}:${targetId}`

export const makeIntegrationPollerEntityLayer = (
	runTarget: (input: {
		readonly kind: IntegrationPollerKind
		readonly targetId: string
		readonly orgId?: string | undefined
	}) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	IntegrationPollerEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* IntegrationPollerEntity.client
			const scheduleNext = (
				kind: IntegrationPollerKind,
				targetId: string,
				orgId: string | undefined,
				nextAtMs: number | null,
			) =>
				Effect.gen(function* () {
					if (nextAtMs === null) return
					const now = yield* Clock.currentTimeMillis
					const dueAt = clampNextWake(now, nextAtMs)
					const cadence = INTEGRATION_POLLER_CADENCE_MS[kind]
					const client = makeClient(integrationPollerEntityId(kind, targetId))
					yield* enqueueWithRetry(
						"IntegrationPoller.Poll",
						{ kind, targetId, dueAt },
						client.Poll(
							new IntegrationPollPayload({
								kind,
								targetId,
								...Option.match(Option.fromUndefinedOr(orgId), {
									onNone: () => undefined,
									onSome: (value) => ({ orgId: value }),
								}),
								dueAt,
								slot: slotFor(dueAt, Num.ReducerMin.combine(cadence, MINUTE_MS)),
							}),
							{ discard: true },
						),
					)
				})
			return IntegrationPollerEntity.of({
				Poll: ({ payload }) =>
					runTarget({
						kind: payload.kind,
						targetId: payload.targetId,
						orgId: payload.orgId,
					}).pipe(
						Effect.flatMap(({ nextAtMs }) =>
							scheduleNext(payload.kind, payload.targetId, payload.orgId, nextAtMs),
						),
					),
				PollNow: ({ payload }) =>
					runTarget({
						kind: payload.kind,
						targetId: payload.targetId,
						orgId: payload.orgId,
					}).pipe(
						Effect.flatMap(({ nextAtMs }) =>
							scheduleNext(payload.kind, payload.targetId, payload.orgId, nextAtMs),
						),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

export const POLLERS_CLUSTER_ENTITIES = [
	SearchConsoleSiteEntity,
	CostSourceEntity,
	IntegrationPollerEntity,
] as const

/** Dispatches a `PollersClusterTrigger` directly to the local cluster `Sharding` / `WorkflowEngine`. */
export const dispatchPollersClusterTrigger = (trigger: PollersClusterTrigger) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		switch (trigger._tag) {
			case "SearchConsoleSite": {
				const makeClient = yield* SearchConsoleSiteEntity.client
				const client = makeClient(searchConsoleSiteEntityId(trigger.orgId, trigger.siteId))
				if (trigger.prime === true) {
					yield* enqueueWithRetry(
						"SearchConsoleSite.Prime",
						{ orgId: trigger.orgId, siteId: trigger.siteId },
						client.Prime(
							new SearchConsolePrimePayload({
								orgId: trigger.orgId,
								siteId: trigger.siteId,
								slot: slotFor(now, 30_000),
							}),
							{ discard: true },
						),
					)
				} else {
					const dueAt = trigger.dueAt ?? now
					yield* enqueueWithRetry(
						"SearchConsoleSite.Poll",
						{ orgId: trigger.orgId, siteId: trigger.siteId, dueAt },
						client.Poll(
							new SearchConsolePollPayload({
								orgId: trigger.orgId,
								siteId: trigger.siteId,
								dueAt,
								slot: slotFor(dueAt, 30_000),
							}),
							{ discard: true },
						),
					)
				}
				return
			}
			case "CostSource": {
				const makeClient = yield* CostSourceEntity.client
				const client = makeClient(costSourceEntityId(trigger.orgId, trigger.sourceId))
				const dueAt = trigger.dueAt ?? now
				yield* enqueueWithRetry(
					"CostSource.Sync",
					{ orgId: trigger.orgId, sourceId: trigger.sourceId, dueAt },
					client.Sync(
						new CostSourceSyncPayload({
							orgId: trigger.orgId,
							sourceId: trigger.sourceId,
							dueAt,
							slot: slotFor(dueAt, 30_000),
						}),
						{ discard: true },
					),
				)
				return
			}
			case "IntegrationPoller": {
				const makeClient = yield* IntegrationPollerEntity.client
				const client = makeClient(integrationPollerEntityId(trigger.kind, trigger.targetId))
				if (trigger.immediate === true) {
					yield* enqueueWithRetry(
						"IntegrationPoller.PollNow",
						{ kind: trigger.kind, targetId: trigger.targetId },
						client.PollNow(
							new IntegrationPollNowPayload({
								kind: trigger.kind,
								targetId: trigger.targetId,
								...Option.match(Option.fromUndefinedOr(trigger.orgId), {
									onNone: () => undefined,
									onSome: (orgId) => ({ orgId }),
								}),
								slot: slotFor(now, 15_000),
							}),
							{ discard: true },
						),
					)
				} else {
					const dueAt = trigger.dueAt ?? now
					const cadence = INTEGRATION_POLLER_CADENCE_MS[trigger.kind]
					yield* enqueueWithRetry(
						"IntegrationPoller.Poll",
						{ kind: trigger.kind, targetId: trigger.targetId, dueAt },
						client.Poll(
							new IntegrationPollPayload({
								kind: trigger.kind,
								targetId: trigger.targetId,
								...Option.match(Option.fromUndefinedOr(trigger.orgId), {
									onNone: () => undefined,
									onSome: (orgId) => ({ orgId }),
								}),
								dueAt,
								slot: slotFor(dueAt, Num.ReducerMin.combine(cadence, MINUTE_MS)),
							}),
							{ discard: true },
						),
					)
				}
				return
			}
			case "PostMergeReview": {
				const decoded = Schema.decodeOption(PostMergeWake)({
					orgId: trigger.orgId,
					reviewId: trigger.reviewId,
					commentAttempt: trigger.commentAttempt,
					dueAt: trigger.dueAt,
					mode: "active",
				})
				if (decoded._tag === "Some") {
					yield* enqueueWithRetry(
						"PostMergeWorkflow.execute",
						{ orgId: trigger.orgId, reviewId: trigger.reviewId },
						PostMergeWorkflow.execute(decoded.value, { discard: true }).pipe(Effect.asVoid),
					)
				}
				return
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

		const triggers: Array<PollersClusterTrigger> = []
		for (const site of sites) {
			triggers.push({
				_tag: "SearchConsoleSite",
				orgId: site.orgId,
				siteId: site.siteId,
				dueAt: nowMs,
			})
		}
		for (const source of costSources) {
			triggers.push({
				_tag: "CostSource",
				orgId: source.orgId,
				sourceId: source.sourceId,
				dueAt: nowMs,
			})
		}
		for (const row of cfOrgs) {
			triggers.push({
				_tag: "IntegrationPoller",
				kind: "cloudflare_analytics",
				targetId: row.orgId,
				orgId: row.orgId,
				dueAt: nowMs,
			})
		}
		for (const row of gcpConnectors) {
			if (row.metricsEnabled) {
				triggers.push({
					_tag: "IntegrationPoller",
					kind: "gcp_metrics",
					targetId: row.id,
					orgId: row.orgId,
					dueAt: nowMs,
				})
			}
			if (row.securityEnabled) {
				triggers.push({
					_tag: "IntegrationPoller",
					kind: "gcp_security",
					targetId: row.id,
					orgId: row.orgId,
					dueAt: nowMs,
				})
			}
		}
		for (const row of psOrgs) {
			triggers.push({
				_tag: "IntegrationPoller",
				kind: "planetscale",
				targetId: row.orgId,
				orgId: row.orgId,
				dueAt: nowMs,
			})
		}
		for (const row of railwayOrgs) {
			triggers.push({
				_tag: "IntegrationPoller",
				kind: "railway_metrics",
				targetId: row.orgId,
				orgId: row.orgId,
				dueAt: nowMs,
			})
		}
		for (const row of vercelOrgs) {
			triggers.push({
				_tag: "IntegrationPoller",
				kind: "vercel",
				targetId: row.orgId,
				orgId: row.orgId,
				dueAt: nowMs,
			})
		}
		for (const row of supabaseOrgs) {
			triggers.push(
				{
					_tag: "IntegrationPoller",
					kind: "supabase_logs",
					targetId: row.orgId,
					orgId: row.orgId,
					dueAt: nowMs,
				},
				{
					_tag: "IntegrationPoller",
					kind: "supabase_insights",
					targetId: row.orgId,
					orgId: row.orgId,
					dueAt: nowMs,
				},
				{
					_tag: "IntegrationPoller",
					kind: "supabase_discovery",
					targetId: row.orgId,
					orgId: row.orgId,
					dueAt: nowMs,
				},
			)
		}
		for (const row of awsConns) {
			triggers.push({
				_tag: "IntegrationPoller",
				kind: "aws_connections",
				targetId: row.id,
				orgId: row.orgId,
				dueAt: nowMs,
			})
			if (row.grantedModules !== null) {
				triggers.push({
					_tag: "IntegrationPoller",
					kind: "aws_security",
					targetId: row.id,
					orgId: row.orgId,
					dueAt: nowMs,
				})
			}
		}
		for (const row of fleetConns) {
			triggers.push(
				{
					_tag: "IntegrationPoller",
					kind: "fleet",
					targetId: row.id,
					orgId: row.orgId,
					dueAt: nowMs,
				},
				{
					_tag: "IntegrationPoller",
					kind: "fleet_findings",
					targetId: row.id,
					orgId: row.orgId,
					dueAt: nowMs,
				},
			)
		}
		return Arr.fromIterable(triggers)
	})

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
		makeSearchConsoleSiteEntityLayer(handlers.searchConsole),
		makeCostSourceEntityLayer(handlers.costSource),
		makeIntegrationPollerEntityLayer(handlers.integration),
	)
