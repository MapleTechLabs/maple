// BOUNDARY-FILE: The direct-route cache accepts arbitrary payloads and their codecs.
import { createHash } from "node:crypto"
import { Clock, Context, Effect, identity, Layer, Option, type Schema } from "effect"
import { EdgeCacheService } from "@maple/cache"
import type { QueryEngineExecuteRequest, QueryEngineExecuteResponse } from "@maple/domain/query-engine"
import type { QueryEngineTimeoutError, TenantContext } from "@maple/domain/http"
import { BucketCacheService } from "@maple/query-engine/caching"
import {
	makeQueryEngineEvaluateWithCache,
	makeQueryEngineEvaluateSeries,
	withTimeout,
	type BucketGroupObs,
	type GroupedAlertObservation,
	type DirectRouteCachePolicyInput,
	type QueryEngineDirectError,
	type QueryEngineEvaluationError,
	type AlertEvaluateRequest,
	type QueryEngineRouteError,
} from "@maple/query-engine/runtime"
import { readHorizonKey } from "../auth/tinybird-read-horizon"
import { OrgClickHouseRuntimeConfig } from "../org/OrgClickHouseRuntimeConfig"
import { PromqlQueryService } from "../promql/PromqlQueryService"
import { RetentionService } from "../retention/RetentionService"
import { WarehouseQueryService } from "./WarehouseQueryService"
import {
	effectiveDataScopeKey,
	effectiveRetentionHorizon,
	providePinnedScope,
	type PinnedClickHouse,
	type ResolvedCacheScope,
} from "./data-scope"
import { makeCachedExecute } from "./query-cached-execute"
import { makeCachedDirect } from "./query-cached-direct"

export interface QueryEngineServiceApi {
	readonly execute: (
		tenant: TenantContext,
		request: QueryEngineExecuteRequest,
	) => Effect.Effect<QueryEngineExecuteResponse, QueryEngineRouteError>
	/**
	 * Evaluate an alert query and return one observation per group. Takes any
	 * alert source — a structured spec or user-authored ClickHouse SQL (which is
	 * macro-expanded via `$__orgFilter` / `$__timeFilter` / `$__timeGroup` before
	 * execution) — so callers never branch on the rule kind. When the source has
	 * no grouping the result is a length-1 array with `groupKey = "all"`; the
	 * reducer collapses each group's bucket series down to a scalar.
	 */
	readonly evaluate: (
		tenant: TenantContext,
		request: AlertEvaluateRequest,
	) => Effect.Effect<ReadonlyArray<GroupedAlertObservation>, QueryEngineEvaluationError>
	/**
	 * Evaluate an alert query and return the per-(bucket, group) observations
	 * instead of a reduced scalar per group. One bucket == one evaluation window,
	 * so the series is exactly what the scheduler would have observed per tick.
	 * Uncached — backs the ad-hoc rule preview chart.
	 */
	readonly evaluateSeries: (
		tenant: TenantContext,
		request: AlertEvaluateRequest,
	) => Effect.Effect<ReadonlyArray<BucketGroupObs>, QueryEngineEvaluationError>
	/**
	 * Edge-cache a direct-route query keyed by `(orgId, routeName, payload)`.
	 * A numeric policy preserves the legacy TTL-aligned snap behavior. Routes can
	 * instead pass a versioned policy to tune TTL and time-key snapping
	 * independently without changing the storage service.
	 */
	readonly cachedDirect: <A, E extends QueryEngineDirectError>(
		tenant: TenantContext,
		routeName: string,
		payload: unknown,
		effect: Effect.Effect<A, E>,
		policy?: DirectRouteCachePolicyInput,
		/** How the value crosses the cache's JSON round trip, when plain JSON would change it. */
		schema?: Schema.Codec<A, unknown>,
		/** The write's TTL from the computed value, overriding the policy's. The key is unchanged. */
		ttlSecondsFor?: (value: A) => number,
	) => Effect.Effect<A, E | QueryEngineTimeoutError>
}

export class QueryEngineService extends Context.Service<QueryEngineService, QueryEngineServiceApi>()(
	"@maple/backend/services/QueryEngineService",
	{
		make: Effect.gen(function* () {
			const warehouse = yield* WarehouseQueryService
			const edgeCache = yield* EdgeCacheService
			const bucketCache = yield* BucketCacheService
			const retention = yield* Effect.serviceOption(RetentionService)
			const clickHouse = yield* Effect.serviceOption(OrgClickHouseRuntimeConfig)
			const promql = yield* PromqlQueryService
			const evaluateImpl = makeQueryEngineEvaluateWithCache(warehouse)
			const evaluateSeriesImpl = makeQueryEngineEvaluateSeries(warehouse)

			// Which database answers the org: the managed warehouse, or a digest of the org's own ClickHouse.
			// Keys without a suffix predate this and may hold either's rows, so nothing reads them now.
			// When the settings cannot be read the key is never shared, so nothing mixes.
			const resolveDestination = (
				tenant: TenantContext,
			): Effect.Effect<{ key: string; pinned: Option.Option<PinnedClickHouse> }> =>
				Option.match(clickHouse, {
					onNone: () => Effect.succeed({ key: "", pinned: Option.none() }),
					onSome: (settings) =>
						settings.resolveRuntimeConfig(tenant.orgId).pipe(
							Effect.map((config) => ({
								key: Option.match(config, {
									onNone: () => "|managed",
									onSome: ({ url, user, database }) =>
										`|ch:${createHash("sha256")
											.update(`${url}\n${user}\n${database}`, "utf8")
											.digest("hex")}`,
								}),
								pinned: Option.some({ orgId: tenant.orgId, config }),
							})),
							Effect.catch((error) =>
								Effect.annotateCurrentSpan({
									"cache.destination": "unresolved",
									"cache.destination_error": error.message,
								}).pipe(
									Effect.andThen(Clock.currentTimeMillis),
									Effect.map((nowMs) => ({
										key: `|ch:unresolved:${nowMs}`,
										pinned: Option.none(),
									})),
								),
							),
						),
				})

			// Retention read horizons narrow what rows the warehouse returns, so every
			// query-engine cache must partition on them alongside the data scope and pin
			// the resolved horizon onto the miss computation so a mid-miss policy change
			// cannot store rows read under a newer horizon under the older horizon's key.
			// The database is pinned for the same reason.
			const resolveCacheScope = (tenant: TenantContext): Effect.Effect<ResolvedCacheScope> =>
				Effect.gen(function* () {
					const destination = yield* resolveDestination(tenant)
					const dataScope = `${yield* effectiveDataScopeKey(tenant)}${destination.key}`
					if (Option.isNone(retention)) {
						return { key: dataScope, retention: Option.none(), clickHouse: destination.pinned }
					}
					const horizon = yield* effectiveRetentionHorizon(
						tenant.orgId,
						retention.value.readHorizon,
					)
					const horizonKey = readHorizonKey(horizon)
					return {
						key: horizonKey === "" ? dataScope : `${dataScope}|r:${horizonKey}`,
						retention: Option.some({ orgId: tenant.orgId, horizon }),
						clickHouse: destination.pinned,
					}
				})

			// A moving alert window only shares work inside its scheduler invocation.
			const evaluate = Effect.fn("QueryEngineService.cachedEvaluate")(function* (
				tenant: TenantContext,
				request: AlertEvaluateRequest,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: tenant.orgId,
					"query.sourceKind": request.source.kind,
				})
				const resolved = request.source.kind === "spec" ? yield* resolveCacheScope(tenant) : undefined
				const { observations, outcome } = yield* withTimeout(
					evaluateImpl(tenant, request, resolved?.key).pipe(
						resolved === undefined ? identity : providePinnedScope(resolved),
					),
				)
				yield* Effect.annotateCurrentSpan({
					"cache.path": outcome === "bypass" ? "none" : "invocation",
					"cache.outcome": outcome,
					"cache.hit": outcome === "hit",
					"cache.warehouse_avoided": outcome === "hit",
				})
				return observations
			})

			// Keep the timeout inside the preview span so it owns the timeout
			// annotation and records the error rather than just interruption.
			const evaluateSeries = (tenant: TenantContext, request: AlertEvaluateRequest) =>
				withTimeout(evaluateSeriesImpl(tenant, request)).pipe(
					Effect.withSpan("QueryEngineService.evaluateSeries", {
						attributes: { orgId: tenant.orgId },
					}),
				)

			return {
				execute: makeCachedExecute(warehouse, promql, edgeCache, bucketCache, resolveCacheScope),
				evaluate,
				evaluateSeries,
				cachedDirect: makeCachedDirect(warehouse, edgeCache, resolveCacheScope),
			} satisfies QueryEngineServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				WarehouseQueryService.layer,
				PromqlQueryService.layer,
				BucketCacheService.layer,
				RetentionService.layer,
				OrgClickHouseRuntimeConfig.layer,
			),
		),
	)
}
