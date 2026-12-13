import type { QueryEngineExecuteRequest, QueryEngineExecuteResponse } from "@maple/domain/query-engine"
import { QueryEngineTimeoutError, QueryEngineValidationError } from "@maple/domain/http/query-engine"
import type { WarehouseReadError } from "@maple/domain/http/warehouse-errors"
import { Duration, Effect } from "effect"
import { computeBucketSeconds } from "../datetime"
import { executeAttributeKeys, executeAttributeValues } from "./attributes"
import { executeFacets, executeTracesStats } from "./facets"
import { executeLogsBreakdown, executeLogsCount, executeLogsTimeseries } from "./logs"
import {
	executeMetricsBreakdown,
	executeMetricsTimeseries,
	executeSparklines,
	executeMetricScopes,
} from "./metrics"
import type { QueryEngineExecuteOptions, QueryEngineWarehouse, QueryTenant } from "./ports"
import {
	executeProductEventsBreakdown,
	executeProductEventsList,
	executeProductEventsTimeseries,
} from "./product-events"
import { executeTraceList } from "./trace-list"
import { executeTracesBreakdown, executeTracesTimeseries } from "./traces"
import { validateExecute } from "./validation"

export { computeAlertBuckets } from "./alert-buckets"
export { makeQueryEngineEvaluate, makeQueryEngineEvaluateSeries } from "./alert-evaluation"
export { reduceAlertBuckets, reducePerGroupObservations } from "./alert-reducer"
export {
	buildCacheKey,
	buildDirectRouteCacheKey,
	cacheTtlForQueryKind,
	snapToWindow,
	snapWindowForQueryKind,
} from "./cache-keys"
export type {
	AlertBucketRequest,
	AlertBucketSource,
	AlertEvaluateRequest,
	BucketGroupObs,
	GroupedAlertObservation,
	QueryEngineDirectError,
	QueryEngineEvaluationError,
	QueryEngineExecuteOptions,
	QueryEngineRouteError,
	QueryEngineWarehouse,
	QueryTenant,
	TimeRangeBounds,
} from "./ports"
export { rawAlertRowCapDetail } from "./raw-sql-alerts"
export { validateEvaluate, validateExecute, validateTimeRange } from "./validation"

const QUERY_ENGINE_TIMEOUT = Duration.seconds(30)

export const withTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.timeoutOrElse({
			duration: QUERY_ENGINE_TIMEOUT,
			orElse: () =>
				// Mark the span before failing. Hitting this ceiling interrupts every
				// descendant, and the tracer records interrupt-only spans as `Ok`
				// (deliberately — a client disconnect or a cron teardown is normal
				// lifecycle, see flushable-tracer). That left a whole 30s timeout
				// looking healthy in any dashboard keyed on `StatusCode`. This
				// attribute makes the ceiling itself queryable without reclassifying
				// every ordinary interrupt as an error.
				Effect.annotateCurrentSpan({
					"query.timeout": true,
					"query.timeout_ms": Duration.toMillis(QUERY_ENGINE_TIMEOUT),
				}).pipe(
					Effect.flatMap(() =>
						Effect.logError("Query engine timeout").pipe(
							Effect.annotateLogs({
								timeoutMs: Duration.toMillis(QUERY_ENGINE_TIMEOUT),
							}),
						),
					),
					Effect.flatMap(() =>
						Effect.fail(
							new QueryEngineTimeoutError({
								message: "Query execution timed out after 30 seconds",
							}),
						),
					),
				),
		}),
	)

export const makeQueryEngineExecute = <T extends QueryTenant>(warehouse: QueryEngineWarehouse<T>) =>
	Effect.fn("QueryEngineService.execute")(function* (
		tenant: T,
		request: QueryEngineExecuteRequest,
		options?: QueryEngineExecuteOptions,
	): Effect.fn.Return<QueryEngineExecuteResponse, QueryEngineValidationError | WarehouseReadError> {
		const { query } = request
		yield* Effect.annotateCurrentSpan("orgId", tenant.orgId)
		yield* Effect.annotateCurrentSpan("query.source", query.source)
		yield* Effect.annotateCurrentSpan("query.kind", query.kind)
		if ("metric" in query && query.metric) {
			yield* Effect.annotateCurrentSpan("query.metric", query.metric)
		}
		if ("filters" in query && query.filters) {
			const filters = query.filters
			if (
				"serviceName" in filters &&
				typeof filters.serviceName === "string" &&
				filters.serviceName !== ""
			)
				yield* Effect.annotateCurrentSpan("query.filter.serviceName", filters.serviceName)
			if ("spanName" in filters && typeof filters.spanName === "string" && filters.spanName !== "")
				yield* Effect.annotateCurrentSpan("query.filter.spanName", filters.spanName)
			if (
				"metricName" in filters &&
				typeof filters.metricName === "string" &&
				filters.metricName !== ""
			)
				yield* Effect.annotateCurrentSpan("query.filter.metricName", filters.metricName)
		}

		const range = yield* validateExecute(request)
		const context = { warehouse, tenant, request, range }
		switch (query.kind) {
			case "timeseries": {
				const { startMs, endMs } = range
				const bucketSeconds = query.bucketSeconds ?? computeBucketSeconds(startMs, endMs)
				yield* Effect.annotateCurrentSpan("query.bucketSeconds", bucketSeconds)
				const fill = { startMs, endMs, bucketSeconds }
				switch (query.source) {
					case "traces":
						return yield* executeTracesTimeseries(context, query, fill, options)
					case "metrics":
						return yield* executeMetricsTimeseries(context, query, fill)
					case "logs":
						return yield* executeLogsTimeseries(context, query, fill)
					case "product_events":
						return yield* executeProductEventsTimeseries(context, query, fill)
				}
				break
			}
			case "breakdown":
				switch (query.source) {
					case "traces":
						return yield* executeTracesBreakdown(context, query)
					case "metrics":
						return yield* executeMetricsBreakdown(context, query)
					case "logs":
						return yield* executeLogsBreakdown(context, query)
					case "product_events":
						return yield* executeProductEventsBreakdown(context, query)
				}
				break
			case "list":
				if (query.source === "traces") return yield* executeTraceList(context, query)
				if (query.source === "product_events") return yield* executeProductEventsList(context, query)
				break
			case "sparklines":
				return yield* executeSparklines(context, query)
			case "attributeKeys":
				return yield* executeAttributeKeys(context, query)
			case "attributeValues":
				return yield* executeAttributeValues(context, query)
			case "facets":
				return yield* executeFacets(context, query)
			case "stats":
				return yield* executeTracesStats(context, query)
			case "metricScopes":
				return yield* executeMetricScopes(context, query)
			case "count":
				return yield* executeLogsCount(context, query)
			case "promqlLabelValues":
				// QueryEngineService handles label discovery through its PromQL adapter.
				break
		}

		return yield* new QueryEngineValidationError({
			message: "Unsupported query",
			details: ["This source/kind combination is not supported"],
		})
	})
