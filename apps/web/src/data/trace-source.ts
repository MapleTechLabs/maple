import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-client"
import { toLoadFailure } from "@maple/views/data/load-failure"
import {
	type SpanLogsRequest,
	spanLogsWindowMs,
	type SpanProfile,
	type SpanProfileRequest,
	TraceSource,
} from "@maple/views/traces/trace-source"
import { listLogs } from "@maple/web-data/warehouse/logs"
import { getProfile } from "@maple/web-data/warehouse/profiles"
import { getSpanDetail, getSpanLinkedFrom } from "@maple/web-data/warehouse/traces"
import {
	MapleApiV2Http,
	MapleInternalHttp,
	WarehouseExecutor,
} from "@maple/web-data/warehouse/warehouse-services"
import { Number as Num, Context, Effect, Layer, Option, Array as Arr } from "effect"

// The trace views' reads over the API: `getSpanDetail`, `listLogs`, the span's profile and the
// spans that link to it, on the warehouse services.

/** The profile's rows carry a slice's first sample time; a slow export can stamp it a little off. */
const PROFILE_PAD_MS = 60_000

/**
 * The stacks sampled while a span and its descendants ran: the sample types linked to them, then
 * the stacks of one. None when nothing is linked.
 */
export const fetchSpanProfile = (request: SpanProfileRequest) =>
	Effect.gen(function* () {
		const startMs = parseWarehouseDateTime(request.startTime)
		if (!Number.isFinite(startMs) || request.spanIds.length === 0) return Option.none<SpanProfile>()
		const profile = yield* getProfile({
			data: {
				traceId: request.traceId,
				spanIds: request.spanIds,
				startTime: formatWarehouseDateTime(Num.subtract(startMs, PROFILE_PAD_MS)),
				endTime: formatWarehouseDateTime(
					Num.sum(Num.sum(startMs, Num.ReducerMax.combine(0, request.durationMs)), PROFILE_PAD_MS),
				),
			},
		})
		return Option.map(profile, ({ sampleType, sampleUnit, totalValue, stacks }): SpanProfile => ({
			sampleType,
			sampleUnit,
			totalValue,
			stacks,
		}))
	})

/** Stable key for one log row inside a span's Logs list (independent of row index). */
export const spanLogKey = (
	log: Readonly<{
		exactTimestamp: string
		recordIdentity?: string | undefined
		serviceName: string
		severityText: string
		body: string
	}>,
): string =>
	log.recordIdentity !== undefined && log.recordIdentity !== ""
		? `${log.exactTimestamp}|${log.recordIdentity}`
		: `${log.exactTimestamp}|${log.serviceName}|${log.severityText}|${log.body}`

/**
 * The logs emitted within one span, newest first, read in the span's own window padded an hour
 * each side, kept whole so clicking a row can open it in the log sheet. An unparseable start
 * leaves the window to the read's default (the last day).
 */
export const fetchSpanLogRecords = ({ traceId, spanId, limit, startTime, durationMs }: SpanLogsRequest) => {
	const startMs = parseWarehouseDateTime(startTime)
	const window = Number.isFinite(startMs) ? spanLogsWindowMs(startMs, durationMs) : null
	const bounds =
		window === null
			? {}
			: {
					startTime: formatWarehouseDateTime(window.startMs),
					endTime: formatWarehouseDateTime(window.endMs),
				}
	return listLogs({ data: { traceId, spanId, limit, ...bounds } }).pipe(
		Effect.map((response) => response.data),
	)
}

/**
 * The logs emitted within one span, newest first, read in the span's own window padded an hour
 * each side. An unparseable start leaves the window to the read's default (the last day).
 */
export const fetchSpanLogs = (request: SpanLogsRequest) =>
	Effect.map(fetchSpanLogRecords(request), (logs) =>
		Arr.map(logs, (log) => ({
			key: spanLogKey(log),
			timestamp: log.timestamp,
			severityText: log.severityText,
			body: log.body,
		})),
	)

export const TraceSourceLive = Layer.effect(
	TraceSource,
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const internalHttp = yield* MapleInternalHttp
		const apiV2Http = yield* MapleApiV2Http
		const services = Context.make(WarehouseExecutor, executor).pipe(
			Context.add(MapleInternalHttp, internalHttp),
			Context.add(MapleApiV2Http, apiV2Http),
		)
		return TraceSource.of({
			spanDetail: ({ traceId, spanId, timestamp }) =>
				getSpanDetail({ data: { traceId, spanId, timestamp } }).pipe(
					// An unknown span reads as empty maps, as the panel always showed it.
					Effect.mapBoth({
						onSuccess: (detail) =>
							Option.some({
								spanAttributes: detail.spanAttributes,
								resourceAttributes: detail.resourceAttributes,
								events: detail.events,
								links: detail.links,
								scope: detail.scope,
								traceState: detail.traceState,
								sampleRate: detail.sampleRate,
								resourceSchemaUrl: detail.resourceSchemaUrl,
								flags: detail.flags,
								droppedAttributesCount: detail.droppedAttributesCount,
								droppedEventsCount: detail.droppedEventsCount,
								droppedLinksCount: detail.droppedLinksCount,
							}),
						onFailure: toLoadFailure,
					}),
					Effect.provideContext(services),
				),
			spanLogs: (request) =>
				fetchSpanLogs(request).pipe(Effect.mapError(toLoadFailure), Effect.provideContext(services)),
			spanProfile: (request) =>
				fetchSpanProfile(request).pipe(
					Effect.mapError(toLoadFailure),
					Effect.provideContext(services),
				),
			spanLinkedFrom: (request) =>
				getSpanLinkedFrom({ data: request }).pipe(
					Effect.mapError(toLoadFailure),
					Effect.provideContext(services),
				),
		})
	}),
)
