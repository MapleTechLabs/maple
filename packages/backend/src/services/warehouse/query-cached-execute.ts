import { Clock, Effect } from "effect"
import type { EdgeCacheServiceApi } from "@maple/cache"
import type { TenantContext } from "@maple/domain/http"
import { QueryEngineExecuteRequest, QueryEngineExecuteResponse } from "@maple/domain/query-engine"
import { formatWarehouseDateTime } from "@maple/query-engine"
import type { BucketCacheServiceApi } from "@maple/query-engine/caching"
import { makeQueryEngineExecute, withTimeout } from "@maple/query-engine/runtime"
import type { PromqlQueryService } from "../promql/PromqlQueryService"
import type { WarehouseQueryServiceApi } from "./WarehouseQueryService"
import { effectiveDataScopeKey } from "./data-scope"
import {
	blobCacheOptions,
	bucketCacheIdentity,
	selectQueryCachePath,
	type BucketPlan,
} from "./query-cache-policy"
import { recordBucketCacheOutcome, recordCacheOutcome, recordExecuteDuration } from "./query-cache-telemetry"
import { executePromqlLabelValues } from "./query-promql"

export function makeCachedExecute(
	warehouse: WarehouseQueryServiceApi,
	promql: Pick<typeof PromqlQueryService.Service, "labelValues">,
	edgeCache: EdgeCacheServiceApi,
	bucketCache: BucketCacheServiceApi,
) {
	const execute = makeQueryEngineExecute(warehouse)

	const blob = Effect.fn("QueryEngineService.legacyBlobCachedExecute")(function* (
		tenant: TenantContext,
		request: QueryEngineExecuteRequest,
	) {
		const startMs = yield* Clock.currentTimeMillis
		const scope = yield* effectiveDataScopeKey(tenant)
		const options = blobCacheOptions(tenant.orgId, scope, request, startMs)
		const { value, hit } = yield* edgeCache.getOrCompute(
			{ bucket: "qe-execute", ...options, schema: QueryEngineExecuteResponse },
			request.query.kind === "promqlLabelValues"
				? executePromqlLabelValues(promql.labelValues, tenant, request, request.query)
				: execute(tenant, request),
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
		const outcome = yield* bucketCache.getOrComputeBuckets(
			{
				orgId: tenant.orgId,
				dataScopeKey: yield* effectiveDataScopeKey(tenant),
				query: bucketCacheIdentity(request, plan),
				bucketSeconds: plan.query.bucketSeconds,
				startMs: plan.startMs,
				endMs: plan.endMs,
			},
			({ startMs, endMs }) =>
				execute(
					tenant,
					new QueryEngineExecuteRequest({
						...request,
						query: plan.query,
						startTime: formatWarehouseDateTime(startMs),
						endTime: formatWarehouseDateTime(endMs),
					}),
				).pipe(Effect.map(({ result }) => (result.kind === "timeseries" ? result.data : []))),
			// Warm once before a multi-range fill to avoid concurrent cold config lookups.
			warehouse.warmRoute(tenant),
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
				const plan = selectQueryCachePath(request, bucketCache.enabled)
				if (plan.kind === "blob") {
					yield* Effect.annotateCurrentSpan({
						"cache.path": "blob",
						"cache.blob_reason": plan.reason,
					})
					return yield* blob(tenant, request)
				}
				yield* Effect.annotateCurrentSpan("cache.path", "bucket")
				return yield* bucket(tenant, request, plan)
			}).pipe(
				Effect.withSpan("QueryEngineService.cachedExecute", { attributes: { orgId: tenant.orgId } }),
			),
		)
	})
}
