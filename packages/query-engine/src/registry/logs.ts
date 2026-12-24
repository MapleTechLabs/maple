import type { LogsCountQuery, LogsFilters, LogsTimeseriesQuery } from "@maple/domain/query-engine"
import { Number as Num, String as Str } from "effect"
import { parseWarehouseDateTime } from "../datetime"
import { logsQueryOptions } from "../logs-filters"
import {
	attributeIndexMode,
	logBodySearchMode,
	logEnvironmentSource,
	logEventNameSource,
} from "../capabilities"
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
	readonly hourlyInterior?: boolean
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
				environmentSource: logEnvironmentSource(capabilities),
				bodySearchMode: logBodySearchMode(capabilities),
				eventNameSource: logEventNameSource(capabilities),
			}),
			{ orgId, startTime: input.startTime, endTime: input.endTime },
		),
})

// Scheduler bounds have whole seconds. A fractional first second must not
// be rounded down onto an hour boundary by the SQL splice expressions.
export const canUseLogsAlertRollup = ({
	startTime,
	endTime,
	wholeRange,
	filters,
	groupBy,
}: LogsTimeseriesInput) => {
	const hour = 3_600_000
	return (
		wholeRange === true &&
		// Before migration 0020, hourly rows omitted deployment.environment.name.
		// Existing data was never backfilled, even on upgraded clusters.
		(filters?.environments?.length ?? 0) === 0 &&
		(filters?.excludedEnvironments?.length ?? 0) === 0 &&
		!Str.includes(startTime, ".") &&
		!Str.includes(endTime, ".") &&
		Math.ceil(Num.divideUnsafe(parseWarehouseDateTime(startTime), hour)) <
			Math.floor(Num.divideUnsafe(parseWarehouseDateTime(endTime), hour)) &&
		CH.canRollUpLogsSeries({ ...logsQueryOptions(filters), groupBy })
	)
}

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
				environmentSource: logEnvironmentSource(capabilities),
				bodySearchMode: logBodySearchMode(capabilities),
				eventNameSource: logEventNameSource(capabilities),
				groupBy: input.groupBy,
				groupByAttributeKey: input.filters?.groupByAttributeKey,
				groupByResourceAttributeKey: input.filters?.groupByResourceAttributeKey,
				bucketSeconds: input.bucketSeconds,
				seriesLimit: input.seriesLimit,
				wholeRange: input.wholeRange,
				hourlyInterior: input.hourlyInterior,
			}),
			{
				orgId,
				startTime: input.startTime,
				endTime: input.endTime,
				bucketSeconds: input.bucketSeconds,
			},
		),
})
