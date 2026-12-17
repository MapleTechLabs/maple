import { decodeLogsCursor, decodeLogsQueryOptions, logFacetsOf, nextLogsCursor } from "@maple/query-engine"
import * as CH from "@maple/query-engine/ch"
import { parseWarehouseDateTime } from "@maple/query-client"
import { clusterLogPatterns } from "@maple/query-client/log-patterns"
import type {
	LogAttributeKey,
	LogFacets,
	LogFiltersRequest,
	LogPatterns,
	LogsFilterInput,
	LogsSearchPage,
	LogsSearchRequest,
	LogVolumeBucket,
	LogVolumeRequest,
	LogWindowRequest,
} from "@maple/views/logs/log-source"
import { EVENT_NAME_ATTRIBUTE } from "@maple/views/logs/log-fidelity"
import { toVolumeBuckets, volumePointsOf } from "@maple/views/logs/log-volume"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { DateTime, Effect, Array as Arr } from "effect"
import type { HttpClient } from "effect/http"
import { normalizeLog, toLogRecord } from "../lib/log-shape"
import { localFailure, localParams, queryRows, queryRowsIfTableExists } from "./local-query"

// The logs explorer's reads over `/local/query`: the same `CH.logs*Query` builders the API runs,
// fed by the same `logsQueryOptions`.

type Read<A> = Effect.Effect<A, LoadFailure, HttpClient.HttpClient>

/** Newest logs clustered per refresh. Smaller than the CLI's 10k: chDB serves one query at a time. */
export const PATTERN_SAMPLE_SIZE = 5_000
const PATTERN_LIMIT = 100

/** The request's filters as `CH.logs*Query` options; an undecodable one fails the read. */
const optionsOf = (filters: LogsFilterInput) =>
	decodeLogsQueryOptions(filters).pipe(Effect.mapError((error) => localFailure({ message: error.message })))

export const searchLogs = (request: LogsSearchRequest, apiBase: string): Read<LogsSearchPage> =>
	Effect.gen(function* () {
		const options = yield* optionsOf(request.filters)
		const cursorIdentity =
			request.cursor === null
				? undefined
				: yield* decodeLogsCursor(request.cursor).pipe(
						Effect.mapError((error) => localFailure({ message: error.message })),
					)
		const rows = yield* queryRows(
			CH.compile(
				CH.logsListQuery({ ...options, limit: request.limit, cursorIdentity }),
				localParams(request),
			),
			apiBase,
		)
		return {
			logs: Arr.map(rows, (row) => toLogRecord(normalizeLog(row))),
			cursor: nextLogsCursor(rows, request.limit),
		}
	})

export const logFacets = (request: LogFiltersRequest, apiBase: string): Read<LogFacets> =>
	Effect.gen(function* () {
		const options = yield* optionsOf(request.filters)
		const rows = yield* queryRows(
			CH.compileUnion(CH.logsFacetsQuery(options), localParams(request)),
			apiBase,
		)
		// The names the hourly attribute rollup holds; a store from before it offers none.
		// A failed lookup costs the Event section only, never the facets that did load.
		const eventNames = yield* queryRowsIfTableExists(
			CH.compile(
				CH.logAttributeValuesQuery({ attributeKey: EVENT_NAME_ATTRIBUTE }),
				localParams(request),
			),
			apiBase,
		).pipe(Effect.orElseSucceed(() => []))
		return {
			...logFacetsOf(rows),
			eventNames: Arr.map(eventNames, (row) => ({ name: row.attributeValue, count: row.usageCount })),
		}
	})

export const logVolume = (request: LogVolumeRequest, apiBase: string): Read<ReadonlyArray<LogVolumeBucket>> =>
	Effect.gen(function* () {
		const options = yield* optionsOf(request.filters)
		const rows = yield* queryRows(
			CH.compile(
				CH.logsTimeseriesQuery({
					...options,
					groupBy: ["severity"],
					bucketSeconds: request.bucketSeconds,
				}),
				{ ...localParams(request), bucketSeconds: request.bucketSeconds },
			),
			apiBase,
		)
		const points = volumePointsOf(
			Arr.map(rows, (row) => ({
				bucketMs: DateTime.toEpochMillis(row.bucket),
				groupName: row.groupName,
				count: row.count,
			})),
			{
				startMs: parseWarehouseDateTime(request.startTime),
				endMs: parseWarehouseDateTime(request.endTime),
				bucketSeconds: request.bucketSeconds,
			},
		)
		return toVolumeBuckets(points)
	})

/** A store from before the attribute rollup has no keys to offer, not a failure. */
export const logAttributeKeys = (
	request: LogWindowRequest,
	apiBase: string,
): Read<ReadonlyArray<LogAttributeKey>> =>
	Effect.map(
		queryRowsIfTableExists(
			CH.compile(CH.attributeKeysQuery({ scope: "log" }), localParams(request)),
			apiBase,
		),
		(rows) => Arr.map(rows, (row) => ({ name: row.attributeKey, count: row.usageCount })),
	)

/** Drain templates over the newest matching logs, clustered in the browser. */
export const logPatterns = (request: LogFiltersRequest, apiBase: string): Read<LogPatterns> =>
	Effect.gen(function* () {
		const options = yield* optionsOf(request.filters)
		const rows = yield* queryRows(
			CH.compile(CH.logsListQuery({ ...options, limit: PATTERN_SAMPLE_SIZE }), localParams(request)),
			apiBase,
		)
		return {
			patterns: clusterLogPatterns(rows, PATTERN_LIMIT).patterns,
			// clusterLogPatterns skips empty bodies, so they stay out of the share denominator.
			totalSampled: Arr.filter(rows, (row) => row.body !== "").length,
			isTruncated: rows.length >= PATTERN_SAMPLE_SIZE,
		}
	})
