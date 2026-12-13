import { Number as Num, Array as Arr, Effect, Option, Schema, String as Str, pipe } from "effect"
import { TraceId, SpanId } from "@maple/primitives"
import { WarehouseValidationError } from "@maple/domain/http/warehouse-errors"
import {
	WarehouseExecutor,
	type WarehouseExecutorError,
	type WarehouseExecutorApi,
} from "./WarehouseExecutor"
import type { SearchTracesInput, SearchTracesOutput, SpanResult } from "./types"
import { toSpanResult } from "./row-mappers"
import { safeUInt } from "./sql-utils"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "../datetime"

const MAX_LIMIT = 1000
const MAX_OFFSET = 1_000_000
const decodeTraceId = Schema.decodeUnknownOption(TraceId)
const decodeSpanId = Schema.decodeUnknownOption(SpanId)

/**
 * Search for spans matching the given criteria.
 *
 * When `spanName` is provided (and `rootOnly` is not true), queries the
 * `span_search` pipe to find matching spans. Broad searches scan `traces`; a
 * concrete trace-id search seeks the trace's granules through `trace_index`. This avoids the unreliable EXISTS subquery in the
 * `list_traces` pipe and returns the **matched span** data instead of root
 * span summaries.
 *
 * When searching by root-level fields only (service, error, duration), falls
 * back to the `list_traces` pipe for fast MV-backed queries.
 *
 * Both paths route through `executor.query(pipe, ...)`, so the same code runs
 * unchanged against local chDB and the remote warehouse.
 */
export const searchTraces = Effect.fn("Observability.searchTraces")(function* (input: SearchTracesInput) {
	const executor = yield* WarehouseExecutor
	const limit = safeUInt(input.limit, 20, MAX_LIMIT)
	const offset = safeUInt(input.offset, 0, MAX_OFFSET)

	yield* Effect.annotateCurrentSpan(
		"maple.query.search_mode",
		input.spanName && !input.rootOnly ? "span_level" : "root_level",
	)
	if (input.service) yield* Effect.annotateCurrentSpan("maple.query.service", input.service)
	if (input.spanName) yield* Effect.annotateCurrentSpan("maple.query.span_name", input.spanName)

	// Root-level search is backed by the `list_traces` pipe, which only takes a
	// single attribute filter. Reject N>1 filters so callers know to switch to
	// span-level mode rather than silently drop everything past the first one.
	const rootMode = !(input.spanName && !input.rootOnly)
	if (rootMode && (input.attributeFilters?.length ?? 0) > 1) {
		return yield* new WarehouseValidationError({
			pipeName: "search_traces",
			message:
				"Root-level trace search supports at most one attribute filter. Provide spanName for span-level search to use multiple filters.",
		})
	}

	if (!rootMode && input.traceId === undefined)
		return yield* newestFirstSpanSearch(executor, input, limit, offset)

	const page = rootMode
		? yield* rootLevelSearch(executor, input, limit, offset)
		: yield* spanLevelSearch(executor, input, limit, offset)
	const hasMore = page.rawCount === limit

	return {
		timeRange: input.timeRange,
		spans: page.spans,
		pagination: {
			offset,
			limit,
			hasMore,
			...(hasMore ? { nextOffset: Num.sum(offset, page.rawCount) } : undefined),
		},
	} satisfies SearchTracesOutput
})

const RECENT_SLICE_MS = 3_600_000
const NO_RAW_SPANS: ReadonlyArray<RawSpanSearchRow> = []

type RawSpanSearchRow = {
	readonly traceId: string
	readonly spanId: string
	readonly spanName: string
	readonly serviceName: string
	readonly durationMs: number
	readonly statusCode: string
	readonly statusMessage?: string | undefined
	readonly spanAttributes?: Record<string, string> | undefined
	readonly resourceAttributes?: Record<string, string> | undefined
	readonly timestamp: string
}

const decodeSpanRows = (rows: ReadonlyArray<RawSpanSearchRow>): ReadonlyArray<SpanResult> =>
	pipe(
		rows,
		Arr.map((row) =>
			Option.map(decodeTraceId(Str.trim(row.traceId)), (traceId): SpanResult => ({
				traceId,
				spanId: Option.getOrNull(decodeSpanId(Str.trim(row.spanId))),
				spanName: row.spanName,
				serviceName: row.serviceName,
				durationMs: row.durationMs,
				statusCode: row.statusCode,
				statusMessage: row.statusMessage ?? "",
				attributes: row.spanAttributes ?? {},
				resourceAttributes: row.resourceAttributes ?? {},
				timestamp: row.timestamp,
			})),
		),
		Arr.getSomes,
	)

/**
 * A span-name search over the newest hour first, then the rest only if that hour is short: same
 * page, newest first. When the older part does not finish, `coveredFrom` says what was read.
 */
const newestFirstSpanSearch = Effect.fnUntraced(function* (
	executor: WarehouseExecutorApi,
	input: SearchTracesInput,
	limit: number,
	offset: number,
) {
	const startMs = parseWarehouseDateTime(input.timeRange.startTime)
	const endMs = parseWarehouseDateTime(input.timeRange.endTime)
	const result = (
		spans: ReadonlyArray<SpanResult>,
		rawPageCount: number,
		coveredFrom?: string,
	): SearchTracesOutput => {
		const hasMore = rawPageCount === limit
		return {
			timeRange: input.timeRange,
			spans,
			pagination: {
				offset,
				limit,
				hasMore,
				...(hasMore ? { nextOffset: Num.sum(offset, rawPageCount) } : undefined),
			},
			...(coveredFrom === undefined ? undefined : { coveredFrom }),
		}
	}
	if (Num.subtract(endMs, startMs) <= RECENT_SLICE_MS || offset >= limit) {
		const page = yield* spanLevelSearch(executor, input, limit, offset)
		return result(page.spans, page.rawCount)
	}

	const want = Num.sum(limit, offset)
	const splitAt = formatWarehouseDateTime(Num.subtract(endMs, RECENT_SLICE_MS))
	const recent = yield* spanLevelSearchRaw(
		executor,
		{ ...input, timeRange: { startTime: splitAt, endTime: input.timeRange.endTime } },
		want,
		0,
	)
	yield* Effect.annotateCurrentSpan("maple.query.recent_slice_rows", recent.length)
	if (recent.length >= want) {
		const pageRows = recent.slice(offset, want)
		return result(decodeSpanRows(pageRows), pageRows.length)
	}

	// Both bounds are inclusive. Every recent span could sit exactly at the split,
	// so allow a full page before deduplicating the overlap.
	const older = yield* spanLevelSearchRaw(
		executor,
		{ ...input, timeRange: { startTime: input.timeRange.startTime, endTime: splitAt } },
		want,
		0,
	).pipe(
		Effect.map((rows) => ({ rows, cutOff: false })),
		Effect.catchTags({
			"@maple/http/errors/WarehouseQuotaExceededError": () =>
				Effect.succeed({ rows: NO_RAW_SPANS, cutOff: true }),
			// The executor's own client timeout; a real SQL error already failed the newest hour.
			"@maple/http/errors/WarehouseQueryError": () =>
				Effect.succeed({ rows: NO_RAW_SPANS, cutOff: true }),
		}),
	)
	yield* Effect.annotateCurrentSpan("maple.query.older_slice_cut_off", older.cutOff)
	const rowKey = (row: RawSpanSearchRow) =>
		Str.trim(row.traceId) !== "" && Str.trim(row.spanId) !== ""
			? `${row.traceId}:${row.spanId}`
			: `${row.traceId}:${row.spanId}:${row.timestamp}:${row.serviceName}:${row.spanName}:${row.durationMs}`
	const seen = new Set(Arr.map(recent, rowKey))
	const merged = [...recent, ...Arr.filter(older.rows, (row) => !seen.has(rowKey(row)))]
	const pageRows = merged.slice(offset, want)
	return result(decodeSpanRows(pageRows), pageRows.length, older.cutOff ? splitAt : undefined)
})

/**
 * Span-level filtering via the `span_search` pipe. Returns matched span data,
 * not root span summaries. The pipe applies span name exact/contains, service,
 * error, duration bounds, http method, trace id, and arbitrary attribute
 * filters; trace-id searches compile to the TraceId-sorted detail table.
 */
const spanLevelSearchRaw = (
	executor: WarehouseExecutorApi,
	input: SearchTracesInput,
	limit: number,
	offset: number,
): Effect.Effect<ReadonlyArray<RawSpanSearchRow>, WarehouseExecutorError> => {
	const params: Record<string, unknown> = {
		start_time: input.timeRange.startTime,
		end_time: input.timeRange.endTime,
		limit,
		offset,
		...(input.service && { service: input.service }),
		...(input.spanName && { span_name: input.spanName }),
		...(input.spanNameMatchMode === "contains" && { span_name_match_mode: "contains" }),
		...(input.environment && { deployment_env: input.environment }),
		...(input.hasError !== undefined && { has_error: input.hasError }),
		...(input.minDurationMs != null && { min_duration_ms: input.minDurationMs }),
		...(input.maxDurationMs != null && { max_duration_ms: input.maxDurationMs }),
		...(input.httpMethod && { http_method: input.httpMethod }),
		...(input.traceId && { trace_id: input.traceId }),
		...(input.attributeFilters !== undefined &&
			input.attributeFilters.length > 0 && {
				attribute_filters: Arr.map(input.attributeFilters, (filter) => ({
					...filter,
					mode: filter.mode ?? "equals",
				})),
			}),
		...(input.resourceAttributeFilter && {
			resource_attribute_filters: [{ ...input.resourceAttributeFilter, mode: "equals" }],
		}),
	} satisfies Record<string, unknown>

	return Effect.map(executor.query("span_search", params, { profile: "list" }), (result) => result.data)
}

const spanLevelSearch = (
	executor: WarehouseExecutorApi,
	input: SearchTracesInput,
	limit: number,
	offset: number,
): Effect.Effect<
	{ readonly spans: ReadonlyArray<SpanResult>; readonly rawCount: number },
	WarehouseExecutorError
> =>
	Effect.map(spanLevelSearchRaw(executor, input, limit, offset), (rows) => ({
		spans: decodeSpanRows(rows),
		rawCount: rows.length,
	}))

/**
 * Root-level search using the `list_traces` pipe.
 * Fast (MV-backed) but limited to root span filtering.
 */
const rootLevelSearch = (
	executor: WarehouseExecutorApi,
	input: SearchTracesInput,
	limit: number,
	offset: number,
): Effect.Effect<
	{ readonly spans: ReadonlyArray<SpanResult>; readonly rawCount: number },
	WarehouseExecutorError
> => {
	const optionalParams: Record<string, unknown> = {
		...(input.service && { service: input.service }),
		...(input.spanName && { span_name: input.spanName }),
		...(input.spanNameMatchMode === "contains" && { span_name_match_mode: "contains" }),
		...(input.environment && { deployment_env: input.environment }),
		...(input.hasError !== undefined && { has_error: input.hasError }),
		...(input.minDurationMs != null && { min_duration_ms: input.minDurationMs }),
		...(input.maxDurationMs != null && { max_duration_ms: input.maxDurationMs }),
		...(input.httpMethod && { http_method: input.httpMethod }),
		...(input.traceId && { trace_id: input.traceId }),
		...(input.attributeFilters?.[0]?.key && {
			attribute_filter_key: input.attributeFilters[0].key,
			...(input.attributeFilters[0].mode === "exists"
				? { attribute_filter_exists: true }
				: input.attributeFilters[0].value !== ""
					? { attribute_filter_value: input.attributeFilters[0].value }
					: undefined),
		}),
		...(input.resourceAttributeFilter && {
			resource_filter_key: input.resourceAttributeFilter.key,
			resource_filter_value: input.resourceAttributeFilter.value,
		}),
	} satisfies Record<string, unknown>

	const params = {
		start_time: input.timeRange.startTime,
		end_time: input.timeRange.endTime,
		limit,
		offset,
		...optionalParams,
	}

	return Effect.map(executor.query("list_traces", params, { profile: "list" }), (result) => ({
		spans: pipe(result.data, Arr.map(toSpanResult), Arr.getSomes),
		rawCount: result.data.length,
	}))
}
