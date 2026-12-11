import type { LogsCountQuery, LogsFilters, LogsTimeseriesQuery } from "@maple/domain/query-engine"
import { logsQueryOptions } from "../logs-filters"
import { attributeIndexMode, logBodySearchMode } from "../capabilities"
import * as CH from "../ch"
import { LOGS_BODY_SEARCH_SETTINGS } from "../profiles"
import { timeRangeCache } from "../runtime/cache-policy"
import { defineQuery, makeTimeBucketQueryCachePolicy } from "./query-definition"
import type { OrgId } from "@maple/domain"

export interface LogsCountInput {
	readonly startTime: string
	readonly endTime: string
	readonly filters?: LogsFilters | undefined
}

export interface LogsTimeseriesInput extends LogsCountInput {
	readonly bucketSeconds: number
	readonly groupBy?: LogsTimeseriesQuery["groupBy"]
	readonly seriesLimit?: number | undefined
	readonly wholeRange?: boolean
}

export const toLogsCountInput = (
	startTime: string,
	endTime: string,
	query: LogsCountQuery,
): LogsCountInput => ({
	startTime,
	endTime,
	filters: query.filters,
})

export const toLogsTimeseriesInput = (
	startTime: string,
	endTime: string,
	query: LogsTimeseriesQuery,
	bucketSeconds: number,
	wholeRange?: boolean,
): LogsTimeseriesInput => ({
	startTime,
	endTime,
	bucketSeconds,
	filters: query.filters,
	groupBy: query.groupBy,
	seriesLimit: query.seriesLimit,
	...(wholeRange ? { wholeRange } : undefined),
})

export const logsCount = defineQuery({
	id: "logsCount",
	revision: 1,
	profile: "discovery",
	cache: timeRangeCache,
	capabilityAware: true,
	settings: (input: LogsCountInput) => (input.filters?.search ? LOGS_BODY_SEARCH_SETTINGS : undefined),
	compile: (input: LogsCountInput, orgId: OrgId, capabilities) =>
		CH.compile(
			CH.logsCountQuery({
				...logsQueryOptions(input.filters),
				attributeIndexMode: attributeIndexMode(capabilities, "logs"),
				bodySearchMode: logBodySearchMode(capabilities),
			}),
			{ orgId, startTime: input.startTime, endTime: input.endTime },
		),
})

export const logsTimeseries = defineQuery({
	id: "logsTimeseries",
	revision: 1,
	profile: "aggregation",
	cache: makeTimeBucketQueryCachePolicy<LogsTimeseriesInput>({
		identity: ({ filters, groupBy, seriesLimit, wholeRange }) => ({
			filters,
			groupBy,
			seriesLimit,
			...(wholeRange ? { wholeRange } : undefined),
		}),
		fallback: 15,
	}),
	capabilityAware: true,
	settings: (input: LogsTimeseriesInput) => (input.filters?.search ? LOGS_BODY_SEARCH_SETTINGS : undefined),
	compile: (input: LogsTimeseriesInput, orgId: OrgId, capabilities) =>
		CH.compile(
			CH.logsTimeseriesQuery({
				...logsQueryOptions(input.filters),
				attributeIndexMode: attributeIndexMode(capabilities, "logs"),
				bodySearchMode: logBodySearchMode(capabilities),
				groupBy: input.groupBy,
				groupByAttributeKey: input.filters?.groupByAttributeKey,
				groupByResourceAttributeKey: input.filters?.groupByResourceAttributeKey,
				bucketSeconds: input.bucketSeconds,
				seriesLimit: input.seriesLimit,
				wholeRange: input.wholeRange,
			}),
			{
				orgId,
				startTime: input.startTime,
				endTime: input.endTime,
				bucketSeconds: input.bucketSeconds,
			},
		),
})
