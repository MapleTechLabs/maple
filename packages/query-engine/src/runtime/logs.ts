import {
	QueryEngineExecuteResponse,
	type LogsTimeseriesQuery,
	type LogsBreakdownQuery,
	type LogsCountQuery,
} from "@maple/domain/query-engine"
import { Array as Arr, Effect } from "effect"
import {
	attributeIndexMode,
	logBodySearchMode,
	logEnvironmentSource,
	logEventNameSource,
} from "../capabilities"
import * as CH from "../ch"
import { logsQueryOptions } from "../logs-filters"
import { LOGS_BODY_SEARCH_SETTINGS } from "../profiles"
import { logsCount, logsTimeseries, toLogsCountInput, toLogsTimeseriesInput } from "../registry/logs"
import type { QueryContext, QueryTenant } from "./ports"
import { runQueryDefinition } from "./query-definition-runner"
import { type BucketFillOptions, groupTimeSeriesRows } from "./timeseries"
import { annotateWarehouseError, executeCHQuery } from "./warehouse"

export const executeLogsTimeseries = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: LogsTimeseriesQuery,
	fillOptions: BucketFillOptions,
) {
	const { bucketSeconds } = fillOptions
	const rows = yield* annotateWarehouseError(
		runQueryDefinition(
			warehouse,
			logsTimeseries,
			tenant,
			toLogsTimeseriesInput(request.startTime, request.endTime, query, bucketSeconds),
		),
		logsTimeseries.id,
	)

	return new QueryEngineExecuteResponse({
		result: {
			kind: "timeseries",
			source: "logs",
			data: groupTimeSeriesRows(rows, (row) => row.count, fillOptions),
		},
	})
})

export const executeLogsBreakdown = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: LogsBreakdownQuery,
) {
	const opts = logsQueryOptions(query.filters)
	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		(capabilities) =>
			CH.logsBreakdownQuery({
				groupBy: query.groupBy,
				groupByAttributeKey: query.filters?.groupByAttributeKey,
				groupByResourceAttributeKey: query.filters?.groupByResourceAttributeKey,
				...opts,
				attributeIndexMode: attributeIndexMode(capabilities, "logs"),
				environmentSource: logEnvironmentSource(capabilities),
				bodySearchMode: logBodySearchMode(capabilities),
				eventNameSource: logEventNameSource(capabilities),
				limit: query.limit,
			}),
		{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
		"logsBreakdown",
		"aggregation",
		opts.search ? LOGS_BODY_SEARCH_SETTINGS : undefined,
	)

	return new QueryEngineExecuteResponse({
		result: {
			kind: "breakdown",
			source: "logs",
			data: Arr.map(rows, (row) => ({
				name: row.name,
				value: row.count,
			})),
		},
	})
})

export const executeLogsCount = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: LogsCountQuery,
) {
	const rows = yield* annotateWarehouseError(
		runQueryDefinition(
			warehouse,
			logsCount,
			tenant,
			toLogsCountInput(request.startTime, request.endTime, query),
		),
		logsCount.id,
	)
	return new QueryEngineExecuteResponse({
		result: {
			kind: "count",
			source: "logs",
			data: { total: rows[0] !== undefined ? Number(rows[0].total) : 0 },
		},
	})
})
