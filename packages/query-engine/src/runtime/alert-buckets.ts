import { ENGINE_UNGROUPED_GROUP_KEY } from "@maple/query-client"
import { Effect } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { isMissingWarehouseTable, traceReadModes } from "../capabilities"
import * as CH from "../ch"
import { canUseLogsAlertRollup, logsTimeseries, toLogsTimeseriesInput } from "../registry/logs"
import { productEventsTimeseries, toProductEventsTimeseriesInput } from "../registry/product-events"
import { executeMetricsTimeseriesRows } from "./metrics"
import type { AlertBucketRequest, BucketGroupObs, QueryEngineWarehouse, QueryTenant } from "./ports"
import { runQueryDefinition } from "./query-definition-runner"
import { computeRawSqlBuckets } from "./raw-sql-alerts"
import { normalizeBucket } from "./timeseries"
import { extractTracesOpts, tracesAggregateValueForMetric } from "./trace-options"
import { withOverviewTierFallback } from "./traces"
import { annotateWarehouseError, executeCHQuery } from "./warehouse"

/**
 * THE single alert lowering: run one alert source over one time range and emit
 * per-(bucket, group) observations.
 *
 * Everything downstream is a thin derivation of this: `evaluate` reduces the
 * buckets to a scalar per group and `evaluateSeries` returns them as-is for the
 * preview chart.
 *
 * Assumes a spec source is already validated as a supported timeseries query.
 */
export const computeAlertBuckets = Effect.fnUntraced(function* <T extends QueryTenant>(
	warehouse: QueryEngineWarehouse<T>,
	tenant: T,
	request: AlertBucketRequest,
	bucketSeconds: number,
) {
	if (request.source.kind === "raw_sql") {
		return yield* computeRawSqlBuckets(warehouse, tenant, request.source, request)
	}

	const obs: BucketGroupObs[] = []
	const query = request.source.query

	// Caller guarantees a supported timeseries query; this guard also narrows the
	// QuerySpec union (discriminated on both `kind` and `source`) so the per-source
	// branches can read `filters`/`metric`/`groupBy`.
	if (query.kind !== "timeseries") {
		return obs
	}

	if (query.source === "traces") {
		const opts = extractTracesOpts(query.filters)
		const rows = yield* withOverviewTierFallback(tenant, (overviewTiers) =>
			executeCHQuery(
				warehouse,
				tenant,
				(capabilities) =>
					CH.tracesTimeseriesQuery({
						...opts,
						...traceReadModes(capabilities),
						metric: query.metric,
						needsSampling: false,
						groupBy: query.groupBy,
						apdexThresholdMs: query.metric === "apdex" ? query.apdexThresholdMs : undefined,
						bucketSeconds,
						wholeRange: request.wholeRange,
						overviewTiers,
					}),
				{
					orgId: tenant.orgId,
					startTime: request.startTime,
					endTime: request.endTime,
					bucketSeconds,
				},
				"tracesAlertEval",
			),
		)
		for (const row of rows) {
			// `count` is a sample-weighted estimate; `minimumSampleCount` is a
			// confidence guard and must see rows actually observed. They differ only
			// under sampling, and only the hourly rollup (which stores no raw count)
			// falls back to the estimate.
			// A numeric-attribute rule's samples are the spans that carried a value; none is no data.
			const sampleCount =
				opts.numericAggregation === undefined ? row.spanCount : Number(row.valueCount ?? 0)
			const value =
				sampleCount === 0
					? null
					: opts.numericAggregation === undefined
						? tracesAggregateValueForMetric(query.metric, row)
						: (row.value ?? null)
			obs.push({
				bucket: normalizeBucket(row.bucket),
				groupKey: row.groupName || ENGINE_UNGROUPED_GROUP_KEY,
				value,
				sampleCount,
			})
		}
	} else if (query.source === "logs") {
		const input = toLogsTimeseriesInput(
			request.startTime,
			request.endTime,
			query,
			bucketSeconds,
			request.wholeRange,
		)
		const run = (hourlyInterior: boolean) =>
			runQueryDefinition(warehouse, logsTimeseries, tenant, { ...input, hourlyInterior })
		const rollup = canUseLogsAlertRollup(input)
		yield* Effect.annotateCurrentSpan("query.logs_hourly_interior", rollup)
		const rows = yield* annotateWarehouseError(
			rollup
				? run(true).pipe(
						Effect.catchIf(isMissingWarehouseTable(Datasources.logsAggregatesHourly), () =>
							Effect.annotateCurrentSpan("query.rollup.fallback", true).pipe(
								Effect.andThen(run(false)),
							),
						),
					)
				: run(false),
			logsTimeseries.id,
		)
		for (const row of rows) {
			const sampleCount = row.count
			obs.push({
				bucket: normalizeBucket(row.bucket),
				groupKey: row.groupName || ENGINE_UNGROUPED_GROUP_KEY,
				value: sampleCount > 0 ? sampleCount : null,
				sampleCount,
			})
		}
	} else if (query.source === "product_events") {
		const rows = yield* annotateWarehouseError(
			runQueryDefinition(
				warehouse,
				productEventsTimeseries,
				tenant,
				toProductEventsTimeseriesInput(
					request.startTime,
					request.endTime,
					query,
					bucketSeconds,
					request.wholeRange,
				),
			),
			productEventsTimeseries.id,
		)
		for (const row of rows) {
			// `value` may be a uniq; the sample count is the rows behind it.
			const sampleCount = row.eventCount
			obs.push({
				bucket: normalizeBucket(row.bucket),
				groupKey: row.groupName || ENGINE_UNGROUPED_GROUP_KEY,
				value: sampleCount > 0 ? row.value : null,
				sampleCount,
			})
		}
	} else {
		const rows = yield* executeMetricsTimeseriesRows(
			warehouse,
			tenant,
			query,
			{
				startTime: request.startTime,
				endTime: request.endTime,
				bucketSeconds,
				wholeRange: request.wholeRange,
			},
			{ value: "metricsAlertEval", rate: "metricsRateIncreaseAlertEval" },
		)
		for (const row of rows) {
			const sampleCount = Number(row.dataPointCount)
			obs.push({
				bucket: normalizeBucket(row.bucket),
				groupKey: row.groupName || ENGINE_UNGROUPED_GROUP_KEY,
				value: sampleCount > 0 ? Number(row.value) : null,
				sampleCount,
			})
		}
	}

	return obs
})
