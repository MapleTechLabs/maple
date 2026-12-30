import {
	QueryEngineExecuteResponse,
	type MetricScopesQuery,
	type MetricsTimeseriesQuery,
	type MetricsBreakdownQuery,
	type MetricsSparklinesQuery,
} from "@maple/domain/query-engine"
import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import { ENGINE_UNGROUPED_GROUP_KEY } from "@maple/query-client"
import { Number as Num, Array as Arr, DateTime, Effect } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"
import * as CH from "../ch"
import { isMissingWarehouseTable } from "../capabilities"
import { computeBucketSeconds, parseWarehouseDateTime } from "../datetime"
import type { QueryContext, QueryEngineWarehouse, QueryTenant } from "./ports"
import { type BucketFillOptions, groupTimeSeriesRows } from "./timeseries"
import { executeCHQuery } from "./warehouse"

// A whole-range counter needs each series' last sample before the window. Two
// widths reach at least as far back as the epoch-aligned grid (and its hourly rollup) did.
const wholeRangeCounterLookbackSeconds = (range: {
	readonly startTime: string
	readonly endTime: string
	readonly bucketSeconds: number
}): number =>
	Num.multiply(
		2,
		Num.ReducerMax.combine(
			range.bucketSeconds,
			Math.ceil(
				Num.divideUnsafe(
					Num.subtract(
						parseWarehouseDateTime(range.endTime),
						parseWarehouseDateTime(range.startTime),
					),
					1000,
				),
			),
		),
	)

export const executeMetricsTimeseriesRows = Effect.fnUntraced(function* <T extends QueryTenant>(
	warehouse: QueryEngineWarehouse<T>,
	tenant: T,
	query: Pick<
		MetricsTimeseriesQuery,
		"metric" | "spaceAggregation" | "groupBy" | "filters" | "seriesLimit"
	>,
	range: {
		readonly startTime: string
		readonly endTime: string
		readonly bucketSeconds: number
		readonly wholeRange?: boolean | undefined
		readonly lookbackSeconds?: number
	},
	contexts: { readonly value: string; readonly rate: string },
) {
	const filters = query.filters
	const groupBy = query.groupBy ?? []
	const options = {
		serviceName: filters.serviceName,
		environments: filters.environments,
		groupBy,
		...(groupBy.includes("attribute")
			? {
					groupByAttributeKey: filters.groupByAttributeKey,
					groupByAttributeKeys: filters.groupByAttributeKeys,
				}
			: undefined),
		...(groupBy.includes("resource_attribute")
			? {
					groupByResourceAttributeKey: filters.groupByResourceAttributeKey,
					groupByResourceAttributeKeys: filters.groupByResourceAttributeKeys,
				}
			: undefined),
		attributeFilters: filters.attributeFilters,
		resourceAttributeFilters: filters.resourceAttributeFilters,
		seriesLimit: query.seriesLimit,
		spaceAggregation: query.spaceAggregation,
		wholeRange: range.wholeRange,
		// Histograms and counters both need the sample before the first window.
		lookbackSeconds:
			range.lookbackSeconds ?? (range.wholeRange ? wholeRangeCounterLookbackSeconds(range) : undefined),
		metricType: filters.metricType,
	}
	const params = {
		orgId: tenant.orgId,
		metricName: filters.metricName,
		startTime: range.startTime,
		endTime: range.endTime,
		bucketSeconds: range.bucketSeconds,
	}

	if (query.metric === "rate" || query.metric === "increase") {
		const { metric } = query
		const run = (rawOnly: boolean) =>
			executeCHQuery(
				warehouse,
				tenant,
				CH.metricsTimeseriesRateQuery({
					...options,
					metric,
					metricName: filters.metricName,
					metricNames: filters.metricNames,
					bucketSeconds: range.bucketSeconds,
					rawOnly,
				}),
				params,
				contexts.rate,
			)
		return yield* run(false).pipe(
			Effect.catchIf(isMissingWarehouseTable(Datasources.spanCallsHourly), () =>
				Effect.gen(function* () {
					yield* Effect.logWarning(
						"span_calls_hourly is absent on this cluster; reading raw metric points. Apply ClickHouse schema to restore the fast path.",
					).pipe(Effect.annotateLogs({ orgId: tenant.orgId }))
					yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
					return yield* run(true)
				}),
			),
		)
	}

	return yield* executeCHQuery(
		warehouse,
		tenant,
		CH.metricsTimeseriesQuery({
			...options,
			metric: query.metric,
		}),
		params,
		contexts.value,
	)
})

/** The series a metrics row draws as: one series when ungrouped, else its group. */
const metricsSeriesName = (groupBy: ReadonlyArray<string> | undefined, groupName: string): string =>
	groupBy === undefined || !Arr.some(groupBy, (dim) => dim !== "none")
		? ENGINE_UNGROUPED_GROUP_KEY
		: groupName || "(empty)"

export const executeMetricsTimeseries = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: MetricsTimeseriesQuery,
	fillOptions: BucketFillOptions,
) {
	const { bucketSeconds } = fillOptions
	const groupBy = query.groupBy
	const rows = yield* executeMetricsTimeseriesRows(
		warehouse,
		tenant,
		query,
		{
			startTime: request.startTime,
			endTime: request.endTime,
			bucketSeconds,
		},
		{ value: "metricsTimeseries", rate: "metricsRateIncrease" },
	)

	return new QueryEngineExecuteResponse({
		result: {
			kind: "timeseries",
			source: "metrics",
			data: groupTimeSeriesRows(
				Arr.map(rows, (row) => ({
					bucket: row.bucket,
					groupName: metricsSeriesName(groupBy, row.groupName),
					value: Number(row.value),
				})),
				(row) => row.value,
				fillOptions,
			),
		},
	})
})

// Previous-sample lookback for a whole-window counter breakdown. A full-window
// lookback would double the scan; 10 minutes covers common scrape intervals.
const METRICS_BREAKDOWN_LOOKBACK_SECONDS = 600

/**
 * A breakdown is the timeseries with one bucket spanning the window, so its two
 * aggregation stages are the ones the chart uses. Series missing the label are
 * left out (the chart draws them as "(empty)"), as breakdowns always did, so an
 * unlabelled bucket never dominates the pie.
 */
export const executeMetricsBreakdown = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request, range }: QueryContext<T>,
	query: MetricsBreakdownQuery,
) {
	const windowSeconds = Num.ReducerMax.combine(1, Math.ceil(range.rangeSeconds))
	const rows = yield* executeMetricsTimeseriesRows(
		warehouse,
		tenant,
		{
			...query,
			// The one dimension the spec names (with all of its keys), capped in SQL
			// so a high-cardinality label never ships every group to the worker. One
			// spare row covers an empty group the ranking drops below.
			groupBy: [query.groupBy],
			seriesLimit: Num.increment(query.limit ?? 10),
		},
		{
			startTime: request.startTime,
			endTime: request.endTime,
			bucketSeconds: windowSeconds,
			wholeRange: true,
			lookbackSeconds: METRICS_BREAKDOWN_LOOKBACK_SECONDS,
		},
		{ value: "metricsBreakdown", rate: "metricsBreakdownRateIncrease" },
	)
	const data = Arr.map(
		Arr.filter(rows, (row) => row.groupName !== ""),
		(row) => ({ name: row.groupName, value: Number(row.value) }),
	)
		.sort((a, b) => Num.subtract(b.value, a.value))
		.slice(0, query.limit ?? 10)

	return new QueryEngineExecuteResponse({
		result: { kind: "breakdown", source: "metrics", data },
	})
})

export const executeSparklines = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request, range }: QueryContext<T>,
	query: MetricsSparklinesQuery,
) {
	const metricNames = [...new Set(query.metricNames)]
	if (metricNames.length > 50) {
		return yield* new QueryEngineValidationError({
			message: "Too many metrics in one sparklines request",
			details: ["metricNames must contain at most 50 names per request"],
		})
	}
	if (metricNames.length === 0) {
		return new QueryEngineExecuteResponse({
			result: { kind: "sparklines", source: "metrics", data: [] },
		})
	}

	const sparklineBucketSeconds = query.bucketSeconds ?? computeBucketSeconds(range.startMs, range.endMs)
	yield* Effect.annotateCurrentSpan("query.bucketSeconds", sparklineBucketSeconds)
	yield* Effect.annotateCurrentSpan("query.metricCount", metricNames.length)

	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		CH.metricsSparklinesQuery({
			metricType: query.metricType,
			metricNames,
		}),
		{
			orgId: tenant.orgId,
			startTime: request.startTime,
			endTime: request.endTime,
			bucketSeconds: sparklineBucketSeconds,
		},
		"metricsSparklines",
	)

	// Numbers are coerced here (not via a rowSchema) because BYO-ClickHouse
	// serializes 64-bit aggregates as JSON strings.
	const pointsByMetric = new Map<
		string,
		Array<{ bucket: string; avgValue: number; sumValue: number; dataPointCount: number }>
	>()
	for (const row of rows) {
		const points = pointsByMetric.get(row.metricName) ?? []
		if (points.length === 0) pointsByMetric.set(row.metricName, points)
		points.push({
			bucket: DateTime.formatIso(row.bucket),
			avgValue: row.avgValue,
			sumValue: row.sumValue,
			dataPointCount: row.dataPointCount,
		})
	}

	return new QueryEngineExecuteResponse({
		result: {
			kind: "sparklines",
			source: "metrics",
			data: Arr.map(metricNames, (metricName) => ({
				metricName,
				points: pointsByMetric.get(metricName) ?? [],
			})),
		},
	})
})

export const executeMetricScopes = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: MetricScopesQuery,
) {
	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		CH.metricInstrumentationScopesQuery({
			metricType: query.metricType,
			limit: query.limit,
		}),
		{
			orgId: tenant.orgId,
			startTime: request.startTime,
			endTime: request.endTime,
			metricName: query.metricName,
		},
		"metricScopes",
		"discovery",
	)
	return new QueryEngineExecuteResponse({
		result: {
			kind: "metricScopes",
			source: "metrics",
			data: Arr.map(rows, (row) => ({
				name: row.scopeName,
				version: row.scopeVersion,
				count: Number(row.usageCount),
			})),
		},
	})
})
