// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import { Array as Arr, Clock, Context, Effect, Layer, Metric, type Schema, String as Str } from "effect"
import { computeBucketSeconds, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { QueryEngineExecuteRequest, QueryEngineExecuteResponse } from "@maple/domain/query-engine"
import {
	QueryEngineValidationError,
	type QueryEngineTimeoutError,
	type TenantContext,
} from "@maple/domain/http"
import {
	buildCacheKey,
	buildDirectRouteCacheKey,
	cacheTtlForQueryKind,
	makeQueryEngineEvaluate,
	makeQueryEngineEvaluateSeries,
	makeQueryEngineExecute,
	resolveDirectRouteCachePolicy,
	timeRangeCache,
	validateExecute,
	validateTimeRange,
	withTimeout,
	type BucketGroupObs,
	type GroupedAlertObservation,
	type DirectRouteCachePolicyInput,
	type QueryEngineDirectError,
	type QueryEngineEvaluationError,
	type AlertEvaluateRequest,
	type QueryEngineRouteError,
	type TimeRangeBounds,
} from "@maple/query-engine/runtime"
import { BucketCacheService } from "@maple/query-engine/caching"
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
import { EdgeCacheService } from "@maple/cache"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { PromqlQueryService } from "@maple/backend/services/promql/PromqlQueryService"
import { effectiveDataScopeKey } from "@maple/backend/services/warehouse/data-scope"
import * as QueryEngineMetrics from "@maple/backend/observability/QueryEngineMetrics"

// QueryEngineService — caching + orchestration. The pure lowering (validation,
// QuerySpec → CH, evaluate/raw-SQL) lives in `@maple/query-engine/runtime`; this
// service composes those impls, wires the edge + bucket caches, and exposes the
// tenant-scoped HTTP surface.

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

// The runtime fills an extra point when the end is bucket-aligned. Keep
// whole-window rankings on the same half-open timeline as bucket cache hits.
const trimRankedTimeline = (response: QueryEngineExecuteResponse, endMs: number) => {
	const { result } = response
	if (result.kind !== "timeseries") return response
	const last = result.data.at(-1)
	if (!last || parseWarehouseDateTime(last.bucket) < endMs) return response
	return new QueryEngineExecuteResponse({
		result: { ...result, data: result.data.slice(0, -1) },
	})
}

export class QueryEngineService extends Context.Service<QueryEngineService, QueryEngineServiceApi>()(
	"@maple/backend/services/QueryEngineService",
	{
		make: Effect.gen(function* () {
			const warehouse = yield* WarehouseQueryService
			const edgeCache = yield* EdgeCacheService
			const bucketCache = yield* BucketCacheService
			const runtimeExecute = makeQueryEngineExecute(warehouse)
			// Stateless over the warehouse, so built here rather than adding a layer requirement.
			const promql = yield* PromqlQueryService.make
			// PromQL label discovery answers like an attribute-values scan, cached the same way.
			const executeImpl = (tenant: TenantContext, request: QueryEngineExecuteRequest) => {
				const query = request.query
				if (query.kind !== "promqlLabelValues") return runtimeExecute(tenant, request)
				// The same range ceiling as every other kind, so a year-wide window is a 400, not a scan.
				return validateTimeRange(request).pipe(
					Effect.flatMap(({ startMs, endMs }) =>
						promql.labelValues(tenant, {
							name: query.label,
							// A blank selector is no selector, as an absent one: every value of the label.
							matches:
								query.match === undefined || Str.trim(query.match) === ""
									? []
									: [query.match],
							startMs,
							endMs,
						}),
					),
					Effect.map(
						({ data: values }) =>
							new QueryEngineExecuteResponse({
								result: {
									kind: "attributeValues",
									source: "metrics",
									data: Arr.map(values, (value) => ({ value, count: 0 })),
								},
							}),
					),
					Effect.catchTags({
						"@maple/backend/promql/PromqlBadQueryError": (error) =>
							Effect.fail(
								new QueryEngineValidationError({
									message: "Invalid PromQL label values query",
									details: [error.message],
								}),
							),
						"@maple/backend/promql/PromqlExecutionError": (error) =>
							Effect.fail(
								new QueryEngineValidationError({
									message: "PromQL label values query could not run",
									details: [error.message],
								}),
							),
					}),
				)
			}
			const evaluateImpl = makeQueryEngineEvaluate(warehouse)
			const evaluateSeriesImpl = makeQueryEngineEvaluateSeries(warehouse)

			// A request that has moved onto a registry definition. `apply` keeps the
			// definition and its input paired under one type parameter, so the cache
			// helpers see a matching `QueryDefinition<P, R>` / `P` rather than a union.
			interface MigratedDefinition {
				readonly kind: "count" | "time-buckets"
				readonly apply: <Out>(
					f: <Payload, Row>(definition: QueryDefinition<Payload, Row>, input: Payload) => Out,
				) => Out
			}
			const migrated = <Payload, Row>(
				kind: MigratedDefinition["kind"],
				definition: QueryDefinition<Payload, Row>,
				input: Payload,
			): MigratedDefinition => ({ kind, apply: (f) => f(definition, input) })

			const migratedDefinitionFor = (
				request: QueryEngineExecuteRequest,
				bucketSeconds?: number,
			): MigratedDefinition | undefined => {
				if (request.query.source === "logs" && request.query.kind === "count") {
					return migrated(
						"count",
						logsCount,
						toLogsCountInput(request.startTime, request.endTime, request.query),
					)
				}
				if (request.query.kind !== "timeseries") return undefined
				const resolvedBucketSeconds =
					bucketSeconds ??
					request.query.bucketSeconds ??
					computeBucketSeconds(
						parseWarehouseDateTime(request.startTime),
						parseWarehouseDateTime(request.endTime),
					)
				if (request.query.source === "product_events") {
					return migrated(
						"time-buckets",
						productEventsTimeseries,
						toProductEventsTimeseriesInput(
							request.startTime,
							request.endTime,
							request.query,
							resolvedBucketSeconds,
						),
					)
				}
				if (request.query.source === "logs") {
					return migrated(
						"time-buckets",
						logsTimeseries,
						toLogsTimeseriesInput(
							request.startTime,
							request.endTime,
							request.query,
							resolvedBucketSeconds,
						),
					)
				}
				return undefined
			}

			const canonicalResultCache = <Payload, Row>(
				tenant: TenantContext,
				dataScopeKey: string,
				definition: QueryDefinition<Payload, Row>,
				input: Payload,
				nowMs: number,
			) => {
				const declared = resolveQueryDefinitionCache(definition, input, nowMs)
				const policy = isTimeBucketQueryCachePolicy(declared) ? declared.fallback : declared
				if (policy === undefined) return undefined
				return {
					key: buildDirectRouteCacheKey(
						tenant.orgId,
						dataScopeKey,
						definition.id,
						queryDefinitionCacheIdentity(definition, input),
						policy,
					),
					policy,
				}
			}

			const recordCacheOutcome = (hit: boolean) =>
				Metric.update(
					hit ? QueryEngineMetrics.cacheHitsTotal : QueryEngineMetrics.cacheMissesTotal,
					1,
				)

			/**
			 * Coverage at or above which a bucket-cache lookup counts as a hit.
			 *
			 * The obvious test — "issued no warehouse query" — is unusable on this
			 * path: the trailing flux window is never cacheable, so a live dashboard
			 * always issues one, and the counter reported a miss on literally every
			 * request regardless of how well the cache was working. Coverage is what
			 * actually determines whether the request was cheap.
			 */
			const BUCKET_CACHE_HIT_COVERAGE = 0.9

			const recordBucketCacheOutcome = (outcome: {
				readonly bucketsHit: number
				readonly requestedBuckets: number
			}) =>
				Effect.gen(function* () {
					const coverage =
						outcome.requestedBuckets === 0 ? 1 : outcome.bucketsHit / outcome.requestedBuckets
					yield* Metric.update(QueryEngineMetrics.bucketCacheCoverageRatio, coverage)
					yield* recordCacheOutcome(coverage >= BUCKET_CACHE_HIT_COVERAGE)
				})

			const legacyBlobCachedExecute = Effect.fn("QueryEngineService.legacyBlobCachedExecute")(
				function* (
					tenant: TenantContext,
					request: QueryEngineExecuteRequest,
					rankedRange?: TimeRangeBounds,
				) {
					const startMs = yield* Clock.currentTimeMillis
					// The same scope the read runs under, so a limited role never shares an entry.
					const dataScopeKey = yield* effectiveDataScopeKey(tenant)
					// Even a small time shift can change the winning groups. Keep these
					// results separate from snapped keys and older, per-bucket rankings.
					const canonical =
						rankedRange !== undefined
							? {
									key: `ranked:${buildCacheKey(tenant.orgId, dataScopeKey, request, 0)}`,
									policy: { ttlSeconds: cacheTtlForQueryKind(request.query.kind) },
								}
							: migratedDefinitionFor(request)?.apply((definition, input) =>
									canonicalResultCache(tenant, dataScopeKey, definition, input, startMs),
								)
					const queryKind = request.query.kind
					const timeRangePolicy =
						canonical === undefined && (queryKind === "breakdown" || queryKind === "sparklines")
							? timeRangeCache(
									{ startTime: request.startTime, endTime: request.endTime },
									startMs,
								)
							: undefined
					const key =
						canonical?.key ??
						buildCacheKey(tenant.orgId, dataScopeKey, request, timeRangePolicy?.snapWindowSeconds)
					const ttlSeconds =
						canonical?.policy.ttlSeconds ??
						timeRangePolicy?.ttlSeconds ??
						cacheTtlForQueryKind(queryKind)
					const { value, hit } = yield* edgeCache.getOrCompute(
						{
							bucket: "qe-execute",
							key,
							ttlSeconds,
							schema: QueryEngineExecuteResponse,
						},
						executeImpl(tenant, request).pipe(
							Effect.map((response) =>
								rankedRange ? trimRankedTimeline(response, rankedRange.endMs) : response,
							),
						),
					)
					yield* recordCacheOutcome(hit)
					yield* Effect.annotateCurrentSpan("cache.hit", hit)
					yield* Effect.annotateCurrentSpan("cache.ttlSeconds", ttlSeconds)
					yield* Metric.update(
						QueryEngineMetrics.executeDurationMs,
						(yield* Clock.currentTimeMillis) - startMs,
					)
					return value
				},
			)

			const bucketCachedExecute = Effect.fn("QueryEngineService.bucketCachedExecute")(function* (
				tenant: TenantContext,
				request: QueryEngineExecuteRequest,
				bucketSeconds: number,
				range: TimeRangeBounds,
			) {
				if (request.query.kind !== "timeseries") {
					return yield* legacyBlobCachedExecute(tenant, request)
				}
				const source = request.query.source
				const perfStartMs = yield* Clock.currentTimeMillis
				// Pin bucketSeconds onto the query so the fan-out's narrowed ranges
				// don't let validateExecute recompute a smaller step — buckets must
				// match the outer cache's step exactly.
				const pinnedQuery = { ...request.query, bucketSeconds }
				const migratedQuery = migratedDefinitionFor(request, bucketSeconds)
				const cacheQuery =
					migratedQuery?.kind === "time-buckets"
						? migratedQuery.apply((definition, input) => {
								const policy = resolveQueryDefinitionCache(definition, input, 0)
								return isTimeBucketQueryCachePolicy(policy)
									? queryDefinitionCacheIdentity(definition, input, policy.identity(input))
									: pinnedQuery
							})
						: pinnedQuery

				const outcome = yield* bucketCache.getOrComputeBuckets(
					{
						orgId: tenant.orgId,
						dataScopeKey: yield* effectiveDataScopeKey(tenant),
						query: cacheQuery,
						bucketSeconds,
						startMs: range.startMs,
						endMs: range.endMs,
					},
					({ startMs, endMs }) =>
						executeImpl(
							tenant,
							new QueryEngineExecuteRequest({
								...request,
								query: pinnedQuery,
								// Only interior boundaries are guaranteed to be whole seconds.
								// Rounding a short partial tail can collapse it to an empty range.
								startTime:
									startMs === range.startMs
										? request.startTime
										: formatWarehouseDateTime(startMs),
								endTime:
									endMs === range.endMs ? request.endTime : formatWarehouseDateTime(endMs),
							}),
						).pipe(
							Effect.map((response) =>
								response.result.kind === "timeseries" ? response.result.data : [],
							),
						),
					// Resolve this org's warehouse route once before the fill fans
					// out. Without it each branch resolves it independently and they
					// all miss the in-isolate memo, because they start together:
					// measured in prod as the same config read running twice
					// concurrently at 2.90s each, against warehouse queries of 428ms
					// and 1179ms. The bucket cache only runs this on a >1-range fill,
					// so cache hits and single-range fills are unaffected.
					warehouse.warmRoute(tenant),
				)

				yield* Metric.update(QueryEngineMetrics.bucketCacheBucketsHit, outcome.bucketsHit)
				yield* Metric.update(QueryEngineMetrics.bucketCacheBucketsMissed, outcome.bucketsMissed)
				yield* Metric.update(QueryEngineMetrics.bucketCacheBucketsRequested, outcome.requestedBuckets)
				yield* Metric.update(
					QueryEngineMetrics.bucketCacheWarehouseQueries,
					outcome.warehouseQueryCount,
				)
				yield* Metric.update(QueryEngineMetrics.bucketCacheSegmentHits, outcome.segmentsHit)
				yield* Metric.update(QueryEngineMetrics.bucketCacheSegmentMisses, outcome.segmentsMissed)
				yield* Metric.update(QueryEngineMetrics.bucketCacheSegmentTimeouts, outcome.segmentsTimedOut)
				yield* Metric.update(QueryEngineMetrics.bucketCacheSegmentErrors, outcome.segmentsErrored)
				yield* Metric.update(QueryEngineMetrics.bucketCacheMissingRanges, outcome.missingRangeCount)
				yield* recordBucketCacheOutcome(outcome)
				yield* Effect.annotateCurrentSpan("cache.bucketsHit", outcome.bucketsHit)
				yield* Effect.annotateCurrentSpan("cache.bucketsMissed", outcome.bucketsMissed)
				yield* Effect.annotateCurrentSpan("cache.missingRangeCount", outcome.missingRangeCount)
				yield* Metric.update(
					QueryEngineMetrics.executeDurationMs,
					(yield* Clock.currentTimeMillis) - perfStartMs,
				)

				return new QueryEngineExecuteResponse({
					result: {
						kind: "timeseries",
						source,
						data: outcome.points,
					},
				})
			})

			const execute = Effect.fn("QueryEngineService.execute")(function* (
				tenant: TenantContext,
				request: QueryEngineExecuteRequest,
			) {
				return yield* withTimeout(
					Effect.gen(function* () {
						// A hit never reaches the runtime, and a fill only validates its own
						// slice. Enforce the caller's full range and budget before either cache.
						const rangeBounds = yield* validateExecute(request)
						const useBlobPath = (reason: string, rankedRange?: TimeRangeBounds) =>
							Effect.annotateCurrentSpan({
								"cache.path": "blob",
								"cache.blob_reason": reason,
							}).pipe(Effect.andThen(legacyBlobCachedExecute(tenant, request, rankedRange)))

						if (request.query.kind !== "timeseries") return yield* useBlobPath("not_timeseries")
						// SQL ranks groups across the entire window. Combining independently
						// ranked slices can both exceed the limit and discard winning points.
						if (
							request.query.seriesLimit !== undefined &&
							Arr.some(request.query.groupBy ?? [], (key) => key !== "none")
						) {
							return yield* useBlobPath("series_limit", rangeBounds)
						}
						if (!bucketCache.enabled) return yield* useBlobPath("bucket_cache_disabled")

						const bucketSeconds =
							request.query.bucketSeconds ??
							computeBucketSeconds(rangeBounds.startMs, rangeBounds.endMs)

						if (rangeBounds.endMs - rangeBounds.startMs < bucketSeconds * 1000) {
							return yield* useBlobPath("range_below_one_bucket")
						}

						yield* Effect.annotateCurrentSpan("cache.path", "bucket")
						return yield* bucketCachedExecute(tenant, request, bucketSeconds, rangeBounds)
					}).pipe(
						Effect.withSpan("QueryEngineService.cachedExecute", {
							attributes: { orgId: tenant.orgId },
						}),
					),
				)
			})

			// Not edge-cached: the window end moves every tick, so a key only repeats
			// within one tick (1.5% hits) and every miss paid a read and a write.
			// In-tick sharing is `withAlertEvaluationScope`. The span keeps its name for the
			// "Query Engine Cache" dashboard; `cache.hit` false makes its hit rate read 0.
			const evaluate = Effect.fn("QueryEngineService.cachedEvaluate")(function* (
				tenant: TenantContext,
				request: AlertEvaluateRequest,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: tenant.orgId,
					"cache.path": "none",
					"cache.hit": false,
				})
				return yield* withTimeout(evaluateImpl(tenant, request))
			})

			const cachedDirect = Effect.fn("QueryEngineService.cachedDirect")(function* <
				A,
				E extends QueryEngineDirectError,
			>(
				tenant: TenantContext,
				routeName: string,
				payload: unknown,
				effect: Effect.Effect<A, E>,
				policyInput: DirectRouteCachePolicyInput = 15,
				schema?: Schema.Codec<A, unknown>,
				ttlSecondsFor?: (value: A) => number,
			) {
				// Attributes go on the `Effect.fn` span, not an inner `withSpan` of the
				// same name. Wrapping the body in a second same-named span emitted two
				// spans per call: the inner one closed interrupt-only as `Ok` while the
				// outer recorded the real `Error`, so every timed-out request showed up
				// twice — once at 30s `Ok`, once at 30s `Error`.
				yield* Effect.annotateCurrentSpan({
					orgId: tenant.orgId,
					"maple.query_engine.route_name": routeName,
				})
				return yield* withTimeout(
					Effect.gen(function* () {
						const startMs = yield* Clock.currentTimeMillis
						// Settle the org's warehouse route BEFORE opening the cache read
						// below, not inside its `compute`.
						//
						// A Workers `cache.match()` holds one of the isolate's six
						// connection slots until it returns headers, and an abandoned read
						// is not cancellable — so a read issued while another is still
						// outstanding queues behind it. `compute` runs `resolveRoute` →
						// `resolveRuntimeConfig`, which used to issue exactly such a nested
						// read on the `org-ch-config` bucket while this one was still open.
						// Measured: every two-read request lost one of the two to the 40ms
						// deadline (46 of 46), and losing it cost this span a p50 of 720ms
						// against 140ms for a clean miss. One-read requests timed out 0
						// times in 36.
						//
						// Hoisting it does not merely reorder the two reads, it removes the
						// second: `resolveRuntimeConfig` keeps an isolate-level memo
						// (`runtimeConfigMemo`), so the call inside `compute` now answers from memory.
						//
						// `warmRoute` swallows its own failures — this is a warm, not a
						// gate. A genuine config failure still surfaces from `compute`,
						// with its own error channel and span, exactly as before.
						yield* warehouse.warmRoute(tenant)
						const policy = resolveDirectRouteCachePolicy(policyInput)
						const dataScopeKey = yield* effectiveDataScopeKey(tenant)
						const key = buildDirectRouteCacheKey(
							tenant.orgId,
							dataScopeKey,
							routeName,
							payload,
							policy,
						)
						const { value, hit } = yield* edgeCache.getOrCompute(
							{
								bucket: "qe-direct",
								key,
								ttlSeconds: ttlSecondsFor ?? policy.ttlSeconds,
								...(schema === undefined ? undefined : { schema }),
							},
							effect,
						)
						yield* recordCacheOutcome(hit)
						yield* Effect.annotateCurrentSpan("cache.hit", hit)
						yield* Effect.annotateCurrentSpan({
							"cache.policy_version": policy.version,
							"cache.snap_window_seconds": policy.snapWindowSeconds,
							"cache.ttlSeconds": policy.ttlSeconds,
						})
						yield* Metric.update(
							QueryEngineMetrics.executeDurationMs,
							(yield* Clock.currentTimeMillis) - startMs,
						)
						return value
					}),
				)
			})

			// `withTimeout` INSIDE the span, not outside it. `Effect.timeoutOrElse` is
			// `raceFirst(self, flatMap(sleep, orElse))`, so `orElse` runs as a sibling
			// of `self`: with the wrapping the other way round, the `query.timeout`
			// attribute it sets landed on whatever span was current at the call site.
			// This is a plain arrow with no `Effect.fn` of its own, so that was an
			// `AlertsService` span: a 30s query-engine ceiling tagged on an alerting span,
			// invisible to any dashboard scoped to query-engine spans. This ordering also
			// lets the span record the `QueryEngineTimeoutError` (504, so `Error` status)
			// instead of closing interrupt-only as `Ok`, which is the point of marking timeouts.
			const evaluateSeries = (tenant: TenantContext, request: AlertEvaluateRequest) =>
				withTimeout(evaluateSeriesImpl(tenant, request)).pipe(
					Effect.withSpan("QueryEngineService.evaluateSeries", {
						attributes: { orgId: tenant.orgId },
					}),
				)

			return {
				execute,
				evaluate,
				evaluateSeries,
				cachedDirect,
			} satisfies QueryEngineServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(WarehouseQueryService.layer, BucketCacheService.layer)),
	)
}
