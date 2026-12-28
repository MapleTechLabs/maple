import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import type { WarehouseQueryPathError } from "@maple/domain/http/warehouse-errors"
import { canonicalJSON } from "@maple/query-client"
import { Array as Arr, Effect } from "effect"
import { alertWindowBucketSeconds, BUCKET_POLICIES, computeBucketSeconds } from "../datetime"
import { computeAlertBuckets } from "./alert-buckets"
import { memoizeAlertBuckets } from "./alert-evaluation-scope"
import { reduceAlertBuckets } from "./alert-reducer"
import type { AlertEvaluateRequest, BucketGroupObs, QueryEngineWarehouse, QueryTenant } from "./ports"
import { computeRawSqlChecks } from "./raw-sql-alerts"
import { validateEvaluate } from "./validation"

/**
 * Annotate, validate and resolve the bucket size for one alert evaluation.
 * Shared by `evaluate` and `evaluateSeries` so the two can never drift on which
 * queries they accept or how they bucket them.
 */
const prepareAlertEvaluation = Effect.fnUntraced(function* (request: AlertEvaluateRequest) {
	yield* Effect.annotateCurrentSpan("query.sourceKind", request.source.kind)
	yield* Effect.annotateCurrentSpan("query.reducer", request.reducer)

	if (request.source.kind === "spec") {
		const query = request.source.query
		yield* Effect.annotateCurrentSpan("query.source", query.source)
		yield* Effect.annotateCurrentSpan("query.kind", query.kind)
		if ("metric" in query && query.metric) {
			yield* Effect.annotateCurrentSpan("query.metric", query.metric)
		}
		if ("groupBy" in query && query.groupBy !== undefined) {
			yield* Effect.annotateCurrentSpan(
				"query.groupBy",
				Arr.join(query.groupBy as ReadonlyArray<string>, ","),
			)
		}
	}

	const { startMs, endMs } = yield* validateEvaluate(request)

	if (request.source.kind === "raw_sql") {
		// One evaluation window is one bucket; a query using `$__timeGroup` lines
		// its rows up on exactly that grid. Shared with `compileRulePlan`, which
		// bakes the same width into a spec-backed rule's stored query — the two
		// disagreeing would evaluate a different window than the rule was saved
		// with.
		return alertWindowBucketSeconds(request.source.windowMinutes)
	}

	const query = request.source.query
	if (
		query.kind !== "timeseries" ||
		(query.source !== "traces" &&
			query.source !== "metrics" &&
			query.source !== "logs" &&
			query.source !== "product_events")
	) {
		return yield* new QueryEngineValidationError({
			message: "Unsupported alert evaluation query",
			details: [
				"Alert evaluation supports traces, logs, metrics, and product-event timeseries queries only",
			],
		})
	}

	// Use the spec's bucketSeconds when present, otherwise auto-compute from the
	// time range. `BUCKET_POLICIES.alert` pins the historical 30-point target: the
	// chart default is denser, but finer buckets would change per-bucket
	// observation values (and `minimumSampleCount` behavior) for every rule that
	// relies on auto sizing.
	return query.bucketSeconds ?? computeBucketSeconds(startMs, endMs, BUCKET_POLICIES.alert)
})

export const makeQueryEngineEvaluateWithCache = <T extends QueryTenant>(warehouse: QueryEngineWarehouse<T>) =>
	Effect.fn("QueryEngineService.evaluate")(function* (
		tenant: T,
		request: AlertEvaluateRequest,
		dataScopeKey?: string,
	) {
		yield* Effect.annotateCurrentSpan("orgId", tenant.orgId)
		const bucketSeconds = yield* prepareAlertEvaluation(request)

		// The scheduler's window slides by the minute, so it rarely starts on the
		// epoch grid; one bucket over exactly the range is the value it observes.
		const bucketRequest = {
			source: request.source,
			startTime: request.startTime,
			endTime: request.endTime,
			wholeRange: true,
		}
		const load = computeAlertBuckets(warehouse, tenant, bucketRequest, bucketSeconds)
		// Raw SQL may contain volatile functions, so it always runs; only
		// structured queries share buckets across reducers.
		const { buckets, outcome } = yield* request.source.kind === "spec"
			? memoizeAlertBuckets(
					warehouse,
					canonicalJSON({ tenant, dataScopeKey, request: bucketRequest, bucketSeconds }),
					load,
				)
			: load.pipe(Effect.map((buckets) => ({ buckets, outcome: "bypass" as const })))

		const observations = reduceAlertBuckets(buckets, request.reducer)
		yield* Effect.annotateCurrentSpan("result.groupCount", observations.length)
		return { observations, outcome }
	})

export const makeQueryEngineEvaluate = <T extends QueryTenant>(warehouse: QueryEngineWarehouse<T>) => {
	const evaluate = makeQueryEngineEvaluateWithCache(warehouse)
	return (tenant: T, request: AlertEvaluateRequest) =>
		Effect.map(evaluate(tenant, request), ({ observations }) => observations)
}

/**
 * Like `makeQueryEngineEvaluate`, but returns the per-(bucket, group)
 * observations instead of reducing each group to a scalar. Backs the alert
 * rule preview chart: each bucket is one evaluation window, so the series is
 * exactly the sequence of observations the scheduler would have produced.
 *
 * Preview requests are ad-hoc form states and execute directly.
 */
export const makeQueryEngineEvaluateSeries = <T extends QueryTenant>(warehouse: QueryEngineWarehouse<T>) =>
	Effect.fn("QueryEngineService.evaluateSeries")(function* (
		tenant: T,
		request: AlertEvaluateRequest,
	): Effect.fn.Return<ReadonlyArray<BucketGroupObs>, QueryEngineValidationError | WarehouseQueryPathError> {
		yield* Effect.annotateCurrentSpan("orgId", tenant.orgId)
		const bucketSeconds = yield* prepareAlertEvaluation(request)

		const { source, checksEveryMs } = request
		const series =
			source.kind === "raw_sql" && checksEveryMs !== undefined
				? yield* computeRawSqlChecks(warehouse, tenant, source, request, checksEveryMs)
				: yield* computeAlertBuckets(
						warehouse,
						tenant,
						{ source, startTime: request.startTime, endTime: request.endTime },
						bucketSeconds,
					)
		yield* Effect.annotateCurrentSpan("result.pointCount", series.length)
		return series
	})
