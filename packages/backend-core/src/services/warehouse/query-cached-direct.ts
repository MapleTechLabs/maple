// BOUNDARY-FILE: Direct routes supply arbitrary payloads and codecs for JSON cache entries.
import { Clock, Effect, type Schema, Option } from "effect"
import type { TenantContext } from "@maple/domain/http"
import type { EdgeCacheServiceApi } from "@maple/cache"
import {
	buildDirectRouteCacheKey,
	resolveDirectRouteCachePolicy,
	withTimeout,
	type DirectRouteCachePolicyInput,
	type QueryEngineDirectError,
} from "@maple/query-engine/runtime"
import type { WarehouseQueryServiceApi } from "./WarehouseQueryService"
import { defaultCacheScopeFor, providePinnedRetentionHorizon, type ResolvedCacheScope } from "./data-scope"
import { recordCacheOutcome, recordExecuteDuration } from "./query-cache-telemetry"

export const makeCachedDirect = (
	warehouse: Pick<WarehouseQueryServiceApi, "warmRoute">,
	edgeCache: EdgeCacheServiceApi,
	resolveCacheScope: (tenant: TenantContext) => Effect.Effect<ResolvedCacheScope> = defaultCacheScopeFor,
) =>
	Effect.fn("QueryEngineService.cachedDirect")(function* <A, E extends QueryEngineDirectError>(
		tenant: TenantContext,
		routeName: string,
		payload: unknown,
		effect: Effect.Effect<A, E>,
		policyInput: DirectRouteCachePolicyInput = 15,
		schema?: Schema.Codec<A, unknown>,
		ttlSecondsFor?: (value: A) => number,
	) {
		// Keep a single span surrounding the timeout so it records the actual error.
		yield* Effect.annotateCurrentSpan({
			orgId: tenant.orgId,
			"maple.query_engine.route_name": routeName,
		})
		return yield* withTimeout(
			Effect.gen(function* () {
				const startMs = yield* Clock.currentTimeMillis
				// Settle the route before opening the cache read. A nested config lookup
				// would compete with it for a Worker connection and miss the 40ms deadline.
				// Warm-up is best effort. A real failure still surfaces from the compute.
				yield* warehouse.warmRoute(tenant)
				const policy = resolveDirectRouteCachePolicy(policyInput)
				const scope = yield* resolveCacheScope(tenant)
				const key = buildDirectRouteCacheKey(tenant.orgId, scope.key, routeName, payload, policy)
				const { value, hit } = yield* edgeCache.getOrCompute(
					{
						bucket: "qe-direct",
						key,
						ttlSeconds: ttlSecondsFor ?? policy.ttlSeconds,
						...Option.match(Option.fromUndefinedOr(schema), {
							onNone: () => undefined,
							onSome: (schema) => ({ schema }),
						}),
					},
					providePinnedRetentionHorizon(scope.retention)(effect),
				)
				yield* recordCacheOutcome(hit)
				yield* Effect.annotateCurrentSpan({
					"cache.hit": hit,
					"cache.policy_version": policy.version,
					"cache.configured_snap_window_seconds": policy.snapWindowSeconds,
					"cache.ttlSeconds": policy.ttlSeconds,
				})
				yield* recordExecuteDuration(startMs)
				return value
			}),
		)
	})
