import * as CH from "@maple/query-engine/ch"
import { LogSource, type LogsRequest, type TraceSpans } from "@maple/views/logs/log-source"
import { Effect, Layer, Option, Array as Arr } from "effect"
import { HttpClient } from "effect/http"
import { fetchTrace } from "./trace-fetch"
import { readLocalEnv } from "../env"
import { normalizeLog, toLogRecord } from "../lib/log-shape"
import { boundsForRange, WIDEST_RANGE } from "../lib/time"
import { localParams, queryRows } from "./local-query"
import * as Explorer from "./log-explorer-reads"

// The log views' reads over `/local/query`: a page of logs, a trace's span names and the
// explorer's reads (`log-explorer-reads.ts`).

const fetchLogs = (request: LogsRequest, apiBase: string) => {
	const widest = boundsForRange(WIDEST_RANGE)
	const query = CH.logsListQuery({
		limit: request.limit,
		...Option.match(Option.fromUndefinedOr(request.services), {
			onNone: () => undefined,
			onSome: (services) => ({ serviceNames: services }),
		}),
		...Option.match(Option.fromUndefinedOr(request.namespaces), {
			onNone: () => undefined,
			onSome: (namespaces) => ({ namespaces }),
		}),
		...Option.match(Option.fromUndefinedOr(request.traceId), {
			onNone: () => undefined,
			onSome: (traceId) => ({ traceId }),
		}),
		...Option.match(Option.fromUndefinedOr(request.order), {
			onNone: () => undefined,
			onSome: (order) => ({ order }),
		}),
		...Option.match(Option.fromUndefinedOr(request.resourceAttributeFilters), {
			onNone: () => undefined,
			onSome: (resourceAttributeFilters) => ({
				resourceAttributeFilters,
			}),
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

/** The trace's span names and start. */
const fetchTraceSpans = (traceId: string, apiBase: string) =>
	Effect.map(fetchTrace(traceId, apiBase), (trace) =>
		Option.match(trace, {
			onNone: (): TraceSpans => ({ traceStartTime: null, spanNames: [] }),
			onSome: (found): TraceSpans => ({
				traceStartTime: found.traceStartTime ?? null,
				spanNames: Arr.map(found.spans, (span) => ({ spanId: span.spanId, spanName: span.spanName })),
			}),
		}),
	)

export const LogSourceLocal = Layer.effect(
	LogSource,
	Effect.gen(function* () {
		const http = yield* HttpClient.HttpClient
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
			traceSpans: ({ traceId }) => withHttp(fetchTraceSpans(traceId, apiBase)),
		})
	}),
)
