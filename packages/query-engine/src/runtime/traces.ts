import {
	QueryEngineExecuteResponse,
	type TracesBreakdownQuery,
	type TracesTimeseriesQuery,
} from "@maple/domain/query-engine"
import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { Array as Arr, Effect, Option } from "effect"
import { isMissingWarehouseTable, traceReadModes } from "../capabilities"
import * as CH from "../ch"
import { rawBreakdownSpanVerdict, spanBudgetApplies } from "./breakdown-span-budget"
import type { QueryContext, QueryEngineExecuteOptions, QueryTenant } from "./ports"
import { type BucketFillOptions, groupAllMetricsTimeSeriesRows, groupTimeSeriesRows } from "./timeseries"
import { extractTracesOpts, tracesChartField } from "./trace-options"
import { executeCHQuery } from "./warehouse"

/**
 * Run a traces timeseries, again without the minute tier when the cluster lacks that optional
 * rollup. The hourly tier rejects sub-hour buckets, which then read the spans at full resolution.
 */
export const withOverviewTierFallback = <A, E, R>(
	tenant: QueryTenant,
	run: (overviewTiers: QueryEngineExecuteOptions["overviewTiers"]) => Effect.Effect<A, E, R>,
	overviewTiers?: QueryEngineExecuteOptions["overviewTiers"],
): Effect.Effect<A, E, R> =>
	run(overviewTiers).pipe(
		Effect.catchIf(
			(error) =>
				overviewTiers !== "hour" &&
				isMissingWarehouseTable(Datasources.serviceOverviewMinutely)(error),
			() =>
				Effect.gen(function* () {
					yield* Effect.logWarning(
						"service_overview_minutely is absent on this cluster; restricting to the hourly tier. Apply ClickHouse schema to restore the fast path.",
					).pipe(Effect.annotateLogs({ orgId: tenant.orgId }))
					yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
					return yield* run("hour")
				}),
		),
	)

export const executeTracesTimeseries = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: TracesTimeseriesQuery,
	fillOptions: BucketFillOptions,
	options?: QueryEngineExecuteOptions,
) {
	const { bucketSeconds } = fillOptions
	const opts = {
		...extractTracesOpts(query.filters),
		metric: query.metric,
		groupBy: query.groupBy,
		apdexThresholdMs: query.metric === "apdex" ? query.apdexThresholdMs : undefined,
		bucketSeconds,
		seriesLimit: query.seriesLimit,
	}
	const params = {
		orgId: tenant.orgId,
		startTime: request.startTime,
		endTime: request.endTime,
		bucketSeconds,
	}

	// The all-metrics series carry no attribute value, so a numeric aggregation takes the single path.
	if (query.allMetrics && opts.numericAggregation === undefined) {
		const rows = yield* withOverviewTierFallback(
			tenant,
			(overviewTiers) =>
				executeCHQuery(
					warehouse,
					tenant,
					(capabilities) =>
						CH.tracesTimeseriesQuery({
							...opts,
							...traceReadModes(capabilities),
							allMetrics: true,
							needsSampling: true,
							overviewTiers,
						}),
					params,
					"tracesAllMetricsTimeseries",
				),
			options?.overviewTiers,
		)

		return new QueryEngineExecuteResponse({
			result: {
				kind: "timeseries",
				source: "traces",
				data: groupAllMetricsTimeSeriesRows(rows, fillOptions, query.groupBy),
			},
		})
	}

	const rows = yield* withOverviewTierFallback(
		tenant,
		(overviewTiers) =>
			executeCHQuery(
				warehouse,
				tenant,
				(capabilities) =>
					CH.tracesTimeseriesQuery({
						...opts,
						...traceReadModes(capabilities),
						needsSampling: false,
						overviewTiers,
					}),
				params,
				"tracesTimeseries",
			),
		options?.overviewTiers,
	)

	const field = tracesChartField(query.metric, opts.numericAggregation)
	// A bucket whose spans never carry the attribute has no average or percentile to draw.
	const numericFn = opts.numericAggregation?.fn
	const charted =
		numericFn === undefined || numericFn === "sum"
			? rows
			: Arr.filter(rows, (row) => Number(row.valueCount) > 0)
	return new QueryEngineExecuteResponse({
		result: {
			kind: "timeseries",
			source: "traces",
			data: groupTimeSeriesRows(charted, (row) => Number(row[field]), fillOptions),
		},
	})
})

/**
 * Refuse a raw-`traces` breakdown whose window holds more spans than one query can
 * aggregate in time: a 400 naming a window that fits, not a 30s timeout. Fails open.
 */
const enforceRawBreakdownSpanBudget = Effect.fn("QueryEngineService.enforceRawBreakdownSpanBudget")(
	function* <T extends QueryTenant>(
		{ warehouse, tenant, request, range }: QueryContext<T>,
		filter: Parameters<typeof rawBreakdownSpanVerdict>[1],
	) {
		const compiled = CH.compile(
			CH.traceSpanVolumeByServiceQuery(),
			{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
			{ rowSchema: CH.traceSpanVolumeRowSchema },
		)
		const rows = yield* warehouse
			.compiledQuery(tenant, compiled, { profile: "list", context: "breakdownSpanEstimate" })
			.pipe(
				Effect.catch((error) =>
					Effect.as(
						Effect.annotateCurrentSpan("maple.query_engine.span_estimate_error", error._tag),
						undefined,
					),
				),
			)
		if (rows === undefined) return

		const verdict = rawBreakdownSpanVerdict(rows, filter, range)
		yield* Effect.annotateCurrentSpan({
			"maple.query_engine.estimated_spans": verdict.estimatedSpans,
			"maple.query_engine.span_budget_exceeded": verdict.exceeded !== undefined,
		})
		if (verdict.exceeded) {
			return yield* new QueryEngineValidationError({
				message: verdict.exceeded.message,
				details: [...verdict.exceeded.details],
				...Option.match(Option.fromUndefinedOr(verdict.exceeded.fittingRangeSeconds), {
					onNone: () => undefined,
					onSome: (fittingRangeSeconds) => ({ fittingRangeSeconds }),
				}),
			})
		}
	},
)

export const executeTracesBreakdown = Effect.fnUntraced(function* <T extends QueryTenant>(
	context: QueryContext<T>,
	query: TracesBreakdownQuery,
) {
	const { warehouse, tenant, request, range } = context
	const opts = extractTracesOpts(query.filters)
	if (
		spanBudgetApplies(opts, range.rangeSeconds) &&
		CH.tracesBreakdownReadsRaw({
			...opts,
			metric: query.metric,
			groupBy: query.groupBy,
		})
	) {
		yield* enforceRawBreakdownSpanBudget(context, opts)
	}
	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		(capabilities) =>
			CH.tracesBreakdownQuery({
				...opts,
				...traceReadModes(capabilities),
				metric: query.metric,
				groupBy: query.groupBy,
				groupByAttributeKey:
					query.groupBy === "attribute" ? opts.groupByAttributeKeys?.[0] : undefined,
				groupByResourceAttributeKey:
					query.groupBy === "attribute" ? opts.groupByResourceAttributeKey : undefined,
				limit: query.limit,
				apdexThresholdMs: query.metric === "apdex" ? query.apdexThresholdMs : undefined,
			}),
		{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
		"tracesBreakdown",
	)

	const field = tracesChartField(query.metric, opts.numericAggregation)
	return new QueryEngineExecuteResponse({
		result: {
			kind: "breakdown",
			source: "traces",
			data: Arr.map(rows, (row) => ({
				name: row.name,
				value: Number(row[field]),
			})),
		},
	})
})
