import { CH } from "@maple/query-engine"
import { LogSource, type LogsRequest, type TraceSpans } from "@maple/views/logs/log-source"
import { Clock, Effect, Layer, Option, Array as Arr } from "effect"
import { HttpClient } from "effect/http"
import { readCached, recordCached } from "./cached"
import { LocalQueryCache } from "./query-cache"
import { traceCacheKey, traceFromCached, traceToCached } from "./trace-cache"
import { fetchTrace } from "./trace-fetch"
import { readLocalEnv } from "../env"
import { normalizeLog, toLogRecord } from "../lib/log-shape"
import { boundsForRange, WIDEST_RANGE } from "../lib/time"
import { localParams, queryRows } from "./local-query"
import * as Explorer from "./log-explorer-reads"

// The log views' reads over `/local/query`: a page of logs, a trace's span names (shared with
// the trace page through the result cache) and the explorer's reads (`log-explorer-reads.ts`).

const fetchLogs = (request: LogsRequest, apiBase: string) => {
	const widest = boundsForRange(WIDEST_RANGE)
	const query = CH.logsListQuery({
		limit: request.limit,
		...(request.services !== undefined && { serviceNames: request.services }),
		...(request.namespaces !== undefined && { namespaces: request.namespaces }),
		...(request.traceId !== undefined && { traceId: request.traceId }),
		...(request.order !== undefined && { order: request.order }),
		...(request.resourceAttributeFilters !== undefined && {
			resourceAttributeFilters: request.resourceAttributeFilters,
		}),
	})
	const bounds = {
		startTime: request.startTime ?? widest.startTime,
		endTime: request.endTime ?? widest.endTime,
	}
	return Effect.map(queryRows(CH.compile(query, localParams(bounds)), apiBase), (rows) =>
		Arr.map(rows, (row) => toLogRecord(normalizeLog(row))),
	)
}

/** The trace's span names and start: the trace page's cached trace, else the same read, recorded. */
const fetchTraceSpans = (traceId: string, apiBase: string) =>
	Effect.gen(function* () {
		const cacheKey = traceCacheKey(traceId)
		const cached = yield* readCached(cacheKey, traceFromCached(traceId))
		const trace = Option.isSome(cached) ? cached.value.data : yield* fetchTrace(traceId, apiBase)
		if (Option.isNone(cached)) {
			const now = yield* Clock.currentTimeMillis
			yield* recordCached(cacheKey, traceToCached(trace), now)
		}
		return Option.match(trace, {
			onNone: (): TraceSpans => ({ traceStartTime: null, spanNames: [] }),
			onSome: (found): TraceSpans => ({
				traceStartTime: found.traceStartTime ?? null,
				spanNames: Arr.map(found.spans, (span) => ({ spanId: span.spanId, spanName: span.spanName })),
			}),
		})
	})

export const LogSourceLocal = Layer.effect(
	LogSource,
	Effect.gen(function* () {
		const http = yield* HttpClient.HttpClient
		const cache = yield* LocalQueryCache
		const { apiBase } = yield* readLocalEnv
		const withHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
			Effect.provideService(effect, HttpClient.HttpClient, http)
		return LogSource.of({
			listLogs: (request) => withHttp(fetchLogs(request, apiBase)),
			searchLogs: (request) => withHttp(Explorer.searchLogs(request, apiBase)),
			logFacets: (request) => withHttp(Explorer.logFacets(request, apiBase)),
			logVolume: (request) => withHttp(Explorer.logVolume(request, apiBase)),
			logAttributeKeys: (request) => withHttp(Explorer.logAttributeKeys(request, apiBase)),
			logPatterns: (request) => withHttp(Explorer.logPatterns(request, apiBase)),
			traceSpans: ({ traceId }) =>
				fetchTraceSpans(traceId, apiBase).pipe(
					Effect.provideService(HttpClient.HttpClient, http),
					Effect.provideService(LocalQueryCache, cache),
				),
		})
	}),
)
