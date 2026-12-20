import { CacheBackend, EdgeCacheService, makeMemoryBackend, type EdgeCacheBackend } from "@maple/cache"
import { Number as Num, Effect, Layer, Ref } from "effect"
import type { OrgId } from "@maple/domain/http"
import { ORG_CH_CONFIG_CACHE_BUCKET, OrgClickHouseRuntimeConfig } from "../org/OrgClickHouseRuntimeConfig"
import { WarehouseQueryService, type WarehouseQueryServiceApi } from "./WarehouseQueryService"

/**
 * Counts cold org warehouse-config resolutions: each one is an edge-cache
 * compute (a Postgres point read) that ends in a put to the org-config bucket.
 */
export const makeOrgConfigProbe = Effect.gen(function* () {
	const computes = yield* Ref.make(0)
	const inner = makeMemoryBackend()
	const backend: EdgeCacheBackend = {
		...inner,
		put: (bucket, hash, value, ttlSeconds, nowMs) =>
			Effect.andThen(
				bucket === ORG_CH_CONFIG_CACHE_BUCKET
					? Ref.update(computes, (n) => Num.increment(n))
					: Effect.void,
				inner.put(bucket, hash, value, ttlSeconds, nowMs),
			),
	}
	const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(Layer.succeed(CacheBackend, backend)))
	// The real runtime-config reader, reading through the counting cache.
	const orgChRuntimeConfigLive = OrgClickHouseRuntimeConfig.layer.pipe(Layer.provide(edgeCacheLive))
	return { backend, edgeCacheLive, orgChRuntimeConfigLive, coldReads: Ref.get(computes) }
})

/**
 * Builds a warehouse stub whose routed calls can first resolve the tenant's
 * runtime config, as `WarehouseQueryService` does when it picks a route.
 */
export const configResolvingWarehouse = (
	make: (resolveConfig: (orgId: OrgId) => Effect.Effect<void>) => WarehouseQueryServiceApi,
): Layer.Layer<WarehouseQueryService, never, OrgClickHouseRuntimeConfig> =>
	Layer.effect(
		WarehouseQueryService,
		Effect.gen(function* () {
			const settings = yield* OrgClickHouseRuntimeConfig
			// oxlint-disable-next-line maple/no-effect-or-die -- Test probe helper; unexpected config resolution failure aborts the test.
			return make((orgId) => settings.resolveRuntimeConfig(orgId).pipe(Effect.orDie, Effect.asVoid))
		}),
	)
