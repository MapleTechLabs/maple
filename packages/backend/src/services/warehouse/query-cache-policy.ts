import { Number as Num, Array as Arr } from "effect"
import type { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { computeBucketSeconds, parseWarehouseDateTime } from "@maple/query-engine"
import {
	isTimeBucketQueryCachePolicy,
	logsCount,
	logsTimeseries,
	productEventsTimeseries,
	queryDefinitionCacheIdentity,
	resolveQueryDefinitionCache,
	toLogsCountInput,
	toLogsTimeseriesInput,
	toProductEventsTimeseriesInput,
	type QueryDefinition,
} from "@maple/query-engine/registry"
import {
	buildCacheKey,
	buildDirectRouteCacheKey,
	cacheTtlForQueryKind,
	timeRangeCache,
	type TimeRangeBounds,
} from "@maple/query-engine/runtime"

type CacheInput = Pick<QueryEngineExecuteRequest, "startTime" | "endTime" | "query">

/** The reason is recorded on the cachedExecute span, including when several fallbacks apply. */
export function selectQueryCachePath(
	query: CacheInput["query"],
	{ startMs, endMs }: Pick<TimeRangeBounds, "startMs" | "endMs">,
	enabled: boolean,
) {
	if (query.kind !== "timeseries") return { kind: "blob", reason: "not_timeseries" } as const
	// SQL ranks groups across the entire window. Independently ranked slices can lose winners.
	if (query.seriesLimit !== undefined && Arr.some(query.groupBy ?? [], (key) => key !== "none")) {
		return { kind: "blob", reason: "series_limit", endMs } as const
	}
	if (!enabled) return { kind: "blob", reason: "bucket_cache_disabled" } as const
	const bucketSeconds = query.bucketSeconds ?? computeBucketSeconds(startMs, endMs)
	if (Num.subtract(endMs, startMs) < Num.multiply(bucketSeconds, 1000)) {
		return { kind: "blob", reason: "range_below_one_bucket" } as const
	}

	// Pin the outer step so narrower cache fills cannot recompute a smaller one.
	return { kind: "bucket", startMs, endMs, query: { ...query, bucketSeconds } } as const
}

export type BlobPlan = Extract<ReturnType<typeof selectQueryCachePath>, { kind: "blob" }>
export type BucketPlan = Extract<ReturnType<typeof selectQueryCachePath>, { kind: "bucket" }>

/** Keep the definition and its input paired while selecting the appropriate cache identity. */
function forRegisteredQuery<A>(
	{ query, startTime, endTime }: CacheInput,
	resolve: <P, R>(definition: QueryDefinition<P, R>, input: P) => A,
): A | undefined {
	if (query.kind === "count" && query.source === "logs") {
		return resolve(logsCount, toLogsCountInput(startTime, endTime, query))
	}
	if (query.kind !== "timeseries") return undefined
	const step =
		query.bucketSeconds ??
		computeBucketSeconds(parseWarehouseDateTime(startTime), parseWarehouseDateTime(endTime))
	switch (query.source) {
		case "logs":
			return resolve(logsTimeseries, toLogsTimeseriesInput(startTime, endTime, query, step))
		case "product_events":
			return resolve(
				productEventsTimeseries,
				toProductEventsTimeseriesInput(startTime, endTime, query, step),
			)
		default:
			return undefined
	}
}

/** Bucket fingerprints already include the step. The registry omits the moving time range. */
export function bucketCacheIdentity(request: QueryEngineExecuteRequest, plan: BucketPlan) {
	return (
		forRegisteredQuery({ ...request, query: plan.query }, (definition, input) => {
			const policy = resolveQueryDefinitionCache(definition, input, 0)
			return isTimeBucketQueryCachePolicy(policy)
				? queryDefinitionCacheIdentity(definition, input, policy.identity(input))
				: undefined
		}) ?? plan.query
	)
}

export function blobCacheOptions(
	orgId: string,
	dataScopeKey: string,
	request: QueryEngineExecuteRequest,
	nowMs: number,
	plan: BlobPlan,
) {
	if (plan.reason === "series_limit") {
		// Even a small time shift can change the winning groups.
		return {
			key: `ranked:${buildCacheKey(orgId, dataScopeKey, request, 0)}`,
			ttlSeconds: cacheTtlForQueryKind(request.query.kind),
		}
	}
	const registered = forRegisteredQuery(request, (definition, input) => {
		const declared = resolveQueryDefinitionCache(definition, input, nowMs)
		const policy = isTimeBucketQueryCachePolicy(declared)
			? { ...declared.fallback, snapWindowSeconds: 0 }
			: declared
		if (!policy) return undefined
		return {
			key: buildDirectRouteCacheKey(
				orgId,
				dataScopeKey,
				definition.id,
				queryDefinitionCacheIdentity(definition, input),
				policy,
			),
			ttlSeconds: policy.ttlSeconds,
		}
	})
	if (registered) return registered

	const kind = request.query.kind
	const policy = kind === "breakdown" || kind === "sparklines" ? timeRangeCache(request, nowMs) : undefined
	// A shifted window can change the first row or the chart's bucket grid.
	const snap =
		kind === "list" || kind === "timeseries" || kind === "sparklines" ? 0 : policy?.snapWindowSeconds
	return {
		key: buildCacheKey(orgId, dataScopeKey, request, snap),
		ttlSeconds: policy?.ttlSeconds ?? cacheTtlForQueryKind(kind),
	}
}
