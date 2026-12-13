import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import { parseAttributes } from "@maple/ui/lib/span-tree"
import * as CH from "@maple/query-engine/ch"
import { formatWarehouseDateTime, parseSpanEvents } from "@maple/query-client"
import {
	SpanDetail,
	type SpanDetailRequest,
	type SpanLogsRequest,
	type SpanProfile,
	type SpanProfileRequest,
	spanLogsWindowMs,
	TraceSource,
} from "@maple/views/traces/trace-source"
import { Number as Num, Effect, Layer, Option, Array as Arr } from "effect"
import { HttpClient } from "effect/http"
import { readLocalEnv } from "../env"
import { LocalLog, logKey, normalizeLog } from "../lib/log-shape"
import { boundsForRange, parseClickHouseDateTime, toClickHouseDateTime, WIDEST_RANGE } from "../lib/time"
import { localParams, queryFirstRow, queryRows, queryRowsIfTableExists } from "./local-query"

// The trace views' reads over `/local/query`; the views keep their answers in Effect UI queries.

type LogsRequest = Pick<SpanLogsRequest, "traceId" | "spanId" | "startTime" | "durationMs" | "limit">

/** One span's full attribute maps, then its events (the detail row names the granules to seek). */
const fetchSpanDetail = (request: SpanDetailRequest, apiBase: string) =>
	Effect.gen(function* () {
		const maybeRow = yield* queryFirstRow(
			CH.compile(CH.spanDetailQuery({ traceId: request.traceId, spanId: request.spanId }), {
				orgId: LOCAL_ORG_ID,
			}),
			apiBase,
		)
		if (Option.isNone(maybeRow)) return Option.none()
		const row = maybeRow.value
		const startMs = parseClickHouseDateTime(row.startTime) ?? 0
		const events = yield* queryFirstRow(
			CH.compile(
				CH.spanEventsQuery({
					traceId: row.traceId,
					spanId: row.spanId,
					serviceName: row.serviceName,
					spanName: row.rawSpanName,
				}),
				{
					orgId: LOCAL_ORG_ID,
					startTime: formatWarehouseDateTime(startMs),
					endTime: formatWarehouseDateTime(Num.sum(startMs, 1000)),
				},
			),
			apiBase,
		).pipe(
			Effect.map(Option.match({ onNone: () => [], onSome: parseSpanEvents })),
			// Events are supplementary; a failed lookup must not hide the attributes.
			Effect.orElseSucceed(() => []),
		)
		const detail: SpanDetail = {
			spanAttributes: parseAttributes(row.spanAttributes),
			resourceAttributes: parseAttributes(row.resourceAttributes),
			events,
		}
		return Option.some(detail)
	})

/** Logs emitted within one span, newest first, bounded to the span's own window ±1h; recorded whole. */
export const fetchSpanLogRecords = (request: LogsRequest, apiBase: string) => {
	const startMs = parseClickHouseDateTime(request.startTime)
	const window = startMs === null ? null : spanLogsWindowMs(startMs, request.durationMs)
	const bounds =
		window === null
			? boundsForRange(WIDEST_RANGE)
			: { startTime: toClickHouseDateTime(window.startMs), endTime: toClickHouseDateTime(window.endMs) }
	const query = CH.logsListQuery({ traceId: request.traceId, spanId: request.spanId, limit: request.limit })
	return Effect.gen(function* () {
		const rows = yield* queryRows(CH.compile(query, localParams(bounds)), apiBase)
		return Arr.map(rows, normalizeLog)
	})
}

/** The profile's rows carry a slice's first sample time; a slow export can stamp it a little off. */
const PROFILE_PAD_MS = 60_000
const PREFERRED_SAMPLE_TYPE = "cpu"

/**
 * The stacks sampled while a span and its descendants ran. Two reads: which sample types are
 * linked to them (none, for a service without a profiler), then the stacks of one.
 */
const fetchSpanProfile = (request: SpanProfileRequest, apiBase: string) =>
	Effect.gen(function* () {
		const startMs = parseClickHouseDateTime(request.startTime)
		if (startMs === null || request.spanIds.length === 0) return Option.none<SpanProfile>()
		const params = {
			orgId: LOCAL_ORG_ID,
			traceId: request.traceId,
			startTime: toClickHouseDateTime(Num.subtract(startMs, PROFILE_PAD_MS)),
			endTime: toClickHouseDateTime(
				Num.sum(Num.sum(startMs, Num.ReducerMax.combine(0, request.durationMs)), PROFILE_PAD_MS),
			),
		}
		const scope = { trace: true, spanIds: request.spanIds }
		const types = yield* queryRowsIfTableExists(
			CH.compile(CH.profileSampleTypesQuery(scope), params),
			apiBase,
		)
		const chosen = Arr.findFirst(types, (row) => row.sampleType === PREFERRED_SAMPLE_TYPE).pipe(
			Option.orElse(() => Arr.head(types)),
		)
		if (Option.isNone(chosen)) return Option.none<SpanProfile>()
		const stacks = yield* queryRows(
			CH.compile(CH.profileStacksQuery({ ...scope, unit: true }), {
				...params,
				sampleType: chosen.value.sampleType,
				sampleUnit: chosen.value.sampleUnit,
			}),
			apiBase,
		)
		return Option.some<SpanProfile>({
			sampleType: chosen.value.sampleType,
			sampleUnit: chosen.value.sampleUnit,
			totalValue: Number(stacks[0]?.totalValue ?? 0),
			stacks: Arr.map(stacks, (row) => ({
				frames: row.frames,
				files: row.files,
				lines: Arr.map(row.lines, Number),
				value: Number(row.value),
			})),
		})
	})

const toEntry = (log: LocalLog) => ({
	key: logKey(log),
	timestamp: log.timestamp,
	severityText: log.severityText,
	body: log.body,
})

export const TraceSourceLocal = Layer.effect(
	TraceSource,
	Effect.gen(function* () {
		const http = yield* HttpClient.HttpClient
		const { apiBase } = yield* readLocalEnv
		const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
			Effect.provideService(effect, HttpClient.HttpClient, http)
		return TraceSource.of({
			spanDetail: (request) => run(fetchSpanDetail(request, apiBase)),
			spanLogs: (request) =>
				run(fetchSpanLogRecords(request, apiBase)).pipe(Effect.map((logs) => Arr.map(logs, toEntry))),
			spanProfile: (request) => run(fetchSpanProfile(request, apiBase)),
		})
	}),
)
