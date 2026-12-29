import { Clock, Effect } from "effect"
import type { EdgeCacheServiceApi } from "@maple/cache"
import type { TenantContext } from "@maple/domain/http"
import { QueryEngineExecuteRequest, QueryEngineExecuteResponse } from "@maple/domain/query-engine"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import type { BucketCacheServiceApi } from "@maple/query-engine/caching"
import { makeQueryEngineExecute, validateExecute, withTimeout } from "@maple/query-engine/runtime"
import type { PromqlQueryService } from "../promql/PromqlQueryService"
import type { WarehouseQueryServiceApi } from "./WarehouseQueryService"
import { defaultCacheScopeFor, providePinnedScope, type ResolvedCacheScope } from "./data-scope"
import {
	blobCacheOptions,
	bucketCacheIdentity,
	selectQueryCachePath,
	snapLiveWindow,
	type BucketPlan,
	type BlobPlan,
} from "./query-cache-policy"
import { recordBucketCacheOutcome, recordCacheOutcome, recordExecuteDuration } from "./query-cache-telemetry"
import { executePromqlLabelValues } from "./query-promql"

// The runtime fills an extra point when the end is bucket-aligned. Keep charts that are
// cached whole on the same half-open timeline as bucket cache hits.
const trimEndPoint = (response: QueryEngineExecuteResponse, endMs: number) => {
	const { result } = response
	if (result.kind !== "timeseries") return response
	const last = result.data.at(-1)
	if (!last || parseWarehouseDateTime(last.bucket) < endMs) return response
	return new QueryEngineExecuteResponse({
		result: { ...result, data: result.data.slice(0, -1) },
	})
}

export function makeCachedExecute(
	warehouse: WarehouseQueryServiceApi,
	promql: Pick<typeof PromqlQueryService.Service, "labelValues">,
	edgeCache: EdgeCacheServiceApi,
	bucketCache: BucketCacheServiceApi,
	resolveCacheScope: (tenant: TenantContext) => Effect.Effect<ResolvedCacheScope> = defaultCacheScopeFor,
) {
	const execute = makeQueryEngineExecute(warehouse)

	const blob = Effect.fn("QueryEngineService.legacyBlobCachedExecute")(function* (
		tenant: TenantContext,
		asked: QueryEngineExecuteRequest,
		plan: BlobPlan,
	) {
		const startMs = yield* Clock.currentTimeMillis
		const request = plan.reason === "previous_sample" ? snapLiveWindow(asked, startMs, plan) : asked
		const scope = yield* resolveCacheScope(tenant)
		const options = blobCacheOptions(tenant.orgId, scope.key, request, startMs, plan)
		const compute =
			request.query.kind === "promqlLabelValues"
				? executePromqlLabelValues(promql.labelValues, tenant, request, request.query)
				: execute(tenant, request).pipe(
						Effect.map((response) =>
							plan.reason === "series_limit" || plan.reason === "previous_sample"
								? trimEndPoint(response, parseWarehouseDateTime(request.endTime))
								: response,
						),
					)
		const { value, hit } = yield* edgeCache.getOrCompute(
			{ bucket: "qe-execute", ...options, schema: QueryEngineExecuteResponse },
			providePinnedScope(scope)(compute),
		)
		yield* recordCacheOutcome(hit)
		yield* Effect.annotateCurrentSpan({ "cache.hit": hit, "cache.ttlSeconds": options.ttlSeconds })
		yield* recordExecuteDuration(startMs)
		return value
	})

	const bucket = Effect.fn("QueryEngineService.bucketCachedExecute")(function* (
		tenant: TenantContext,
		request: QueryEngineExecuteRequest,
		plan: BucketPlan,
	) {
		const started = yield* Clock.currentTimeMillis
		const scope = yield* resolveCacheScope(tenant)
		const pin = providePinnedScope(scope)
		const outcome = yield* bucketCache.getOrComputeBuckets(
			{
				orgId: tenant.orgId,
				dataScopeKey: scope.key,
				query: bucketCacheIdentity(request, plan),
				bucketSeconds: plan.query.bucketSeconds,
				startMs: plan.startMs,
				endMs: plan.endMs,
			},
			({ startMs, endMs }) =>
				pin(
					execute(
						tenant,
						new QueryEngineExecuteRequest({
							...request,
							query: plan.query,
							// Preserve fractional seconds at the original request boundaries.
							startTime:
								startMs === plan.startMs
									? request.startTime
									: formatWarehouseDateTime(startMs),
							endTime: endMs === plan.endMs ? request.endTime : formatWarehouseDateTime(endMs),
						}),
					).pipe(Effect.map(({ result }) => (result.kind === "timeseries" ? result.data : []))),
				),
			// Warm once before a multi-range fill to avoid concurrent cold config lookups.
			pin(warehouse.warmRoute(tenant)),
		)
		yield* recordBucketCacheOutcome(outcome)
		yield* recordExecuteDuration(started)
		return new QueryEngineExecuteResponse({
			result: { kind: "timeseries", source: plan.query.source, data: outcome.points },
		})
	})

	return Effect.fn("QueryEngineService.execute")(function* (
		tenant: TenantContext,
		request: QueryEngineExecuteRequest,
	) {
		return yield* withTimeout(
			Effect.gen(function* () {
				// Hits skip runtime validation and fills only validate their own slice.
				const bounds = yield* validateExecute(request)
				const plan = selectQueryCachePath(request.query, bounds, bucketCache.enabled)
				if (plan.kind === "blob") {
					yield* Effect.annotateCurrentSpan({
						"cache.path": "blob",
						"cache.blob_reason": plan.reason,
					})
					return yield* blob(tenant, request, plan)
				}
				yield* Effect.annotateCurrentSpan("cache.path", "bucket")
				return yield* bucket(tenant, request, plan)
			}).pipe(
				Effect.withSpan("QueryEngineService.cachedExecute", { attributes: { orgId: tenant.orgId } }),
			),
		)
	})
}
